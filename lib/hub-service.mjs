import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { localFetch } from "./local-fetch.mjs";

export const HUB_VERSION = "0.3.0";

const VERSION_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
const TITLE_RE = /<title\b[^>]*>(.*?)<\/title>/is;
const FALLBACK_CLIENT_IP = "198.51.100.1"; // RFC 5737 TEST-NET-2 (strictly non-loopback)

const AGENT_PROBE_UA = {
  codex: "codex_cli_rs/0.169.0",
  claude: "claude-cli/1.0.0",
  omp: "omp/1.0.0",
  pi: "pi/1.0.0",
  opencode: "opencode/1.0.0",
  cursor: "cursor/1.0.0",
  antigravity: "antigravity/1.0.0",
  agy: "antigravity/1.0.0",
  gemini: "gemini-cli/1.0.0",
};

function isLoopbackOrUnspecified(raw) {
  if (!raw) return true;
  const host = String(raw).trim().replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) return true;
  if (host === "localhost" || host === "::1" || host === "::" || host === "0.0.0.0") return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (host.startsWith("::ffff:127.") || host === "::ffff:0.0.0.0") return true;
  return false;
}

export function nonLoopbackIp(xffHeader, remoteAddr) {
  const candidates = [];
  if (xffHeader) {
    for (const part of String(xffHeader).split(",")) {
      const p = part.trim();
      if (p) candidates.push(p);
    }
  }
  if (remoteAddr) candidates.push(String(remoteAddr).trim());
  for (const raw of candidates) {
    const clean = raw.replace(/^\[|\]$/g, "");
    if (/^[0-9a-fA-F:.]+$/.test(clean) && !isLoopbackOrUnspecified(clean)) {
      return clean;
    }
  }
  return FALLBACK_CLIENT_IP;
}

export function extractBearerToken(headers = {}) {
  const auth = String(headers.authorization || headers.Authorization || "").trim();
  if (auth.toLowerCase().startsWith("bearer ")) {
    const tok = auth.slice(7).trim();
    if (tok) return tok;
  }
  const apiKey = String(headers["x-api-key"] || headers["X-Api-Key"] || "").trim();
  return apiKey || "";
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function atomicWriteJson(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, filePath);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

export function isoToMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    const v = Math.trunc(value);
    return v > 0 && v < 10_000_000_000 ? v * 1000 : v;
  }
  if (typeof value !== "string" || !value.trim()) return 0;
  const ms = Date.parse(value.trim());
  return Number.isFinite(ms) ? ms : 0;
}

// Past the end of Unicode fromCodePoint throws: such a reference stays as it was written
const fromCodePoint = (ref, n) => (n <= 0x10ffff ? String.fromCodePoint(n) : ref);

function decodeHtmlEntities(str) {
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (ref, hex) => fromCodePoint(ref, parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (ref, dec) => fromCodePoint(ref, parseInt(dec, 10)));
}

function extractArtworkTitle(code) {
  if (typeof code !== "string" || !code) return null;
  const m = TITLE_RE.exec(code.slice(0, 4096));
  if (!m) return null;
  const cleaned = decodeHtmlEntities(m[1]).replace(/\s+/g, " ").trim();
  return cleaned ? cleaned.slice(0, 80) : null;
}

function redactLabel(label, indexMap, prefix) {
  if (!label) return label;
  if (!indexMap.has(label)) {
    indexMap.set(label, indexMap.size + 1);
  }
  return `${prefix} #${indexMap.get(label)}`;
}

// --- Magpie access model/account matching (mirrors internal/access/models.go & accounts.go) ---

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function modelAllowed(patterns, modelId) {
  if (!Array.isArray(patterns) || patterns.length === 0) return true;
  const id = String(modelId || "").trim();
  if (!id) return false;
  const idLower = id.toLowerCase();
  for (const raw of patterns) {
    const p = String(raw || "").trim();
    if (!p || p === "-") continue;
    if (p.startsWith("re:")) {
      try {
        if (new RegExp(p.slice(3), "i").test(id)) return true;
      } catch { /* ignore invalid pattern */ }
      continue;
    }
    if (p.includes("*")) {
      const reStr = `^${p.split("*").map(escapeRegex).join(".*")}$`;
      if (new RegExp(reStr, "is").test(id)) return true;
      continue;
    }
    if (p.toLowerCase() === idLower) return true;
  }
  return false;
}

/**
 * heldToNothing mirrors expandGroups in internal/access/account_groups.go: a key naming an account group that is
 * gone, or held to one with no account, may use nothing, never everything.
 */
function expandAccountRules(accounts, accountGroups) {
  const byId = new Map((accountGroups || []).map((g) => [String(g.id || "").toLowerCase(), g]));
  const includes = [];
  const excludes = [];
  let heldToNothing = false;
  for (const raw of accounts || []) {
    const entry = String(raw || "").trim();
    if (!entry) continue;
    if (entry.startsWith("!@")) {
      const grp = byId.get(entry.slice(2).toLowerCase());
      if (!grp) heldToNothing = true;
      for (const a of grp?.accounts || []) excludes.push(String(a).toLowerCase());
    } else if (entry.startsWith("@")) {
      const grp = byId.get(entry.slice(1).toLowerCase());
      if (!grp?.accounts?.length) heldToNothing = true;
      for (const a of grp?.accounts || []) includes.push(String(a).toLowerCase());
    } else if (entry.includes("/!")) {
      const [pid, ref] = entry.split("/!", 2);
      excludes.push(`${pid}/${ref}`.toLowerCase());
    } else {
      includes.push(entry.toLowerCase());
    }
  }
  return { includes, excludes, heldToNothing };
}

export function keyAllowsModel(key, modelId, accountGroups = [], ctx = null) {
  if (!key || key.off || key.lan || key.admin || key.browser) return false;
  const models = Array.isArray(key.models) ? key.models : [];
  if (models.length === 1 && models[0] === "-") return false;
  const accounts = Array.isArray(key.accounts) ? key.accounts : [];
  const { includes, heldToNothing } = expandAccountRules(accounts, accountGroups);
  if (heldToNothing) return false;
  let allowed = false;
  if (models.length > 0) {
    if (modelAllowed(models, modelId)) {
      allowed = true;
    } else {
      // Mirror HeldModels: explicit included accounts also allow their providers unless models narrow them
      const pid = String(modelId || "").split("/")[0].toLowerCase();
      const hasNarrowing = models.some((m) => {
        const s = String(m || "");
        return s.startsWith("re:") || s.toLowerCase().startsWith(`${pid}/`) || (s.includes("/") && s.slice(0, s.lastIndexOf("/")).includes("*"));
      });
      if (!hasNarrowing && includes.some((a) => a.startsWith(`${pid}/`))) {
        allowed = true;
      }
    }
  } else if (includes.length > 0) {
    const pid = String(modelId || "").split("/")[0].toLowerCase();
    allowed = includes.some((a) => a.startsWith(`${pid}/`));
  } else {
    allowed = true;
  }
  if (!allowed) return false;

  // If the key applies account rules and a subscription provider has zero active login accounts left,
  // mirror Magpie's /v1/models filtering and hide that provider's models.
  const mid = String(modelId || "");
  if (ctx?.activeAccounts && accounts.length > 0 && mid.includes("/")) {
    const pid = mid.split("/", 1)[0];
    const provActive = ctx.activeAccounts.get(pid);
    const provCfg = ctx.providers?.get(pid);
    const hasDirectKey = Boolean(provCfg?.apiKey || (Array.isArray(provCfg?.keys) && provCfg.keys.length > 0));
    if (pid !== "group" && !hasDirectKey && provActive && provActive.size > 0) {
      const anyActiveAllowed = [...provActive].some((user) =>
        keyAllowsAccountCard({ ...key, quotas: true }, { provider: pid, user }, accountGroups, ctx.loginAliases),
      );
      if (!anyActiveAllowed) return false;
    }
  }
  return true;
}

export function keyAllowsAccountCard(key, card, accountGroups = [], loginAliases = null) {
  if (!key || key.off || !key.quotas) return false;
  const accounts = Array.isArray(key.accounts) ? key.accounts : [];
  if (accounts.length === 0) return true;
  const { includes, excludes, heldToNothing } = expandAccountRules(accounts, accountGroups);
  if (heldToNothing) return false;
  const pid = String(card?.provider || "").toLowerCase();
  const refSet = new Set();
  const fullSet = new Set();
  for (const v of [card?.id, card?.accountId, card?.user, card?.name]) {
    if (typeof v !== "string" || !v.trim()) continue;
    const low = v.trim().toLowerCase();
    refSet.add(low);
    const full = low.includes("/") ? low : `${pid}/${low}`;
    fullSet.add(full);
    const aliases = loginAliases?.get(full);
    if (aliases) {
      for (const a of aliases) {
        fullSet.add(a);
        if (a.startsWith(`${pid}/`)) refSet.add(a.slice(pid.length + 1));
      }
    }
  }
  const refs = [...refSet];
  const fullRefs = [...fullSet];

  for (const ex of excludes) {
    if (fullRefs.includes(ex) || (ex.startsWith(`${pid}/`) && refs.includes(ex.slice(pid.length + 1)))) {
      return false;
    }
  }
  if (includes.length > 0) {
    const provIncludes = includes.filter((inc) => inc.startsWith(`${pid}/`));
    if (provIncludes.length === 0) return false;
    return provIncludes.some((inc) => fullRefs.includes(inc) || refs.includes(inc.slice(pid.length + 1)));
  }
  return true;
}

function extractGroupAgentRestrictions(group) {
  const allowed = [];
  const blocked = [];
  for (const rule of group?.rules || []) {
    if (!rule || typeof rule !== "object" || !rule.pause) continue;
    for (const cond of rule.where || []) {
      if (!cond || typeof cond !== "object" || cond.field !== "agent") continue;
      const op = String(cond.op || "").trim().toLowerCase();
      const items = Array.isArray(cond.value)
        ? cond.value.map((x) => String(x || "").trim()).filter(Boolean)
        : String(cond.value || "").split(",").map((x) => x.trim()).filter(Boolean);
      if (!items.length) continue;
      if (["not", "neq", "!=", "notin", "not_in"].includes(op)) {
        for (const item of items) {
          if (!allowed.includes(item)) allowed.push(item);
        }
      } else if (["is", "eq", "==", "in"].includes(op)) {
        for (const item of items) {
          if (!blocked.includes(item)) blocked.push(item);
        }
      }
    }
  }
  if (!allowed.length && !blocked.length) return null;
  return {
    source: "routing-rule",
    allowedAgents: allowed,
    blockedAgents: blocked,
    rawOnlyAgents: allowed,
  };
}

export function evaluateFingerprintVerdict(modelId, analysis) {
  const expected = String(modelId || "").includes("/")
    ? String(modelId).split("/", 2)[1].trim()
    : String(modelId || "").trim();
  if (!analysis || typeof analysis !== "object") {
    return { verdict: "uncertain", expected, prediction: "" };
  }
  const decision = String(analysis.decision || "").trim().toLowerCase();
  const prediction = String(analysis.prediction || "").trim();
  if (decision !== "scored" || !prediction) {
    return { verdict: "uncertain", expected, prediction };
  }
  const expL = expected.toLowerCase();
  const predL = prediction.toLowerCase();
  const parts = predL.split("/").map((p) => p.trim()).filter(Boolean);
  if (predL === expL || parts.includes(expL)) {
    return { verdict: "match", expected, prediction };
  }
  return { verdict: "suspect", expected, prediction };
}

/** Whether a provider in providers.json is off, as Magpie reads it: a timed stop that is due, or doesn't read, is over. */
export function switchedOff(provider, now = Date.now()) {
  if (!provider?.off) return false;
  return !provider.offUntil || now < Date.parse(provider.offUntil);
}

// --- Pelican Archive ---

export class PelicanArchive {
  constructor(monitorPath, archiveDir, maxPerModel = 30) {
    this._monitorPath = monitorPath;
    this._baseDir = archiveDir ? join(archiveDir, "pelican") : null;
    this._artworksDir = this._baseDir ? join(this._baseDir, "artworks") : null;
    this._indexPath = this._baseDir ? join(this._baseDir, "index.json") : null;
    this._maxPerModel = Math.max(1, Number(maxPerModel) || 30);
    this._lastStat = "";
    this._index = {};
    this._writable = Boolean(this._baseDir);
    if (this._baseDir) this._loadIndex();
  }

  get enabled() {
    return this._writable && Boolean(this._baseDir);
  }

  get maxPerModel() {
    return this._maxPerModel;
  }

  _loadIndex() {
    if (!this._indexPath) return;
    const raw = readJsonSafe(this._indexPath);
    if (!raw || typeof raw !== "object" || !raw.models || typeof raw.models !== "object") return;
    const models = {};
    for (const [mid, items] of Object.entries(raw.models)) {
      if (!Array.isArray(items)) continue;
      const valid = items
        .filter((it) => it && typeof it === "object" && typeof it.id === "string" && VERSION_ID_RE.test(it.id))
        .sort((a, b) => Number(b.savedAt || b.checkedAt || 0) - Number(a.savedAt || a.checkedAt || 0));
      models[mid] = valid.slice(0, this._maxPerModel);
    }
    this._index = models;
  }

  _saveIndex() {
    if (!this._indexPath || !this._writable) return;
    try {
      atomicWriteJson(this._indexPath, { version: 1, models: this._index });
    } catch {
      this._writable = false;
    }
  }

  static _matchHistoryEntry(monitorData, modelId, targetTs) {
    let best = null;
    for (const item of monitorData?.history || []) {
      if (!item || typeof item !== "object") continue;
      for (const res of item.results || []) {
        if (!res || typeof res !== "object") continue;
        const m = res.model || {};
        if (String(m.id || "").trim() !== modelId) continue;
        if (res.status !== "completed") continue;
        const started = res.startedAt ?? item.startedAt;
        const ended = res.endedAt ?? item.endedAt;
        if (typeof ended !== "number") continue;
        const diff = targetTs ? Math.abs(Math.trunc(ended) - targetTs) : 0;
        if (targetTs && diff > 30_000) continue;
        const dur = typeof started === "number" && ended >= started ? Math.trunc(ended - started) : null;
        const cand = {
          runId: item.id ? String(item.id) : null,
          source: item.source || null,
          startedAt: typeof started === "number" ? Math.trunc(started) : null,
          endedAt: Math.trunc(ended),
          durationMs: dur,
        };
        if (!best || diff < best.diff) best = { diff, cand };
      }
    }
    return best ? best.cand : null;
  }

  sync(monitorData = null) {
    if (!this.enabled) return;
    let sig = "";
    try {
      const st = statSync(this._monitorPath);
      sig = `${st.mtimeMs}:${st.size}`;
    } catch {
      return;
    }
    if (this._lastStat === sig) return;
    const data = monitorData && typeof monitorData === "object" ? monitorData : readJsonSafe(this._monitorPath);
    if (!data || typeof data !== "object") return;
    this._lastStat = sig;
    let changed = false;

    for (const h of data.health || []) {
      if (!h || typeof h !== "object") continue;
      const m = h.model || {};
      const mid = String(m.id || "").trim();
      const art = h.lastArtwork;
      if (!mid || !art || typeof art !== "object") continue;
      const kind = art.kind;
      const code = art.code;
      if (!["html", "svg"].includes(kind) || typeof code !== "string" || !code.trim()) continue;

      const codeBuf = Buffer.from(code, "utf8");
      const digest = createHash("sha256").update(codeBuf).digest("hex");
      const savedAt = isoToMs(art.savedAt || h.checkedAt) || Date.now();
      const checkedAt = isoToMs(h.checkedAt) || savedAt;

      if (!this._index[mid]) this._index[mid] = [];
      const entries = this._index[mid];
      const existing = entries.find((e) => e.sha256 === digest);
      if (existing) {
        if (this._artworksDir) {
          const artPath = join(this._artworksDir, `${existing.id}.json`);
          try {
            statSync(artPath);
          } catch {
            try {
              atomicWriteJson(artPath, {
                id: existing.id,
                model: mid,
                name: m.name || mid,
                kind,
                title: existing.title || null,
                savedAt: existing.savedAt || savedAt,
                checkedAt: existing.checkedAt || checkedAt,
                runId: existing.runId || null,
                source: existing.source || null,
                durationMs: existing.durationMs ?? null,
                size: codeBuf.length,
                sha256: digest,
                code,
              });
            } catch { /* ignore */ }
          }
        }
        continue;
      }

      const vid = `v-${savedAt}-${digest.slice(0, 8)}`;
      const matched = PelicanArchive._matchHistoryEntry(data, mid, checkedAt);
      const title = extractArtworkTitle(code);
      const recordMeta = {
        id: vid,
        model: mid,
        modelName: m.name || mid,
        account: null,
        kind,
        title,
        savedAt,
        checkedAt,
        runId: matched?.runId || null,
        source: matched?.source || null,
        durationMs: matched?.durationMs ?? null,
        size: codeBuf.length,
        sha256: digest,
      };

      if (this._artworksDir) {
        const artPath = join(this._artworksDir, `${vid}.json`);
        try {
          atomicWriteJson(artPath, { ...recordMeta, name: recordMeta.modelName, code });
        } catch {
          this._writable = false;
          return;
        }
      }

      entries.unshift(recordMeta);
      entries.sort((a, b) => Number(b.savedAt || b.checkedAt || 0) - Number(a.savedAt || a.checkedAt || 0));
      if (entries.length > this._maxPerModel) {
        const overflow = entries.slice(this._maxPerModel);
        this._index[mid] = entries.slice(0, this._maxPerModel);
        if (this._artworksDir) {
          for (const old of overflow) {
            if (typeof old.id === "string" && VERSION_ID_RE.test(old.id)) {
              try { unlinkSync(join(this._artworksDir, `${old.id}.json`)); } catch { /* ignore */ }
            }
          }
        }
      }
      changed = true;
    }

    if (changed) this._saveIndex();
  }

  recordArtwork({
    modelId,
    modelName = "",
    account = null,
    kind,
    code,
    savedAt = Date.now(),
    checkedAt = savedAt,
    runId = null,
    source = "scheduled",
    durationMs = null,
  }) {
    const mid = String(modelId || "").trim();
    if (!mid || !["html", "svg"].includes(kind) || typeof code !== "string" || !code.trim()) {
      return null;
    }
    const accNorm = typeof account === "string" && account.trim() ? account.trim() : null;
    const codeBuf = Buffer.from(code, "utf8");
    const digest = createHash("sha256").update(codeBuf).digest("hex");
    const ts = isoToMs(savedAt) || Date.now();
    const chk = isoToMs(checkedAt) || ts;
    const title = extractArtworkTitle(code);

    if (!this.enabled) {
      return {
        id: null,
        model: mid,
        modelName: modelName || mid,
        account: accNorm,
        kind,
        title,
        savedAt: ts,
        checkedAt: chk,
        runId,
        source,
        durationMs,
        size: codeBuf.length,
        sha256: digest,
      };
    }

    if (!this._index[mid]) this._index[mid] = [];
    const entries = this._index[mid];
    const existing = entries.find((e) => e.sha256 === digest && (e.account || null) === accNorm);
    if (existing) {
      existing.savedAt = Math.max(Number(existing.savedAt || 0), ts);
      existing.checkedAt = Math.max(Number(existing.checkedAt || 0), chk);
      if (runId) existing.runId = runId;
      if (source) existing.source = source;
      if (durationMs != null) existing.durationMs = durationMs;
      if (this._artworksDir) {
        const artPath = join(this._artworksDir, `${existing.id}.json`);
        try {
          atomicWriteJson(artPath, { ...existing, name: existing.modelName || modelName || mid, code });
        } catch { /* ignore */ }
      }
      entries.sort((a, b) => Number(b.savedAt || b.checkedAt || 0) - Number(a.savedAt || a.checkedAt || 0));
      this._saveIndex();
      return existing;
    }

    const accTag = accNorm ? `-${createHash("sha1").update(accNorm).digest("hex").slice(0, 4)}` : "";
    const vid = `v-${ts}-${digest.slice(0, 8)}${accTag}`;
    const recordMeta = {
      id: vid,
      model: mid,
      modelName: modelName || mid,
      account: accNorm,
      kind,
      title,
      savedAt: ts,
      checkedAt: chk,
      runId: runId || null,
      source: source || null,
      durationMs: durationMs ?? null,
      size: codeBuf.length,
      sha256: digest,
    };

    if (this._artworksDir) {
      const artPath = join(this._artworksDir, `${vid}.json`);
      try {
        atomicWriteJson(artPath, { ...recordMeta, name: recordMeta.modelName, code });
      } catch {
        this._writable = false;
        return null;
      }
    }

    entries.unshift(recordMeta);
    entries.sort((a, b) => Number(b.savedAt || b.checkedAt || 0) - Number(a.savedAt || a.checkedAt || 0));
    const uniqueAccs = new Set(entries.map((e) => e.account || "__default__")).size;
    const cap = Math.min(120, this._maxPerModel * Math.max(1, Math.min(4, uniqueAccs)));
    if (entries.length > cap) {
      const overflow = entries.slice(cap);
      this._index[mid] = entries.slice(0, cap);
      if (this._artworksDir) {
        for (const old of overflow) {
          if (typeof old.id === "string" && VERSION_ID_RE.test(old.id)) {
            try { unlinkSync(join(this._artworksDir, `${old.id}.json`)); } catch { /* ignore */ }
          }
        }
      }
    }
    this._saveIndex();
    return recordMeta;
  }

  listVersions(modelId) {
    const items = this._index[modelId] || [];
    return items.map((it, idx) => ({
      id: it.id,
      account: it.account || null,
      kind: it.kind || null,
      title: it.title || null,
      savedAt: it.savedAt || null,
      checkedAt: it.checkedAt || null,
      runId: it.runId || null,
      source: it.source || null,
      durationMs: it.durationMs ?? null,
      size: it.size || 0,
      isLatest: idx === 0,
    }));
  }

  getArtwork(modelId, versionId) {
    if (!VERSION_ID_RE.test(versionId) || !this._artworksDir) return null;
    const meta = (this._index[modelId] || []).find((e) => e.id === versionId);
    if (!meta) return null;
    const payload = readJsonSafe(join(this._artworksDir, `${versionId}.json`));
    if (!payload || typeof payload.code !== "string" || !payload.code) return null;
    return {
      model: modelId,
      name: payload.name || meta.modelName || modelId,
      account: payload.account || meta.account || null,
      version: versionId,
      title: payload.title || meta.title || null,
      kind: payload.kind || meta.kind || "html",
      code: payload.code,
      savedAt: payload.savedAt || meta.savedAt || null,
      checkedAt: payload.checkedAt || meta.checkedAt || null,
      durationMs: payload.durationMs ?? meta.durationMs ?? null,
      source: payload.source || meta.source || null,
      size: payload.size || meta.size || Buffer.byteLength(payload.code, "utf8"),
    };
  }
}

// --- Fingerprint Disk Cache ---

export class FingerprintCache {
  constructor(jobsDir, maxFiles = 200) {
    this._jobsDir = jobsDir;
    this._maxFiles = maxFiles;
    this._cache = new Map();
  }

  listJobs() {
    let entries;
    try {
      entries = readdirSync(this._jobsDir);
    } catch {
      return [];
    }
    const stats = [];
    for (const fn of entries) {
      if (!fn.endsWith(".json")) continue;
      const fp = join(this._jobsDir, fn);
      try {
        const st = statSync(fp);
        if (st.isFile()) stats.push({ fp, mtimeMs: st.mtimeMs, size: st.size });
      } catch { /* ignore */ }
    }
    stats.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const keep = stats.slice(0, this._maxFiles);
    const liveKeys = new Set();
    const jobs = [];

    for (const item of keep) {
      liveKeys.add(item.fp);
      const cached = this._cache.get(item.fp);
      if (cached && cached.mtimeMs === item.mtimeMs && cached.size === item.size) {
        if (cached.data) jobs.push(cached.data);
        continue;
      }
      const data = readJsonSafe(item.fp);
      this._cache.set(item.fp, { mtimeMs: item.mtimeMs, size: item.size, data });
      if (data && typeof data === "object") jobs.push(data);
    }
    for (const k of this._cache.keys()) {
      if (!liveKeys.has(k)) this._cache.delete(k);
    }
    return jobs;
  }
}

// --- Hub Service ---

export class HubService {
  constructor({ configDir, dataDir = null, archiveDir, getConfig, fetchImpl = localFetch }) {
    this.configDir = configDir;
    this.dataDir = dataDir || (archiveDir ? dirname(archiveDir) : null);
    this.getConfig = getConfig;
    this.fetchImpl = fetchImpl;
    this.fpCache = new FingerprintCache(join(configDir, "fingerprint", "jobs"));
    const maxArchive = Number(getConfig?.()?.hub?.pelicanArchiveMax || 30);
    this.pelicanArchive = new PelicanArchive(
      join(configDir, "pelican-bench", "monitor.json"),
      archiveDir,
      maxArchive,
    );
    try {
      this.pelicanArchive.sync();
    } catch { /* ignore */ }
  }

  _gatewayBase() {
    const cfg = this.getConfig();
    return String(cfg.magpieGatewayUrl || "http://127.0.0.1:3425").replace(/\/+$/, "");
  }

  async _gwGet(path, { userAgent = "magpie", extraHeaders = {} } = {}) {
    const headers = {
      "User-Agent": userAgent,
      Accept: "application/json",
      ...extraHeaders,
    };

    try {
      const res = await this.fetchImpl(`${this._gatewayBase()}${path}`, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(12_000),
      });
      const text = await res.text();
      let body = text;
      try {
        body = text ? JSON.parse(text) : null;
      } catch { /* plain text */ }
      return { status: res.status, body };
    } catch (err) {
      return { status: 502, body: { error: `gateway unreachable: ${err?.message || err}` } };
    }
  }

  loadProvidersState() {
    const raw = readJsonSafe(join(this.configDir, "providers.json"));
    const providers = new Map();
    const groups = new Map();
    const plist = Array.isArray(raw) ? raw : (Array.isArray(raw?.providers) ? raw.providers : []);
    const glist = Array.isArray(raw?.groups) ? raw.groups : [];
    for (const p of plist) {
      if (p && typeof p === "object" && typeof p.id === "string" && p.id) providers.set(p.id, p);
    }
    for (const g of glist) {
      if (g && typeof g === "object" && typeof g.id === "string" && g.id) groups.set(g.id, g);
    }
    return { providers, groups };
  }

  /**
   * Each provider as it is switched now, with its accounts and keys and the models listed through it, routing groups
   * included. From the gateway, not logins.json: the account an agent is signed in to is in use whatever its row
   * there says. Null when the gateway can't say, which is never to be read as "off".
   */
  async loadSwitches(now = Date.now()) {
    const { providers, groups } = this.loadProvidersState();
    const [accountsRes, modelsRes] = await Promise.all([this._gwGet("/v1/magpie/accounts"), this._fetchModels(providers)]);
    const rows = accountsRes.status === 200 ? accountsRes.body?.data : null;
    if (!Array.isArray(rows) || modelsRes.status !== 200) return null;

    const byId = new Map();
    const entryOf = (id) => {
      if (!byId.has(id)) {
        const p = providers.get(id);
        const off = switchedOff(p, now);
        byId.set(id, { id, name: p?.name || id, off, offUntil: (off && Date.parse(p.offUntil)) || 0, accounts: [], models: [] });
      }
      return byId.get(id);
    };
    for (const id of providers.keys()) entryOf(id);
    for (const row of rows) {
      if (!row?.provider || !row.id) continue;
      const entry = entryOf(String(row.provider));
      if (row.providerName) entry.name = String(row.providerName);
      entry.accounts.push({ id: String(row.id), user: String(row.user || ""), on: Boolean(row.on) });
    }
    const listed = new Set(modelsRes.models.map((m) => m.id));
    for (const id of listed) {
      const [prefix, rest] = id.split("/", 2);
      const served = prefix === "group" ? (groups.get(rest)?.members || []).map((m) => String(m).split("/", 1)[0]) : [prefix];
      for (const pid of new Set(served)) byId.get(pid)?.models.push(id);
    }
    return { providers: [...byId.values()], listed };
  }

  loadCallerKeyNames() {
    const raw = readJsonSafe(join(this.configDir, "caller-keys.json"));
    const out = new Set();
    if (!Array.isArray(raw)) return out;
    for (const k of raw) {
      if (k && typeof k === "object" && k.name) out.add(String(k.name).trim());
    }
    return out;
  }

  loadLoginsState() {
    const raw = readJsonSafe(join(this.configDir, "logins.json"));
    const active = new Map();
    const inactive = new Map();
    const counts = new Map();
    const aliases = new Map();
    const addAlias = (a, b) => {
      if (!a || !b || a === b) return;
      if (!aliases.has(a)) aliases.set(a, new Set());
      aliases.get(a).add(b);
    };
    if (!Array.isArray(raw)) return { active, inactive, counts, aliases };
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const agent = String(item.agent || "").trim();
      if (!agent) continue;
      const pid = agent.startsWith("plugin:") ? agent.slice("plugin:".length) : agent;
      const user = String(item.user || "").trim();
      const lid = String(item.id || "").trim();
      if (lid && user) {
        const kId = `${pid}/${lid}`.toLowerCase();
        const kUser = `${pid}/${user}`.toLowerCase();
        addAlias(kId, kUser);
        addAlias(kUser, kId);
      }
      const isOn = Boolean(item.on);
      const isPaused = Boolean(item.paused);
      if (!counts.has(pid)) counts.set(pid, { active: 0, paused: 0, off: 0, total: 0 });
      const c = counts.get(pid);
      c.total++;
      if (isOn && !isPaused) {
        c.active++;
        if (user) {
          if (!active.has(pid)) active.set(pid, new Set());
          active.get(pid).add(user);
        }
      } else if (isPaused) {
        c.paused++;
        if (user) {
          if (!inactive.has(pid)) inactive.set(pid, new Set());
          inactive.get(pid).add(user);
        }
      } else {
        c.off++;
        if (user) {
          if (!inactive.has(pid)) inactive.set(pid, new Set());
          inactive.get(pid).add(user);
        }
      }
    }
    return { active, inactive, counts, aliases };
  }

  async _fetchModels(providers) {
    const first = await this._gwGet("/v1/models", {
      userAgent: "magpie",
      extraHeaders: { "X-Magpie-Drawers": "1", "X-Magpie-Only-Agents": "1" },
    });
    if (first.status !== 200 || !first.body || typeof first.body !== "object") {
      return { status: first.status, models: [] };
    }
    const models = [];
    const seen = new Set();
    for (const item of first.body.data || []) {
      if (item && typeof item === "object" && typeof item.id === "string" && !seen.has(item.id)) {
        seen.add(item.id);
        models.push(item);
      }
    }

    const presentPrefixes = new Set(models.filter((m) => m.id.includes("/")).map((m) => m.id.split("/", 1)[0]));
    const probedUas = new Set();
    const extraProbes = [];
    for (const [pid, p] of providers.entries()) {
      if (p.off || presentPrefixes.has(pid)) continue;
      const only = (p.onlyAgents || []).map((a) => String(a || "").trim()).filter(Boolean);
      if (!only.length || only.includes("magpie")) continue;
      const firstAgent = only[0];
      const ua = AGENT_PROBE_UA[firstAgent.toLowerCase()] || `${firstAgent}/1.0`;
      if (!probedUas.has(ua)) {
        probedUas.add(ua);
        extraProbes.push(ua);
      }
    }

    if (extraProbes.length) {
      const results = await Promise.all(
        extraProbes.map((ua) =>
          this._gwGet("/v1/models", { userAgent: ua, extraHeaders: { "X-Magpie-Drawers": "1" } }),
        ),
      );
      for (const r of results) {
        if (r.status === 200 && r.body && typeof r.body === "object") {
          for (const item of r.body.data || []) {
            if (item && typeof item === "object" && typeof item.id === "string" && !seen.has(item.id)) {
              seen.add(item.id);
              models.push(item);
            }
          }
        }
      }
    }

    return { status: 200, models };
  }

  _formatOnlyAgents(rawAgents, source, otherKeyNames) {
    const hidden = new Set(
      rawAgents.filter((a) => a === "magpie" || (otherKeyNames.has(a) && !(a.toLowerCase() in AGENT_PROBE_UA))),
    );
    const visible = rawAgents.filter((a) => !hidden.has(a));
    const display = visible.length ? visible : (rawAgents.filter((a) => a !== "magpie").length ? rawAgents.filter((a) => a !== "magpie") : rawAgents);
    return {
      source,
      allowedAgents: display,
      blockedAgents: [],
      rawOnlyAgents: display,
    };
  }

  _buildRestrictionsForModel(model, providers, groups, otherKeyNames) {
    const mid = String(model?.id || "");
    if (!mid.includes("/")) return null;
    const [prefix, rest] = mid.split("/", 2);
    if (prefix === "group") {
      const g = groups.get(rest);
      if (g) {
        const grpR = extractGroupAgentRestrictions(g);
        if (grpR) return grpR;
        const members = (g.members || []).map((m) => String(m)).filter((m) => m.includes("/"));
        const memberSets = [];
        for (const mem of members) {
          const mp = providers.get(mem.split("/", 1)[0]);
          const only = (mp?.onlyAgents || []).map((a) => String(a || "").trim()).filter(Boolean);
          if (only.length) memberSets.push(only);
        }
        if (members.length && memberSets.length === members.length) {
          const merged = [];
          for (const s of memberSets) {
            for (const a of s) {
              if (!merged.includes(a)) merged.push(a);
            }
          }
          return this._formatOnlyAgents(merged, "member-onlyAgents", otherKeyNames);
        }
      }
      return null;
    }

    let rawOnly = Array.isArray(model?.magpie_only_agents) && model.magpie_only_agents.length ? model.magpie_only_agents : null;
    if (!rawOnly) {
      const p = providers.get(prefix);
      rawOnly = Array.isArray(p?.onlyAgents) && p.onlyAgents.length ? p.onlyAgents : null;
    }
    if (rawOnly) {
      const cleaned = rawOnly.map((a) => String(a || "").trim()).filter(Boolean);
      if (cleaned.length) return this._formatOnlyAgents(cleaned, "onlyAgents", otherKeyNames);
    }
    return null;
  }

  buildFingerprintSummary(allowedModelIds, activeAccounts, inactiveAccounts, { redact = false, redactMap = new Map(), includeRawAccount = false, allowedAccountFn = null } = {}) {
    const jobs = this.fpCache.listJobs();
    const perModelRuns = new Map();

    for (const job of jobs) {
      const startedMs = isoToMs(job.createdAt);
      const createdAt = job.finishedAt || job.createdAt || null;
      const tsMs = isoToMs(createdAt);
      const jobDurMs = startedMs && tsMs && tsMs >= startedMs ? tsMs - startedMs : null;
      const jobId = String(job.id || "");
      const results = Array.isArray(job.results) ? job.results : [];

      for (let resIdx = 0; resIdx < results.length; resIdx++) {
        const res = results[resIdx];
        if (!res || typeof res !== "object") continue;
        const target = res.target || {};
        const mid = String(target.model || "").trim();
        if (!mid) continue;
        if (allowedModelIds && !allowedModelIds.has(mid)) continue;
        const state = String(res.state || "");
        if (!["completed", "failed", "error"].includes(state)) continue;

        const pid = mid.includes("/") ? mid.split("/", 1)[0] : "";
        const accStr = typeof target.account === "string" && target.account.trim() ? target.account.trim() : null;
        if (accStr && allowedAccountFn && !allowedAccountFn(pid, accStr)) continue;
        const provActive = activeAccounts.get(pid) || new Set();
        const provInactive = inactiveAccounts.get(pid) || new Set();
        let accActive = null;
        if (accStr !== null) {
          if (provActive.has(accStr)) accActive = true;
          else if (provInactive.has(accStr)) accActive = false;
          else accActive = provActive.size > 0 ? false : null;
        }

        const analysis = res.analysis && typeof res.analysis === "object" ? res.analysis : null;
        let { verdict, expected, prediction } = evaluateFingerprintVerdict(mid, analysis);
        if (state !== "completed") verdict = "error";

        const candidates = [];
        let topProb = null;
        let topScore = null;
        if (analysis && Array.isArray(analysis.results)) {
          for (const cand of analysis.results.slice(0, 5)) {
            if (!cand || typeof cand !== "object") continue;
            candidates.push({
              model: cand.model || null,
              displayName: cand.display_name || cand.model || null,
              score: cand.score != null ? Number(Number(cand.score).toFixed(3)) : null,
              probability: cand.probability != null ? Number(Number(cand.probability).toFixed(4)) : null,
            });
          }
          if (candidates.length) {
            topProb = candidates[0].probability;
            topScore = candidates[0].score;
          }
        }

        const rawSamples = Array.isArray(res.samples) ? res.samples : [];
        const sampleSummaries = rawSamples
          .filter((s) => s && typeof s === "object")
          .map((s, sIdx) => ({
            index: sIdx + 1,
            state: s.state || null,
            responseModel: s.response_model || s.model || null,
            firstByteMs: s.first_byte_ms ?? null,
            count: s.count ?? null,
            expectedCount: s.expected_count ?? null,
            error: s.error || null,
          }));

        const shownAcc = redact && accStr ? redactLabel(accStr, redactMap, "Account") : accStr;
        const runId = jobId ? `${jobId.slice(0, 8)}-${resIdx}` : `run-${tsMs}-${resIdx}`;
        const runEntry = {
          runId,
          jobId: jobId.slice(0, 8),
          checkedAt: createdAt,
          checkedAtMs: tsMs,
          durationMs: jobDurMs,
          api: res.api || job.config?.api || null,
          effort: job.config?.effort && job.config.effort !== "default" ? job.config.effort : null,
          state,
          account: shownAcc,
          _rawAccount: accStr,
          accountActive: accActive,
          decision: analysis?.decision || null,
          expected,
          prediction: prediction || null,
          verdict,
          probability: topProb,
          score: topScore,
          sampleCount: rawSamples.length,
          samples: sampleSummaries,
          candidates,
          error: res.error || sampleSummaries.find((s) => s.error)?.error || null,
        };
        if (!perModelRuns.has(mid)) perModelRuns.set(mid, []);
        perModelRuns.get(mid).push(runEntry);
      }
    }

    const out = [];
    for (const [mid, runs] of [...perModelRuns.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      runs.sort((a, b) => b.checkedAtMs - a.checkedAtMs);
      const pid = mid.includes("/") ? mid.split("/", 1)[0] : "";
      const provActive = activeAccounts.get(pid) || new Set();

      const activeLatest = new Map();
      let latestDefault = null;
      for (const r of runs) {
        const rawAcc = r._rawAccount;
        if (rawAcc === null) {
          if (!latestDefault) latestDefault = r;
          continue;
        }
        if (provActive.has(rawAcc) && !activeLatest.has(rawAcc) && r.state === "completed") {
          activeLatest.set(rawAcc, r);
        }
      }

      let primary = runs.find((r) => r.state === "completed" && (r._rawAccount === null || r.accountActive === true)) || runs[0];
      let liveVerdict = primary.verdict;
      for (const accRun of activeLatest.values()) {
        if (accRun.verdict === "suspect" && (primary._rawAccount !== null || accRun.checkedAtMs >= primary.checkedAtMs)) {
          liveVerdict = "suspect";
          primary = accRun;
          break;
        }
      }

      const accStats = new Map();
      for (const r of runs) {
        const key = r.account || "__default__";
        let st = accStats.get(key);
        if (!st) {
          st = {
            key,
            account: r.account,
            accountActive: r.accountActive,
            totalRuns: 0,
            matchCount: 0,
            suspectCount: 0,
            errorCount: 0,
            latestVerdict: r.verdict,
            latestPrediction: r.prediction,
            latestCheckedAt: r.checkedAt,
            latestRunId: r.runId,
          };
          accStats.set(key, st);
        }
        st.totalRuns++;
        if (r.verdict === "match") st.matchCount++;
        else if (r.verdict === "suspect") st.suspectCount++;
        else if (r.verdict === "error") st.errorCount++;
      }

      const accountsSummary = [...accStats.values()].sort((a, b) => {
        const ra = a.accountActive === true ? 0 : a.accountActive === null ? 1 : 2;
        const rb = b.accountActive === true ? 0 : b.accountActive === null ? 1 : 2;
        if (ra !== rb) return ra - rb;
        return isoToMs(b.latestCheckedAt) - isoToMs(a.latestCheckedAt);
      });

      const clean = (r) => {
        const copy = { ...r };
        if (!includeRawAccount) delete copy._rawAccount;
        return copy;
      };

      const cleanedHistory = runs.slice(0, 60).map(clean);
      out.push({
        model: mid,
        provider: pid,
        verdict: liveVerdict,
        activeAccountCount: provActive.size,
        totalRuns: runs.length,
        latest: clean(primary),
        latestDefault: latestDefault ? clean(latestDefault) : null,
        activeAccounts: [...activeLatest.values()].map(clean),
        accountsSummary,
        history: cleanedHistory,
        recentRuns: cleanedHistory.slice(0, 12),
      });
    }
    return out;
  }

  buildPelicanSummary(
    allowedModelIds,
    activeAccounts = new Map(),
    inactiveAccounts = new Map(),
    { redact = false, redactMap = new Map(), includeRawAccount = false, allowedAccountFn = null } = {},
  ) {
    const raw = readJsonSafe(join(this.configDir, "pelican-bench", "monitor.json")) || {};
    if (raw && typeof raw === "object") {
      try {
        this.pelicanArchive.sync(raw);
      } catch { /* ignore */ }
    }

    const portalCfg = this.getConfig?.() || {};
    const builtinSched = portalCfg.monitor?.pelicanSchedule || {};
    const builtinRaw = this.dataDir ? readJsonSafe(join(this.dataDir, "pelican-runs.json")) : null;
    const companionCfg = raw.config && typeof raw.config === "object" ? raw.config : {};
    const builtinIntervalMs = Math.max(1, Number(builtinSched.intervalHours || 6)) * 3600_000;
    const lastBuiltinSched = Number(builtinRaw?.lastScheduledAt || 0);
    const schedule = builtinSched.enabled
      ? {
          enabled: true,
          mode: "builtin",
          perAccount: builtinSched.perAccount !== false,
          intervalMs: builtinIntervalMs,
          nextRunAt: lastBuiltinSched > 0 ? lastBuiltinSched + builtinIntervalMs : null,
        }
      : {
          enabled: Boolean(companionCfg.enabled),
          mode: companionCfg.enabled ? "companion" : "builtin",
          perAccount: false,
          intervalMs: companionCfg.intervalMs ?? null,
          nextRunAt: raw.nextRunAt ?? null,
        };

    const resolveAccountActive = (pid, rawAcc) => {
      if (!rawAcc) return null;
      const provActive = activeAccounts.get(pid) || new Set();
      const provInactive = inactiveAccounts.get(pid) || new Set();
      if (provActive.has(rawAcc)) return true;
      if (provInactive.has(rawAcc)) return false;
      return provActive.size > 0 ? false : null;
    };

    const modelMeta = new Map();
    const historyByModel = new Map();
    const seenRunIds = new Set();
    const addRun = (mid, entry) => {
      if (entry.runId && seenRunIds.has(`${mid}\0${entry.runId}`)) return;
      if (entry.runId) seenRunIds.add(`${mid}\0${entry.runId}`);
      if (!historyByModel.has(mid)) historyByModel.set(mid, []);
      historyByModel.get(mid).push(entry);
    };

    // 1. Load built-in per-account runs from <dataDir>/pelican-runs.json
    for (const r of builtinRaw?.history || []) {
      if (!r || typeof r !== "object") continue;
      const mid = String(r.model || "").trim();
      if (!mid) continue;
      if (allowedModelIds && !allowedModelIds.has(mid)) continue;
      const pid = String(r.provider || (mid.includes("/") ? mid.split("/", 1)[0] : "")).trim();
      const rawAcc = typeof r.account === "string" && r.account.trim() ? r.account.trim() : null;
      if (rawAcc && allowedAccountFn && !allowedAccountFn(pid, rawAcc)) continue;
      if (!modelMeta.has(mid)) {
        modelMeta.set(mid, { id: mid, name: r.modelName || mid, provider: pid });
      }
      const startedAt = isoToMs(r.startedAt) || null;
      const endedAt = isoToMs(r.endedAt) || startedAt || null;
      const dur = typeof r.durationMs === "number"
        ? Math.trunc(r.durationMs)
        : (startedAt && endedAt && endedAt >= startedAt ? Math.trunc(endedAt - startedAt) : null);
      const shownAcc = redact && rawAcc ? redactLabel(rawAcc, redactMap, "Account") : rawAcc;
      addRun(mid, {
        runId: String(r.runId || `pel-${endedAt || Date.now()}`),
        batchId: r.batchId || null,
        account: shownAcc,
        _rawAccount: rawAcc,
        accountActive: resolveAccountActive(pid, rawAcc),
        status: r.status || "failed",
        error: r.error || null,
        startedAt,
        endedAt,
        checkedAtMs: endedAt || startedAt || 0,
        durationMs: dur,
        source: r.source || "scheduled",
        api: r.api || null,
        versionId: r.versionId || null,
        artworkKind: r.artworkKind || null,
        artworkTitle: r.artworkTitle || null,
        artworkSize: Number(r.artworkSize || 0),
        runner: "builtin",
      });
    }

    // 2. Merge legacy/companion pelican-bench/monitor.json history & health
    const companionHealthByModel = new Map();
    for (const h of raw.health || []) {
      if (!h || typeof h !== "object") continue;
      const m = h.model || {};
      const mid = String(m.id || "").trim();
      if (!mid) continue;
      if (allowedModelIds && !allowedModelIds.has(mid)) continue;
      const pid = m.provider || (mid.includes("/") ? mid.split("/", 1)[0] : "");
      if (!modelMeta.has(mid)) {
        modelMeta.set(mid, { id: mid, name: m.name || mid, provider: pid });
      }
      companionHealthByModel.set(mid, h);
    }

    for (const item of raw.history || []) {
      if (!item || typeof item !== "object") continue;
      for (const res of item.results || []) {
        if (!res || typeof res !== "object") continue;
        const mid = String(res.model?.id || "").trim();
        if (!mid) continue;
        if (allowedModelIds && !allowedModelIds.has(mid)) continue;
        const pid = res.model?.provider || (mid.includes("/") ? mid.split("/", 1)[0] : "");
        if (!modelMeta.has(mid)) {
          modelMeta.set(mid, { id: mid, name: res.model?.name || mid, provider: pid });
        }
        const started = isoToMs(res.startedAt ?? item.startedAt) || null;
        const ended = isoToMs(res.endedAt ?? item.endedAt) || started || null;
        const dur = started && ended && ended >= started ? Math.trunc(ended - started) : null;
        addRun(mid, {
          runId: item.id ? String(item.id).slice(0, 12) : null,
          batchId: null,
          account: null,
          _rawAccount: null,
          accountActive: null,
          status: res.status || null,
          error: res.error || null,
          startedAt: started,
          endedAt: ended,
          checkedAtMs: ended || started || 0,
          durationMs: dur,
          source: item.source || null,
          api: null,
          versionId: null,
          artworkKind: null,
          artworkTitle: null,
          artworkSize: 0,
          runner: "companion",
        });
      }
    }

    const out = [];
    for (const [mid, m] of [...modelMeta.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const pid = m.provider || (mid.includes("/") ? mid.split("/", 1)[0] : "");
      const provActive = activeAccounts.get(pid) || new Set();
      const compHealth = companionHealthByModel.get(mid) || null;
      const compArt = compHealth?.lastArtwork && typeof compHealth.lastArtwork === "object" ? compHealth.lastArtwork : null;
      const compCode = typeof compArt?.code === "string" ? compArt.code : "";

      let rawVersions = this.pelicanArchive.listVersions(mid).filter((v) => {
        if (v.account && allowedAccountFn && !allowedAccountFn(pid, v.account)) return false;
        return true;
      });
      if (!rawVersions.length && compArt && ["html", "svg"].includes(compArt.kind) && compCode) {
        const savedTs = isoToMs(compArt.savedAt || compHealth.checkedAt);
        rawVersions = [{
          id: "latest",
          account: null,
          kind: compArt.kind,
          title: extractArtworkTitle(compCode),
          savedAt: savedTs,
          checkedAt: isoToMs(compHealth.checkedAt) || savedTs,
          runId: null,
          source: null,
          durationMs: null,
          size: Buffer.byteLength(compCode, "utf8"),
          isLatest: true,
        }];
      }

      const versions = rawVersions.map((v, idx) => {
        const rawAcc = v.account || null;
        return {
          ...v,
          account: redact && rawAcc ? redactLabel(rawAcc, redactMap, "Account") : rawAcc,
          ...(includeRawAccount ? { _rawAccount: rawAcc } : {}),
          accountActive: resolveAccountActive(pid, rawAcc),
          isLatest: idx === 0,
        };
      });

      const rawHist = (historyByModel.get(mid) || []).sort(
        (a, b) => Number(b.checkedAtMs || b.endedAt || b.startedAt || 0) - Number(a.checkedAtMs || a.endedAt || a.startedAt || 0),
      );

      // If companion health exists without a matching history entry, synthesize one entry
      if (!rawHist.length && compHealth) {
        const ts = isoToMs(compHealth.checkedAt);
        rawHist.push({
          runId: ts ? `comp-${ts}` : null,
          batchId: null,
          account: null,
          _rawAccount: null,
          accountActive: null,
          status: compHealth.status || null,
          error: compHealth.error || null,
          startedAt: ts || null,
          endedAt: ts || null,
          checkedAtMs: ts,
          durationMs: null,
          source: "scheduled",
          api: null,
          versionId: null,
          artworkKind: compArt?.kind || null,
          artworkTitle: extractArtworkTitle(compCode),
          artworkSize: compCode ? Buffer.byteLength(compCode, "utf8") : 0,
          runner: "companion",
        });
      }

      const linkedHist = rawHist.slice(0, 60).map((item) => {
        let matchedVer = item.versionId ? versions.find((v) => v.id === item.versionId) || null : null;
        const itemEnd = isoToMs(item.endedAt || item.startedAt);
        if (!matchedVer && item.status === "completed") {
          for (const v of versions) {
            if (item.runId && v.runId && String(v.runId).startsWith(String(item.runId))) {
              matchedVer = v;
              break;
            }
            const vTs = isoToMs(v.checkedAt || v.savedAt);
            const sameAcc = (v._rawAccount ?? v.account ?? null) === (item._rawAccount ?? item.account ?? null);
            if (sameAcc && itemEnd && vTs && Math.abs(itemEnd - vTs) <= 15_000) {
              matchedVer = v;
              break;
            }
          }
        }
        return {
          ...item,
          versionId: matchedVer?.id || item.versionId || null,
          artworkTitle: item.artworkTitle || matchedVer?.title || null,
          artworkKind: item.artworkKind || matchedVer?.kind || null,
          artworkSize: item.artworkSize || matchedVer?.size || 0,
        };
      });

      const activeLatest = new Map();
      let latestDefault = null;
      for (const r of linkedHist) {
        const rawAcc = r._rawAccount;
        if (rawAcc === null) {
          if (!latestDefault) latestDefault = r;
          continue;
        }
        if (provActive.has(rawAcc) && !activeLatest.has(rawAcc)) {
          activeLatest.set(rawAcc, r);
        }
      }

      let primary =
        linkedHist.find((r) => r._rawAccount === null || r.accountActive === true) ||
        linkedHist[0] ||
        null;
      let liveStatus = primary?.status || compHealth?.status || null;
      let liveError = primary?.error || compHealth?.error || null;
      let liveCheckedAt = primary?.endedAt || primary?.startedAt || compHealth?.checkedAt || null;

      // If any currently active account's latest run failed, surface failed status (matching fingerprint semantics)
      for (const accRun of activeLatest.values()) {
        if (accRun.status && accRun.status !== "completed" && accRun.status !== "idle" && accRun.status !== "running") {
          if (!primary || primary._rawAccount !== null || accRun.checkedAtMs >= (primary.checkedAtMs || 0)) {
            liveStatus = accRun.status;
            liveError = accRun.error || `状态异常: ${accRun.status}`;
            liveCheckedAt = accRun.endedAt || accRun.startedAt || liveCheckedAt;
            primary = accRun;
            break;
          }
        }
      }

      const accStats = new Map();
      for (const r of linkedHist) {
        const key = r.account || "__default__";
        let st = accStats.get(key);
        if (!st) {
          st = {
            key,
            account: r.account,
            accountActive: r.accountActive,
            totalRuns: 0,
            completedCount: 0,
            failedCount: 0,
            latestStatus: r.status,
            latestError: r.error || null,
            latestCheckedAt: r.endedAt || r.startedAt || null,
            latestVersionId: r.versionId || null,
            latestRunId: r.runId || null,
          };
          accStats.set(key, st);
        }
        st.totalRuns++;
        if (r.status === "completed") st.completedCount++;
        else st.failedCount++;
        if (!st.latestVersionId && r.versionId) st.latestVersionId = r.versionId;
      }

      const accountsSummary = [...accStats.values()].sort((a, b) => {
        const ra = a.accountActive === true ? 0 : a.accountActive === null ? 1 : 2;
        const rb = b.accountActive === true ? 0 : b.accountActive === null ? 1 : 2;
        if (ra !== rb) return ra - rb;
        return isoToMs(b.latestCheckedAt) - isoToMs(a.latestCheckedAt);
      });

      const clean = (r) => {
        const copy = { ...r };
        if (!includeRawAccount) delete copy._rawAccount;
        return copy;
      };

      const cleanedVersions = versions.map((v) => {
        const copy = { ...v };
        if (!includeRawAccount) delete copy._rawAccount;
        return copy;
      });
      const latestVer = cleanedVersions[0] || null;
      const cleanedHistory = linkedHist.map(clean);

      out.push({
        model: {
          id: mid,
          name: m.name || mid,
          provider: pid,
        },
        status: liveStatus,
        error: liveError,
        checkedAt: liveCheckedAt,
        activeAccountCount: provActive.size,
        activeAccounts: [...activeLatest.values()].map(clean),
        latestDefault: latestDefault ? clean(latestDefault) : null,
        accountsSummary,
        hasArtwork: Boolean(cleanedVersions.length) || Boolean(compArt && ["html", "svg"].includes(compArt.kind) && compCode),
        artworkKind: latestVer?.kind || compArt?.kind || null,
        artworkSize: latestVer?.size || (compCode ? Buffer.byteLength(compCode, "utf8") : 0),
        artworkSavedAt: latestVer?.savedAt || compArt?.savedAt || null,
        artworkTitle: latestVer?.title || extractArtworkTitle(compCode),
        latestVersionId: latestVer?.id || null,
        archiveEnabled: this.pelicanArchive.enabled,
        archiveMax: this.pelicanArchive.maxPerModel,
        versions: cleanedVersions,
        totalHistory: rawHist.length,
        history: cleanedHistory,
        schedule,
        recentHistory: cleanedHistory.slice(0, 12),
      });
    }
    return out;
  }

  _annotateModels(rawModels, providers, groups, accountCounts, otherKeyNames) {
    const annotated = [];
    const allowedIds = new Set();
    for (const m of rawModels) {
      const mid = String(m?.id || "");
      if (!mid) continue;
      allowedIds.add(mid);
      const prefix = mid.includes("/") ? mid.split("/", 1)[0] : (m.owned_by || "other");
      const restriction = this._buildRestrictionsForModel(m, providers, groups, otherKeyNames);
      const pInfo = providers.get(prefix) || {};
      const gInfo = prefix === "group" && mid.includes("/") ? groups.get(mid.split("/", 2)[1]) : null;
      let acctPid = prefix;
      if (gInfo && Array.isArray(gInfo.members) && typeof gInfo.members[0] === "string" && gInfo.members[0].includes("/")) {
        acctPid = gInfo.members[0].split("/", 1)[0];
      }
      annotated.push({
        id: mid,
        displayName: m.display_name || m.name || mid,
        label: m.magpie_label || m.display_name || mid,
        provider: prefix,
        providerName: m.magpie_by || pInfo.name || prefix,
        ownedBy: m.owned_by || prefix,
        isGroup: prefix === "group",
        groupMembers: gInfo?.members || null,
        contextLength: m.context_length || m.context_window || null,
        maxOutputTokens: m.max_output_tokens || null,
        reasoning: Boolean(m.reasoning),
        reasoningLevels: m.reasoning_levels || [],
        modalities: m.modalities || {},
        prefers: m.magpie_prefers || null,
        restriction,
        accounts: accountCounts.get(acctPid) || null,
      });
    }
    return { annotated, allowedIds };
  }

  _annotateQuotaCards(rawCards, activeAccounts, inactiveAccounts, { redact = false, redactMap = new Map() } = {}) {
    const out = [];
    for (const card of rawCards || []) {
      if (!card || typeof card !== "object") continue;
      const c = { ...card };
      const pid = String(c.provider || "");
      const user = String(c.user || "").trim();
      if (user) {
        if ((activeAccounts.get(pid) || new Set()).has(user)) c.accountStatus = "active";
        else if ((inactiveAccounts.get(pid) || new Set()).has(user)) c.accountStatus = "paused";
        else c.accountStatus = "unknown";
        if (redact) {
          c.user = redactLabel(user, redactMap, "Account");
          if (typeof c.error === "string" && c.error.includes(user)) {
            c.error = c.error.replaceAll(user, c.user);
          }
        }
      } else {
        c.accountStatus = c.error ? "error" : "active";
      }
      out.push(c);
    }
    return out;
  }

  _resolvePelicanArtwork(modelId, versionId = "") {
    const raw = readJsonSafe(join(this.configDir, "pelican-bench", "monitor.json")) || {};
    try {
      this.pelicanArchive.sync(raw);
    } catch { /* ignore */ }

    if (versionId && versionId !== "latest") {
      const archived = this.pelicanArchive.getArtwork(modelId, versionId);
      if (archived) return { status: 200, data: archived };
      return { status: 404, data: { error: "Archived Pelican artwork version not found" } };
    }

    const versions = this.pelicanArchive.listVersions(modelId);
    for (const h of raw.health || []) {
      const m = h?.model || {};
      if (String(m.id || "").trim() !== modelId) continue;
      const art = h.lastArtwork;
      if (art && ["html", "svg"].includes(art.kind) && typeof art.code === "string" && art.code.trim()) {
        return {
          status: 200,
          data: {
            model: modelId,
            name: m.name || modelId,
            version: versions[0]?.id || "latest",
            title: versions[0]?.title || extractArtworkTitle(art.code),
            kind: art.kind,
            code: art.code,
            savedAt: art.savedAt || h.checkedAt || null,
            checkedAt: h.checkedAt || null,
            durationMs: versions[0]?.durationMs ?? null,
            source: versions[0]?.source || null,
            size: Buffer.byteLength(art.code, "utf8"),
          },
        };
      }
    }

    if (versions.length) {
      const archived = this.pelicanArchive.getArtwork(modelId, versions[0].id);
      if (archived) return { status: 200, data: archived };
    }
    return { status: 404, data: { error: "No Pelican artwork available for this model" } };
  }

  /** The ids of the gateway's models that the member's keys may use. */
  async modelIdsForMember(activeMemberKeys, accountGroups = []) {
    const enabledKeys = (activeMemberKeys || []).filter((k) => k && !k.off);
    if (enabledKeys.length === 0) return [];
    const { providers } = this.loadProvidersState();
    const { active: activeAccounts, aliases: loginAliases } = this.loadLoginsState();
    const res = await this._fetchModels(providers);
    if (res.status !== 200) return [];
    const ctx = { activeAccounts, loginAliases, providers };
    return res.models.filter((m) => enabledKeys.some((k) => keyAllowsModel(k, m.id, accountGroups, ctx))).map((m) => m.id);
  }

  /**
   * Computes allowed model IDs + live overview for a logged-in portal member WITHOUT storing plaintext user keys.
   * Uses loopback read-only gateway endpoints and enforces strict server-side filtering against the member's active keys.
   */
  async getOverviewForMember(member, activeMemberKeys, accountGroups = []) {
    const cfg = this.getConfig();
    const redact = Boolean(cfg.hub?.redactAccounts);
    const enabledKeys = (activeMemberKeys || []).filter((k) => k && !k.off);
    if (!member || enabledKeys.length === 0) {
      return {
        hubAvailable: true,
        hubVersion: HUB_VERSION,
        title: cfg.hub?.title || cfg.portalTitle || "Magpie 团队中心",
        generatedAt: new Date().toISOString(),
        key: { name: member?.display_name || member?.email || "", quotasAllowed: false, keyCount: 0 },
        models: [],
        quotas: { allowed: false, status: 403, cards: [] },
        quality: { fingerprints: [], pelicans: [] },
      };
    }

    const { providers, groups } = this.loadProvidersState();
    const { active: activeAccounts, inactive: inactiveAccounts, counts: accountCounts, aliases: loginAliases } = this.loadLoginsState();

    const [modelsRes, cardsRes] = await Promise.all([
      this._fetchModels(providers),
      enabledKeys.some((k) => k.quotas)
        ? this._gwGet("/v1/magpie/quotas/cards")
        : Promise.resolve({ status: 403, body: null }),
    ]);

    const allModels = modelsRes.status === 200 ? modelsRes.models : [];
    const modelCtx = { activeAccounts, loginAliases, providers };
    const scopedRawModels = allModels.filter((m) =>
      enabledKeys.some((k) => keyAllowsModel(k, m.id, accountGroups, modelCtx)),
    );

    const ownNames = new Set(enabledKeys.map((k) => String(k.name || "").trim()).filter(Boolean));
    const otherKeyNames = this.loadCallerKeyNames();
    for (const n of ownNames) otherKeyNames.delete(n);

    const { annotated, allowedIds } = this._annotateModels(scopedRawModels, providers, groups, accountCounts, otherKeyNames);
    const allowedProviders = new Set(annotated.map((m) => m.provider));
    for (const m of annotated) {
      if (m.isGroup && Array.isArray(m.groupMembers)) {
        for (const gm of m.groupMembers) {
          if (typeof gm === "string" && gm.includes("/")) allowedProviders.add(gm.split("/", 1)[0]);
        }
      }
    }

    const redactMap = new Map();
    const quotasAllowed = enabledKeys.some((k) => k.quotas) && cardsRes.status === 200 && Array.isArray(cardsRes.body?.data);
    let quotaCards = [];
    if (quotasAllowed) {
      const filteredCards = cardsRes.body.data.filter((card) => {
        const pid = String(card?.provider || "");
        if (!allowedProviders.has(pid)) return false;
        return enabledKeys.some((k) => keyAllowsAccountCard(k, card, accountGroups, loginAliases));
      });
      quotaCards = this._annotateQuotaCards(filteredCards, activeAccounts, inactiveAccounts, { redact, redactMap });
    }

    const allowedAccountFn = (pid, rawAcc) =>
      enabledKeys.some((k) => keyAllowsAccountCard({ ...k, quotas: true }, { provider: pid, user: rawAcc }, accountGroups, loginAliases));

    const fingerprints = this.buildFingerprintSummary(allowedIds, activeAccounts, inactiveAccounts, {
      redact,
      redactMap,
      allowedAccountFn,
    });
    const pelicans = this.buildPelicanSummary(allowedIds, activeAccounts, inactiveAccounts, {
      redact,
      redactMap,
      allowedAccountFn,
    });

    return {
      hubAvailable: true,
      hubVersion: HUB_VERSION,
      title: cfg.hub?.title || cfg.portalTitle || "Magpie 团队中心",
      generatedAt: new Date().toISOString(),
      key: {
        name: enabledKeys.map((k) => k.name).filter(Boolean).join(", "),
        keyCount: enabledKeys.length,
        quotasAllowed,
      },
      models: annotated,
      quotas: {
        allowed: quotasAllowed,
        status: cardsRes.status,
        cards: quotaCards,
      },
      quality: {
        fingerprints,
        pelicans,
      },
    };
  }

  async getPelicanArtworkForMember(member, activeMemberKeys, accountGroups, modelId, versionId = "") {
    const mid = String(modelId || "").trim();
    const vid = String(versionId || "").trim();
    if (!mid) return { status: 400, data: { error: "model parameter is required" } };
    if (vid && vid !== "latest" && !VERSION_ID_RE.test(vid)) {
      return { status: 400, data: { error: "Invalid version parameter" } };
    }
    const enabledKeys = (activeMemberKeys || []).filter((k) => k && !k.off);
    const { providers } = this.loadProvidersState();
    const { active: activeAccounts, aliases: loginAliases } = this.loadLoginsState();
    const modelCtx = { activeAccounts, loginAliases, providers };
    if (!member || !enabledKeys.some((k) => keyAllowsModel(k, mid, accountGroups, modelCtx))) {
      return { status: 403, data: { error: "当前账号无权查看该模型的测试结果" } };
    }
    const pid = mid.includes("/") ? mid.split("/", 1)[0] : "";
    const accountPermitted = (rawAcc) =>
      !rawAcc ||
      enabledKeys.some((k) => keyAllowsAccountCard({ ...k, quotas: true }, { provider: pid, user: rawAcc }, accountGroups, loginAliases));

    let res = this._resolvePelicanArtwork(mid, vid);
    if (res.status === 200 && res.data?.account && !accountPermitted(res.data.account)) {
      if (vid && vid !== "latest") {
        return { status: 403, data: { error: "当前账号无权查看该上游账号的测试结果" } };
      }
      // Fall back to latest permitted archived version
      const permittedVer = this.pelicanArchive.listVersions(mid).find((v) => accountPermitted(v.account));
      if (!permittedVer) {
        return { status: 403, data: { error: "当前账号无权查看该模型的测试结果" } };
      }
      res = this._resolvePelicanArtwork(mid, permittedVer.id);
    }
    if (res.status === 200 && res.data?.account && this.getConfig?.()?.hub?.redactAccounts) {
      res = { ...res, data: { ...res.data, account: "已脱敏账号" } };
    }
    return res;
  }

  getPelicanArtworkForAdmin(modelId, versionId = "") {
    const mid = String(modelId || "").trim();
    const vid = String(versionId || "").trim();
    if (!mid) return { status: 400, data: { error: "model parameter is required" } };
    if (vid && vid !== "latest" && !VERSION_ID_RE.test(vid)) {
      return { status: 400, data: { error: "Invalid version parameter" } };
    }
    return this._resolvePelicanArtwork(mid, vid);
  }

  /**
   * Unscoped health snapshot for Admin UI and background degradation monitoring.
   */
  getAdminHealthSnapshot() {
    const { active: activeAccounts, inactive: inactiveAccounts } = this.loadLoginsState();
    const fingerprints = this.buildFingerprintSummary(null, activeAccounts, inactiveAccounts, {
      redact: false,
      includeRawAccount: true,
    });
    const pelicans = this.buildPelicanSummary(null, activeAccounts, inactiveAccounts, {
      redact: false,
      includeRawAccount: true,
    });
    return {
      generatedAt: new Date().toISOString(),
      fingerprints,
      pelicans,
    };
  }
}
