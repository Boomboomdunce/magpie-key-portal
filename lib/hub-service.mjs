import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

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

function decodeHtmlEntities(str) {
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)));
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

function expandAccountRules(accounts, accountGroups) {
  const byId = new Map((accountGroups || []).map((g) => [String(g.id || ""), g]));
  const includes = [];
  const excludes = [];
  for (const raw of accounts || []) {
    const entry = String(raw || "").trim();
    if (!entry) continue;
    if (entry.startsWith("!@")) {
      const grp = byId.get(entry.slice(2));
      for (const a of grp?.accounts || []) excludes.push(String(a).toLowerCase());
    } else if (entry.startsWith("@")) {
      const grp = byId.get(entry.slice(1));
      for (const a of grp?.accounts || []) includes.push(String(a).toLowerCase());
    } else if (entry.includes("/!")) {
      const [pid, ref] = entry.split("/!", 2);
      excludes.push(`${pid}/${ref}`.toLowerCase());
    } else {
      includes.push(entry.toLowerCase());
    }
  }
  return { includes, excludes };
}

export function keyAllowsModel(key, modelId, accountGroups = [], ctx = null) {
  if (!key || key.off || key.lan || key.admin || key.browser) return false;
  const models = Array.isArray(key.models) ? key.models : [];
  if (models.length === 1 && models[0] === "-") return false;
  const accounts = Array.isArray(key.accounts) ? key.accounts : [];
  const { includes } = expandAccountRules(accounts, accountGroups);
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
  const { includes, excludes } = expandAccountRules(accounts, accountGroups);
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

  listVersions(modelId) {
    const items = this._index[modelId] || [];
    return items.map((it, idx) => ({
      id: it.id,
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
  constructor({ configDir, archiveDir, getConfig, fetchImpl = fetch }) {
    this.configDir = configDir;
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

  async _gwGet(path, { token = "", clientIp = "", userAgent = "magpie", extraHeaders = {} } = {}) {
    const headers = {
      "User-Agent": userAgent,
      Accept: "application/json",
      ...extraHeaders,
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (clientIp) headers["X-Forwarded-For"] = clientIp;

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

  async _fetchScopedModels({ token = "", clientIp = "" }, providers) {
    const first = await this._gwGet("/v1/models", {
      token,
      clientIp,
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
          this._gwGet("/v1/models", { token, clientIp, userAgent: ua, extraHeaders: { "X-Magpie-Drawers": "1" } }),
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

  buildFingerprintSummary(allowedModelIds, activeAccounts, inactiveAccounts, { redact = false, redactMap = new Map(), includeRawAccount = false } = {}) {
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
      for (const r of runs) {
        const rawAcc = r._rawAccount;
        if (rawAcc && provActive.has(rawAcc) && !activeLatest.has(rawAcc) && r.state === "completed") {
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
        activeAccounts: [...activeLatest.values()].map(clean),
        accountsSummary,
        history: cleanedHistory,
        recentRuns: cleanedHistory.slice(0, 12),
      });
    }
    return out;
  }

  buildPelicanSummary(allowedModelIds) {
    const raw = readJsonSafe(join(this.configDir, "pelican-bench", "monitor.json")) || {};
    if (raw && typeof raw === "object") {
      try {
        this.pelicanArchive.sync(raw);
      } catch { /* ignore */ }
    }
    const cfg = raw.config && typeof raw.config === "object" ? raw.config : {};
    const schedule = {
      enabled: Boolean(cfg.enabled),
      intervalMs: cfg.intervalMs ?? null,
      nextRunAt: raw.nextRunAt ?? null,
    };

    const historyByModel = new Map();
    for (const item of raw.history || []) {
      if (!item || typeof item !== "object") continue;
      for (const res of item.results || []) {
        if (!res || typeof res !== "object") continue;
        const mid = String(res.model?.id || "").trim();
        if (!mid) continue;
        if (allowedModelIds && !allowedModelIds.has(mid)) continue;
        const started = res.startedAt ?? item.startedAt ?? null;
        const ended = res.endedAt ?? item.endedAt ?? null;
        const dur = typeof started === "number" && typeof ended === "number" && ended >= started
          ? Math.trunc(ended - started)
          : null;
        if (!historyByModel.has(mid)) historyByModel.set(mid, []);
        historyByModel.get(mid).push({
          runId: item.id ? String(item.id).slice(0, 12) : null,
          status: res.status || null,
          error: res.error || null,
          startedAt: started,
          endedAt: ended,
          durationMs: dur,
          source: item.source || null,
        });
      }
    }

    const out = [];
    for (const h of raw.health || []) {
      if (!h || typeof h !== "object") continue;
      const m = h.model || {};
      const mid = String(m.id || "").trim();
      if (!mid) continue;
      if (allowedModelIds && !allowedModelIds.has(mid)) continue;
      const art = h.lastArtwork && typeof h.lastArtwork === "object" ? h.lastArtwork : null;
      const code = typeof art?.code === "string" ? art.code : "";
      let versions = this.pelicanArchive.listVersions(mid);
      if (!versions.length && art && ["html", "svg"].includes(art.kind) && code) {
        const savedTs = isoToMs(art.savedAt || h.checkedAt);
        versions = [{
          id: "latest",
          kind: art.kind,
          title: extractArtworkTitle(code),
          savedAt: savedTs,
          checkedAt: isoToMs(h.checkedAt) || savedTs,
          runId: null,
          source: null,
          durationMs: null,
          size: Buffer.byteLength(code, "utf8"),
          isLatest: true,
        }];
      }

      const hist = (historyByModel.get(mid) || []).sort(
        (a, b) => Number(b.endedAt || b.startedAt || 0) - Number(a.endedAt || a.startedAt || 0),
      );
      const linkedHist = hist.slice(0, 50).map((item) => {
        let matchedVer = null;
        const itemEnd = isoToMs(item.endedAt || item.startedAt);
        if (item.status === "completed") {
          for (const v of versions) {
            if (item.runId && v.runId && String(v.runId).startsWith(String(item.runId))) {
              matchedVer = v;
              break;
            }
            const vTs = isoToMs(v.checkedAt || v.savedAt);
            if (itemEnd && vTs && Math.abs(itemEnd - vTs) <= 15_000) {
              matchedVer = v;
              break;
            }
          }
        }
        return {
          ...item,
          versionId: matchedVer?.id || null,
          artworkTitle: matchedVer?.title || null,
        };
      });

      const latestVer = versions[0] || null;
      out.push({
        model: {
          id: mid,
          name: m.name || mid,
          provider: m.provider || (mid.includes("/") ? mid.split("/", 1)[0] : ""),
        },
        status: h.status || null,
        error: h.error || null,
        checkedAt: h.checkedAt || null,
        hasArtwork: Boolean(versions.length) || Boolean(art && ["html", "svg"].includes(art.kind) && code),
        artworkKind: latestVer?.kind || art?.kind || null,
        artworkSize: latestVer?.size || (code ? Buffer.byteLength(code, "utf8") : 0),
        artworkSavedAt: latestVer?.savedAt || art?.savedAt || null,
        artworkTitle: latestVer?.title || extractArtworkTitle(code),
        latestVersionId: latestVer?.id || null,
        archiveEnabled: this.pelicanArchive.enabled,
        archiveMax: this.pelicanArchive.maxPerModel,
        versions,
        totalHistory: hist.length,
        history: linkedHist,
        schedule,
        recentHistory: linkedHist.slice(0, 12),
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

  /**
   * Backward-compatible /_hub/api/overview authenticated with a caller's Bearer gateway key.
   * Always sends a strictly non-loopback X-Forwarded-For so Magpie enforces key auth & scoping.
   */
  async getOverviewByBearer(token, clientIp) {
    if (!token) return { status: 401, data: { error: "Gateway API key required" } };
    const safeIp = nonLoopbackIp(clientIp, "");

    const lim = await this._gwGet("/v1/magpie/limit", { token, clientIp: safeIp });
    if (lim.status === 401 || lim.status === 403) {
      return { status: 401, data: { error: "Invalid or disabled gateway key" } };
    }
    if (lim.status !== 200 || !lim.body || typeof lim.body !== "object") {
      return { status: 502, data: { error: "Unable to verify gateway key with Magpie" } };
    }

    const cfg = this.getConfig();
    const redact = Boolean(cfg.hub?.redactAccounts);
    const { providers, groups } = this.loadProvidersState();
    const { active: activeAccounts, inactive: inactiveAccounts, counts: accountCounts } = this.loadLoginsState();

    const [meRes, cardsRes, modelsRes] = await Promise.all([
      this._gwGet("/v1/magpie/me", { token, clientIp: safeIp }),
      this._gwGet("/v1/magpie/quotas/cards", { token, clientIp: safeIp }),
      this._fetchScopedModels({ token, clientIp: safeIp }, providers),
    ]);
    if (modelsRes.status !== 200) {
      return { status: 502, data: { error: "Failed to fetch models from Magpie gateway" } };
    }

    const meObj = meRes.status === 200 && meRes.body && typeof meRes.body === "object" ? meRes.body : {};
    const callerKeyName = String(meObj.name || lim.body.key || "").trim();
    const otherKeyNames = this.loadCallerKeyNames();
    if (callerKeyName) otherKeyNames.delete(callerKeyName);

    const { annotated, allowedIds } = this._annotateModels(modelsRes.models, providers, groups, accountCounts, otherKeyNames);
    const redactMap = new Map();
    const quotasAllowed = cardsRes.status === 200 && cardsRes.body && typeof cardsRes.body === "object";
    const quotaCards = quotasAllowed
      ? this._annotateQuotaCards(cardsRes.body.data || [], activeAccounts, inactiveAccounts, { redact, redactMap })
      : [];

    const fingerprints = this.buildFingerprintSummary(allowedIds, activeAccounts, inactiveAccounts, { redact, redactMap });
    const pelicans = this.buildPelicanSummary(allowedIds);

    return {
      status: 200,
      data: {
        hubAvailable: true,
        hubVersion: HUB_VERSION,
        title: cfg.hub?.title || cfg.portalTitle || "Magpie Remote Hub",
        generatedAt: new Date().toISOString(),
        magpieVersion: meObj.version || null,
        key: {
          name: callerKeyName,
          readOnly: Boolean(meObj.readOnly),
          heldTo: lim.body.heldTo || [],
          limited: Boolean(lim.body.limited),
          limits: meObj.limits || [],
          usage: meObj.usage || {},
          topModels: (meObj.topModels || []).slice(0, 8),
          quotasAllowed: Boolean(lim.body.quotas),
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
      },
    };
  }

  async getPelicanArtworkByBearer(token, clientIp, modelId, versionId = "") {
    if (!token) return { status: 401, data: { error: "Gateway API key required" } };
    const mid = String(modelId || "").trim();
    const vid = String(versionId || "").trim();
    if (!mid) return { status: 400, data: { error: "model parameter is required" } };
    if (vid && vid !== "latest" && !VERSION_ID_RE.test(vid)) {
      return { status: 400, data: { error: "Invalid version parameter" } };
    }
    const safeIp = nonLoopbackIp(clientIp, "");
    const lim = await this._gwGet("/v1/magpie/limit", { token, clientIp: safeIp });
    if (lim.status === 401 || lim.status === 403) {
      return { status: 401, data: { error: "Invalid or disabled gateway key" } };
    }
    if (lim.status !== 200) return { status: 502, data: { error: "Unable to verify gateway key" } };

    const { providers } = this.loadProvidersState();
    const modelsRes = await this._fetchScopedModels({ token, clientIp: safeIp }, providers);
    if (modelsRes.status !== 200) return { status: 502, data: { error: "Failed to fetch models" } };
    const allowed = new Set(modelsRes.models.map((m) => m.id));
    if (!allowed.has(mid)) return { status: 403, data: { error: "Model not permitted for this gateway key" } };
    return this._resolvePelicanArtwork(mid, vid);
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
      this._fetchScopedModels({}, providers),
      enabledKeys.some((k) => k.quotas)
        ? this._gwGet("/v1/magpie/quotas/cards", {})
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

    const fingerprints = this.buildFingerprintSummary(allowedIds, activeAccounts, inactiveAccounts, { redact, redactMap });
    const pelicans = this.buildPelicanSummary(allowedIds);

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
    const pelicans = this.buildPelicanSummary(null);
    return {
      generatedAt: new Date().toISOString(),
      fingerprints,
      pelicans,
    };
  }
}
