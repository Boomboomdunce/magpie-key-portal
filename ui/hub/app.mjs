const $ = (id) => document.getElementById(id);

const MODE = document.querySelector('meta[name="hub-mode"]')?.content || "web";
const PLUGIN_TOKEN = document.querySelector('meta[name="hub-token"]')?.content || "";
const HUB_TITLE = document.querySelector('meta[name="hub-title"]')?.content || "远端总览";
const STORAGE_KEY = "magpieRemoteHub.gatewayKey";
const THEME_KEY = "magpieRemoteHub.theme";

const PREVIEW_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  "font-src data:",
  "connect-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "media-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

const state = {
  mode: MODE,
  webKey: "",
  selectedRemoteId: "",
  activeTab: "all",
  providerFilter: "all",
  onlyRestricted: false,
  searchQuery: "",
  overview: null,
  artworkCache: new Map(),
  fpViewByModel: new Map(),
  pelViewByModel: new Map(),
  modalCtx: null,
  loading: false,
};

function initTheme() {
  const paramTheme = new URLSearchParams(location.search).get("theme");
  const saved = (() => {
    try { return localStorage.getItem(THEME_KEY); } catch { return null; }
  })();
  const initial = ["light", "dark"].includes(paramTheme)
    ? paramTheme
    : ["light", "dark"].includes(saved)
      ? saved
      : matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light";
  applyTheme(initial, false);
}

function applyTheme(theme, persist = true) {
  document.documentElement.dataset.theme = theme;
  $("theme-btn").textContent = theme === "dark" ? "浅色" : "深色";
  if (persist) {
    try { localStorage.setItem(THEME_KEY, theme); } catch { /* ignore */ }
  }
}

let toastTimer = 0;
function showToast(text) {
  const node = $("toast");
  node.textContent = text;
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { node.hidden = true; }, 2200);
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = String(v);
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
    else if (k === "dataset" && typeof v === "object") {
      for (const [dk, dv] of Object.entries(v)) node.dataset[dk] = String(dv);
    } else if (v === true) node.setAttribute(k, "");
    else node.setAttribute(k, String(v));
  }
  for (const ch of children.flat()) {
    if (ch === undefined || ch === null || ch === false) continue;
    node.append(ch instanceof Node ? ch : document.createTextNode(String(ch)));
  }
  return node;
}

function formatNumber(n) {
  if (typeof n !== "number" || !Number.isFinite(n)) return "0";
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}K`;
  return n.toLocaleString("en-US");
}

function formatContext(n) {
  if (!n || typeof n !== "number") return "";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}K`;
  return String(n);
}

function formatCost(c) {
  if (typeof c !== "number" || !Number.isFinite(c) || c <= 0) return "";
  if (c >= 100) return `$${c.toFixed(0)}`;
  if (c >= 1) return `$${c.toFixed(2)}`;
  return `$${c.toFixed(3)}`;
}

function formatDuration(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "-";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec < 10 ? sec.toFixed(1) : Math.round(sec)} 秒`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return s ? `${m} 分 ${s} 秒` : `${m} 分钟`;
}

function formatInterval(ms) {
  if (!ms || typeof ms !== "number") return "";
  const hours = ms / 3_600_000;
  if (hours >= 24 && hours % 24 === 0) return `每 ${hours / 24} 天`;
  if (hours >= 1) return `每 ${Number.isInteger(hours) ? hours : hours.toFixed(1)} 小时`;
  return `每 ${Math.round(ms / 60_000)} 分钟`;
}

function formatSource(src) {
  if (src === "scheduled") return "定时";
  if (src === "manual") return "手动";
  return src || "";
}

function formatApiShort(api) {
  if (api === "responses") return "resp";
  if (api === "chat_completions") return "chat";
  return api || "-";
}

function parseTimestamp(ts) {
  if (!ts) return null;
  const d = typeof ts === "number" ? new Date(ts < 1e11 ? ts * 1000 : ts) : new Date(ts);
  return Number.isNaN(d.getTime()) ? null : d;
}

function formatDateTime(ts) {
  const d = parseTimestamp(ts);
  if (!d) return "-";
  const pad = (x) => String(x).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatRelative(ts) {
  const d = parseTimestamp(ts);
  if (!d) return "-";
  const diff = Date.now() - d.getTime();
  const abs = Math.abs(diff);
  const future = diff < 0;
  if (abs < 60_000) return future ? "即将" : "刚刚";
  const mins = Math.round(abs / 60_000);
  if (mins < 60) return future ? `${mins} 分钟后` : `${mins} 分钟前`;
  const hrs = Math.floor(mins / 60);
  const remM = mins % 60;
  if (hrs < 48) {
    const label = remM ? `${hrs} 小时 ${remM} 分` : `${hrs} 小时`;
    return future ? `${label}后` : `${label}前`;
  }
  const days = Math.floor(hrs / 24);
  const remH = hrs % 24;
  const label = remH ? `${days} 天 ${remH} 小时` : `${days} 天`;
  return future ? `${label}后` : `${label}前`;
}

async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      showToast(`已复制：${text}`);
      return;
    }
  } catch { /* fallback below */ }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.append(ta);
  ta.select();
  try {
    document.execCommand("copy");
    showToast(`已复制：${text}`);
  } catch {
    showToast("复制失败，请手动选中复制");
  } finally {
    ta.remove();
  }
}

function previewDocument(artwork) {
  const code = String(artwork?.code || "");
  const metaTag = `<meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}"><meta name="referrer" content="no-referrer">`;
  if (artwork?.kind === "html" && /<html\b/i.test(code)) {
    // Preserve full HTML artwork's own responsive styling; only inject CSP + referrer isolation.
    const fallbackStyle = /<style\b/i.test(code)
      ? ""
      : `<style>html,body{margin:0;width:100%;height:100%;overflow:hidden;display:flex;align-items:center;justify-content:center}svg{width:100%;height:100%;max-width:100%;max-height:100%;display:block}</style>`;
    return /<head\b[^>]*>/i.test(code)
      ? code.replace(/<head\b[^>]*>/i, (m) => `${m}${metaTag}${fallbackStyle}`)
      : code.replace(/<html\b[^>]*>/i, (m) => `${m}<head>${metaTag}${fallbackStyle}</head>`);
  }
  return `<!doctype html><html><head><meta charset="utf-8">${metaTag}<style>html,body{margin:0;width:100%;height:100%;background:#f5f7fa;display:flex;align-items:center;justify-content:center;overflow:hidden}svg{width:100%;height:100%;max-width:100%;max-height:100%;display:block}</style></head><body>${code}</body></html>`;
}

function makePelicanIframe(artwork, title) {
  const doc = previewDocument(artwork);
  const frame = document.createElement("iframe");
  frame.className = "pelican-frame";
  frame.title = title;
  frame.setAttribute("sandbox", "allow-scripts");
  frame.referrerPolicy = "no-referrer";
  frame.src = `data:text/html;charset=utf-8,${encodeURIComponent(doc)}`;
  return frame;
}

async function apiGet(path) {
  const headers = { Accept: "application/json" };
  if (state.mode === "plugin") {
    headers["X-Hub-Token"] = PLUGIN_TOKEN;
  } else if (state.webKey) {
    headers["Authorization"] = `Bearer ${state.webKey}`;
  }
  const res = await fetch(path, {
    method: "GET",
    headers,
    credentials: "omit",
    cache: "no-store",
    signal: AbortSignal.timeout(20_000),
  });
  let json = null;
  try {
    json = await res.json();
  } catch { /* non-JSON */ }
  return { status: res.status, ok: res.ok, json };
}

function setBanner(text, kind = "info") {
  const b = $("banner");
  if (!text) {
    b.hidden = true;
    b.textContent = "";
    b.className = "banner";
    return;
  }
  b.textContent = text;
  b.className = `banner ${kind === "error" ? "banner-error" : kind === "warn" ? "banner-warn" : ""}`;
  b.hidden = false;
}

function setLoading(on) {
  state.loading = on;
  const btn = $("refresh-btn");
  btn.disabled = on;
  btn.classList.toggle("loading", on);
  $("refresh-label").textContent = on ? "刷新中…" : "刷新";
}

function switchTab(tabName) {
  state.activeTab = tabName;
  updateTabVisibility();
}

function updateTabVisibility() {
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === state.activeTab);
  });
  document.querySelectorAll(".panel-section").forEach((sec) => {
    const key = sec.dataset.section;
    sec.hidden = state.activeTab !== "all" && state.activeTab !== key;
  });
}

function formatRestrictionLabel(restriction) {
  if (!restriction) return null;
  const allowed = restriction.allowedAgents || [];
  const blocked = restriction.blockedAgents || [];
  if (allowed.length) {
    const text = `仅限 ${allowed.join(" · ")}`;
    const raw = restriction.rawOnlyAgents?.length ? `原始规则：${restriction.rawOnlyAgents.join(", ")}` : "";
    return { text, title: raw || text };
  }
  if (blocked.length) {
    const text = `禁止 ${blocked.join(" · ")}`;
    return { text, title: text };
  }
  return null;
}

function renderKPIs(data) {
  const models = data.models || [];
  const providers = new Set(models.map((m) => m.provider));
  const restrictedCount = models.filter((m) => m.restriction).length;
  $("kpi-models").textContent = `${models.length} 个`;
  $("kpi-models-sub").textContent = `${providers.size} 个供应商/路由组` + (restrictedCount ? ` · ${restrictedCount} 个有限制` : "");

  // Usage + Limits combined cleanly in one card
  const usage = data.key?.usage || {};
  const today = usage.today || {};
  const d7 = usage["7d"] || {};
  const d30 = usage["30d"] || {};
  const limits = data.key?.limits || [];
  $("kpi-usage").textContent = `${formatNumber(today.calls || 0)} 次`;
  const usageParts = [];
  if (today.cost > 0) usageParts.push(`今日 ${formatCost(today.cost)}`);
  if (d7.calls > 0) usageParts.push(`7天 ${formatNumber(d7.calls)}`);
  else if (d30.calls > 0) usageParts.push(`30天 ${formatNumber(d30.calls)}`);
  if (limits.length) {
    const first = limits[0];
    const used = Number(first.used || 0);
    const max = Number(first.max || first.limit || 0);
    usageParts.push(max > 0 ? `预算已用 ${Math.min(100, Math.round((used / max) * 100))}%` : `${limits.length} 条预算`);
  } else {
    usageParts.push("无预算上限");
  }
  $("kpi-usage-sub").textContent = usageParts.join(" · ");

  // KPI 3: Model Fingerprint (independent)
  const fps = data.quality?.fingerprints || [];
  const fpVal = $("kpi-fingerprint");
  fpVal.style.color = "";
  if (!data.hubAvailable) {
    fpVal.textContent = "未接入 Hub";
    $("kpi-fingerprint-sub").textContent = "远端未部署 /_hub 服务";
  } else if (!fps.length) {
    fpVal.textContent = "暂无记录";
    $("kpi-fingerprint-sub").textContent = "暂无模型指纹检测记录";
  } else {
    const suspects = fps.filter((f) => f.verdict === "suspect");
    const matches = fps.filter((f) => f.verdict === "match");
    const totalRuns = fps.reduce((sum, f) => sum + (f.totalRuns || (f.history || f.recentRuns || []).length), 0);
    const newestTs = Math.max(...fps.map((f) => parseTimestamp(f.latest?.checkedAt)?.getTime() || 0));
    if (suspects.length) {
      fpVal.textContent = `${suspects.length} 个疑似降级`;
      fpVal.style.color = "var(--danger)";
      $("kpi-fingerprint-sub").textContent = `${suspects.map((s) => s.model).join(", ")} · 共 ${totalRuns} 条历史`;
    } else if (matches.length) {
      fpVal.textContent = `${matches.length} 个指纹正常`;
      fpVal.style.color = "var(--success)";
      $("kpi-fingerprint-sub").textContent = `共 ${totalRuns} 条历史` + (newestTs ? ` · 最新 ${formatDateTime(newestTs)}` : "");
    } else {
      fpVal.textContent = `${fps.length} 个受检模型`;
      $("kpi-fingerprint-sub").textContent = `共 ${totalRuns} 条历史记录`;
    }
  }

  // KPI 4: Pelican Benchmark (independent)
  const pels = data.quality?.pelicans || [];
  const pelVal = $("kpi-pelican");
  pelVal.style.color = "";
  if (!data.hubAvailable) {
    pelVal.textContent = "未接入 Hub";
    $("kpi-pelican-sub").textContent = "远端未部署 /_hub 服务";
  } else if (!pels.length) {
    pelVal.textContent = "暂无作品";
    $("kpi-pelican-sub").textContent = "暂无鹈鹕骑车测试记录";
  } else {
    const okCount = pels.filter((p) => p.status === "completed").length;
    const totalVersions = pels.reduce((sum, p) => sum + ((p.versions || []).length || (p.hasArtwork ? 1 : 0)), 0);
    const totalHist = pels.reduce((sum, p) => sum + (p.totalHistory || (p.history || p.recentHistory || []).length), 0);
    pelVal.textContent = `${okCount} / ${pels.length} 通过`;
    pelVal.style.color = okCount === pels.length ? "var(--success)" : "var(--warning)";
    $("kpi-pelican-sub").textContent = `已存档 ${totalVersions} 版动画 · 共 ${totalHist} 次运行`;
  }
}

async function fetchArtwork(modelId, versionId = "") {
  const normVer = versionId && versionId !== "latest" ? versionId : "latest";
  const cacheKey = `${state.selectedRemoteId || "web"}::${modelId}::${normVer}`;
  if (state.artworkCache.has(cacheKey)) {
    return state.artworkCache.get(cacheKey);
  }
  const query = new URLSearchParams({ model: modelId });
  if (normVer !== "latest") query.set("version", normVer);
  if (state.mode === "plugin" && state.selectedRemoteId) {
    query.set("remote", state.selectedRemoteId);
  }
  const res = await apiGet(`./api/pelican-artwork?${query.toString()}`);
  if (!res.ok || !res.json?.code) {
    throw new Error(res.json?.error || `HTTP ${res.status}`);
  }
  state.artworkCache.set(cacheKey, res.json);
  if (res.json.version) {
    state.artworkCache.set(`${state.selectedRemoteId || "web"}::${modelId}::${res.json.version}`, res.json);
  }
  return res.json;
}

async function renderModalCurrentVersion() {
  const ctx = state.modalCtx;
  if (!ctx) return;
  const { modelId, modelName, versions, index } = ctx;
  const ver = versions[index] || null;
  const verLabel = ver ? (ver.isLatest ? "最新" : `v${versions.length - index}`) : "最新";
  const titleText = ver?.title ? `${modelName} · 《${ver.title}》` : `${modelName} · 鹈鹕骑车动画`;
  const subParts = [
    modelId,
    ver ? `${verLabel} · ${formatDateTime(ver.savedAt || ver.checkedAt)}` : null,
    ver?.durationMs ? `耗时 ${formatDuration(ver.durationMs)}` : null,
    ver?.size ? `${(ver.size / 1024).toFixed(1)} KB` : null,
    "只读沙箱预览",
  ].filter(Boolean);

  $("modal-title").textContent = titleText;
  $("modal-sub").textContent = subParts.join(" · ");

  const multi = versions.length > 1;
  $("modal-prev").hidden = !multi;
  $("modal-next").hidden = !multi;
  $("modal-ver-indicator").hidden = !multi;
  if (multi) {
    $("modal-prev").disabled = index >= versions.length - 1;
    $("modal-next").disabled = index <= 0;
    $("modal-ver-indicator").textContent = `第 ${index + 1} / ${versions.length} 版`;
  }

  const mount = $("modal-mount");
  mount.replaceChildren(el("div", { class: "modal-loading", text: "正在加载动画…" }));
  const reqId = (ctx.reqSeq = (ctx.reqSeq || 0) + 1);
  try {
    const art = await fetchArtwork(modelId, ver?.id || "latest");
    if (state.modalCtx !== ctx || ctx.reqSeq !== reqId) return;
    ctx.currentArtwork = art;
    mount.replaceChildren(makePelicanIframe(art, titleText));
  } catch (err) {
    if (state.modalCtx !== ctx || ctx.reqSeq !== reqId) return;
    mount.replaceChildren(el("div", { class: "modal-loading error-text", text: `加载作品失败：${err.message}` }));
  }
}

function openPreviewModal(modelId, modelName, versions, initialIndex = 0) {
  const safeVersions = versions?.length ? versions : [{ id: "latest", isLatest: true }];
  const idx = Math.max(0, Math.min(safeVersions.length - 1, initialIndex));
  state.modalCtx = { modelId, modelName, versions: safeVersions, index: idx, reqSeq: 0, currentArtwork: null };
  const modal = $("preview-modal");
  if (typeof modal.showModal === "function") modal.showModal();
  else modal.setAttribute("open", "");
  renderModalCurrentVersion();
}

function closePreviewModal() {
  state.modalCtx = null;
  const modal = $("preview-modal");
  if (typeof modal.close === "function") modal.close();
  else modal.removeAttribute("open");
  $("modal-mount").replaceChildren();
}

function verdictBadge(verdict, labelOverride = "") {
  if (verdict === "match") return el("span", { class: "badge badge-success", text: labelOverride || "✓ 指纹正常" });
  if (verdict === "suspect") return el("span", { class: "badge badge-danger", text: labelOverride || "⚠ 疑似降级" });
  if (verdict === "error") return el("span", { class: "badge badge-danger", text: labelOverride || "✗ 检测失败" });
  return el("span", { class: "badge badge-warning", text: labelOverride || "? 待确认" });
}

/* ============================================================================
 * Section 1: Model Fingerprint (Independent, Master-Detail with Full History)
 * ========================================================================== */

function renderFingerprintDetailPane(pane, fp, run, isLiveLatest, onBackToLatest) {
  pane.replaceChildren();
  if (!run) {
    pane.append(el("p", { class: "muted-sm", text: "暂无选中的检测记录。" }));
    return;
  }

  // Top context strip: live latest vs historical inspection banner
  if (isLiveLatest) {
    pane.append(
      el(
        "div",
        { class: "detail-banner detail-banner-live" },
        el(
          "div",
          { class: "detail-banner-left" },
          el("span", { class: "badge badge-accent", text: "当前线上结论" }),
          el("span", {
            class: "muted-sm",
            text: `检测于 ${formatDateTime(run.checkedAt)}（${formatRelative(run.checkedAt)}）`,
          }),
        ),
        run.jobId ? el("span", { class: "mono-muted", text: `#${run.jobId}` }) : null,
      ),
    );
  } else {
    pane.append(
      el(
        "div",
        { class: "detail-banner detail-banner-history" },
        el(
          "div",
          { class: "detail-banner-left" },
          el("span", { class: "badge badge-warning", text: "历史版本回看" }),
          el("span", {
            class: "muted-sm",
            text: `${formatDateTime(run.checkedAt)}（${formatRelative(run.checkedAt)}）`,
          }),
        ),
        el("button", {
          type: "button",
          class: "btn btn-secondary btn-sm",
          text: "返回最新线上结论",
          onclick: onBackToLatest,
        }),
      ),
    );
  }

  const probPct = typeof run.probability === "number" ? `${(run.probability * 100).toFixed(1)}%` : "-";
  const scoreTxt = typeof run.score === "number" ? run.score.toFixed(2) : "-";
  const accText = run.account
    ? `${run.account}${run.accountActive === true ? "（在线）" : run.accountActive === false ? "（已停用）" : ""}`
    : `默认线上路由（当前 ${fp.activeAccountCount || 0} 个在线账号）`;

  // Main verdict box
  pane.append(
    el(
      "div",
      { class: `verdict-box verdict-${run.verdict}` },
      el(
        "div",
        { class: "verdict-main" },
        el(
          "div",
          { style: "display:flex;align-items:center;gap:8px;flex-wrap:wrap" },
          verdictBadge(run.verdict),
          el("span", {
            class: "verdict-pred",
            text: run.state !== "completed"
              ? "本次检测失败"
              : run.prediction
                ? `实测：${run.prediction}`
                : "实测：未判定",
          }),
        ),
        run.state === "completed"
          ? el("span", { class: "muted-sm", text: `置信度 ${probPct} · 得分 ${scoreTxt}` })
          : null,
      ),
      el(
        "div",
        { class: "verdict-meta" },
        el("span", { text: `预期：${run.expected}` }),
        el("span", { text: `接口：${run.api || "-"}` }),
        el("span", { text: `${run.sampleCount || 0} 样本` }),
        run.durationMs ? el("span", { text: `耗时 ${formatDuration(run.durationMs)}` }) : null,
        el("span", { text: `目标：${accText}` }),
      ),
      run.error ? el("div", { class: "error-text", text: `错误：${run.error}` }) : null,
    ),
  );

  // Candidate score distribution bars
  if (run.candidates?.length) {
    const candList = el("div", { class: "cand-list" });
    run.candidates.forEach((c, idx) => {
      const pct = Math.max(0, Math.min(100, (c.probability || 0) * 100));
      const barClass =
        idx === 0
          ? run.verdict === "suspect"
            ? "cand-bar-fill suspect"
            : "cand-bar-fill top"
          : "cand-bar-fill";
      candList.append(
        el(
          "div",
          { class: "cand-row" },
          el("span", { class: "cand-name", text: c.displayName || c.model, title: c.model }),
          el("div", { class: "cand-bar-track" }, el("div", { class: barClass, style: `width:${Math.max(2, pct).toFixed(1)}%` })),
          el("span", { class: "cand-val", text: `${pct.toFixed(1)}% · ${c.score != null ? c.score.toFixed(2) : "-"}` }),
        ),
      );
    });
    pane.append(
      el("div", { class: "sub-label", text: "候选模型置信度与得分分布" }),
      candList,
    );
  }

  // Per-sample diagnostic table
  if (run.samples?.length) {
    const rows = run.samples.map((s) => {
      const countTxt = s.count != null && s.expectedCount != null ? `${s.count}/${s.expectedCount}` : "-";
      const fbTxt = typeof s.firstByteMs === "number" ? `${Math.round(s.firstByteMs)} ms` : "-";
      const ok = s.state === "completed" || s.state === "ok" || (!s.error && s.count > 0);
      return el(
        "tr",
        {},
        el("td", { class: "mono-td", text: `#${s.index}` }),
        el(
          "td",
          {},
          el("span", {
            class: `badge ${ok ? "badge-success" : "badge-danger"}`,
            text: ok ? "正常" : (s.state || "失败"),
          }),
        ),
        el("td", { class: "mono-td", text: s.responseModel || "-" }),
        el("td", { class: "mono-td", text: fbTxt }),
        el("td", { class: "mono-td", text: countTxt }),
      );
    });

    const maskNote =
      run.verdict === "suspect" && run.samples.some((s) => s.responseModel && s.responseModel.includes(run.expected))
        ? "（上游响应仍声明为预期模型，但统计指纹匹配为降级模型）"
        : "";

    pane.append(
      el("div", { class: "sub-label", text: `样本明细（${run.samples.length} 个）${maskNote}` }),
      el(
        "div",
        { class: "sample-table-wrap" },
        el(
          "table",
          { class: "sample-table" },
          el(
            "thead",
            {},
            el(
              "tr",
              {},
              el("th", { text: "样本" }),
              el("th", { text: "状态" }),
              el("th", { text: "响应声明模型" }),
              el("th", { text: "首字延迟" }),
              el("th", { text: "序列数" }),
            ),
          ),
          el("tbody", {}, ...rows),
        ),
      ),
    );
  }
}

function renderFingerprintSection(data) {
  const root = $("fingerprint-content");
  root.replaceChildren();

  if (!data.hubAvailable) {
    $("count-fingerprint").textContent = "0";
    $("fingerprint-meta").textContent = "未接入 Hub";
    root.append(
      el(
        "div",
        { class: "empty-card" },
        el("p", {
          class: "muted",
          text: "当前远程服务器未启用 /_hub 只读状态服务；在 VPS 部署 server/hub-server.py 后即可查看模型指纹检测与完整历史版本。",
        }),
      ),
    );
    return;
  }

  const fps = data.quality?.fingerprints || [];
  const displayNames = new Map((data.models || []).map((m) => [m.id, m.displayName]));
  const totalRunsAll = fps.reduce((sum, f) => sum + (f.totalRuns || (f.history || f.recentRuns || []).length), 0);

  $("count-fingerprint").textContent = String(fps.length);
  $("fingerprint-meta").textContent = fps.length
    ? `覆盖 ${fps.length} 个模型 · 共 ${totalRunsAll} 条历史记录`
    : "暂无记录";

  if (!fps.length) {
    root.append(
      el(
        "div",
        { class: "empty-card" },
        el("p", { class: "muted", text: "当前网关 Key 有权访问的模型暂未运行过模型指纹检测。" }),
      ),
    );
    return;
  }

  for (const fp of fps) {
    const modelName = displayNames.get(fp.model) || fp.model;
    const allRuns = fp.history?.length ? fp.history : fp.recentRuns || (fp.latest ? [fp.latest] : []);
    const liveRunId = fp.latest?.runId || allRuns[0]?.runId || "";

    let view = state.fpViewByModel.get(fp.model);
    if (!view) {
      view = { accountFilter: "all", verdictFilter: "all", selectedRunId: liveRunId };
      state.fpViewByModel.set(fp.model, view);
    }
    if (!allRuns.some((r) => r.runId === view.selectedRunId)) {
      view.selectedRunId = liveRunId;
    }

    const head = el(
      "div",
      { class: "section-card-head head-fp" },
      el(
        "div",
        { class: "quality-title-group" },
        el("span", { class: "quality-title", text: modelName }),
        el("button", {
          type: "button",
          class: "mono-chip",
          text: fp.model,
          title: "点击复制模型 ID",
          onclick: () => copyText(fp.model),
        }),
        el("span", {
          class: "badge badge-neutral",
          text: `${fp.totalRuns || allRuns.length} 条历史 · ${fp.activeAccountCount || 0} 个在线账号`,
        }),
      ),
      el(
        "div",
        { class: "quality-title-group" },
        verdictBadge(
          fp.verdict,
          fp.verdict === "match"
            ? "✓ 当前线上正常"
            : fp.verdict === "suspect"
              ? "⚠ 当前线上疑似降级"
              : undefined,
        ),
      ),
    );

    const accountStrip = el("div", { class: "fp-account-strip" });
    const detailPane = el("div", { class: "fp-detail-pane" });
    const historyPane = el("div", { class: "fp-history-pane" });

    const matchesAccountFilter = (r) => {
      if (view.accountFilter === "all") return true;
      if (view.accountFilter === "active_only") return r.accountActive === true || !r.account;
      if (view.accountFilter === "__default__") return !r.account;
      return r.account === view.accountFilter;
    };

    const matchesVerdictFilter = (r) => {
      if (view.verdictFilter === "all") return true;
      return r.verdict === view.verdictFilter;
    };

    const refreshCardBody = () => {
      // 1. Account filter pills
      accountStrip.replaceChildren();
      const summaries = fp.accountsSummary || [];
      if (summaries.length > 0) {
        const activeOrDefaultCount = allRuns.filter((r) => r.accountActive === true || !r.account).length;
        const addAccPill = (key, label, dotClass = "") => {
          const btn = el(
            "button",
            {
              type: "button",
              class: `acc-pill${view.accountFilter === key ? " active" : ""}`,
              onclick: () => {
                view.accountFilter = key;
                const filteredAfter = allRuns.filter((r) => matchesAccountFilter(r) && matchesVerdictFilter(r));
                if (filteredAfter.length && !filteredAfter.some((r) => r.runId === view.selectedRunId)) {
                  view.selectedRunId = filteredAfter[0].runId;
                }
                refreshCardBody();
              },
            },
            dotClass ? el("span", { class: `status-dot ${dotClass}` }) : null,
            el("span", { text: label }),
          );
          accountStrip.append(btn);
        };

        addAccPill("all", `全部记录 (${allRuns.length})`);
        if (activeOrDefaultCount < allRuns.length) {
          addAccPill("active_only", `仅在线 & 默认路由 (${activeOrDefaultCount})`, "dot-online");
        }
        for (const s of summaries) {
          const name = s.account || "默认路由";
          const dot = s.accountActive === true ? "dot-online" : s.account === null ? "dot-default" : "dot-off";
          const suffix = s.accountActive === false ? " · 已停用" : "";
          addAccPill(s.key, `${name}${suffix} (${s.totalRuns})`, dot);
        }
      }

      // 2. Filtered runs for history list
      const filteredRuns = allRuns.filter((r) => matchesAccountFilter(r) && matchesVerdictFilter(r));
      const selectedRun =
        allRuns.find((r) => r.runId === view.selectedRunId) ||
        filteredRuns[0] ||
        fp.latest ||
        allRuns[0];
      if (selectedRun) view.selectedRunId = selectedRun.runId;

      // 3. Left pane: selected run full detail
      renderFingerprintDetailPane(
        detailPane,
        fp,
        selectedRun,
        Boolean(selectedRun && selectedRun.runId === liveRunId),
        () => {
          view.accountFilter = "all";
          view.verdictFilter = "all";
          view.selectedRunId = liveRunId;
          refreshCardBody();
        },
      );

      // 4. Right pane: filter bar + scrollable history versions
      historyPane.replaceChildren();
      const accScopedRuns = allRuns.filter(matchesAccountFilter);
      const vCounts = {
        all: accScopedRuns.length,
        match: accScopedRuns.filter((r) => r.verdict === "match").length,
        suspect: accScopedRuns.filter((r) => r.verdict === "suspect").length,
        uncertain: accScopedRuns.filter((r) => r.verdict === "uncertain").length,
        error: accScopedRuns.filter((r) => r.verdict === "error").length,
      };

      const vFilterBar = el("div", { class: "mini-filter-bar" });
      for (const [vk, vLabel] of [
        ["all", `全部 ${vCounts.all}`],
        ["match", `正常 ${vCounts.match}`],
        ["suspect", `疑似 ${vCounts.suspect}`],
        ["uncertain", `待确认 ${vCounts.uncertain}`],
        ["error", `失败 ${vCounts.error}`],
      ]) {
        if (vk !== "all" && vCounts[vk] === 0) continue;
        vFilterBar.append(
          el("button", {
            type: "button",
            class: `mini-chip${view.verdictFilter === vk ? " active" : ""}`,
            text: vLabel,
            onclick: () => {
              view.verdictFilter = vk;
              const nextFiltered = allRuns.filter((r) => matchesAccountFilter(r) && matchesVerdictFilter(r));
              if (nextFiltered.length && !nextFiltered.some((r) => r.runId === view.selectedRunId)) {
                view.selectedRunId = nextFiltered[0].runId;
              }
              refreshCardBody();
            },
          }),
        );
      }

      historyPane.append(
        el(
          "div",
          { class: "pane-head" },
          el("span", { class: "pane-title", text: `历史检测版本（${filteredRuns.length}）` }),
          vFilterBar,
        ),
      );

      const listEl = el("div", { class: "fp-history-list" });
      if (!filteredRuns.length) {
        listEl.append(el("p", { class: "muted-sm", style: "padding:14px;text-align:center", text: "当前筛选条件下没有历史检测记录。" }));
      } else {
        for (const r of filteredRuns) {
          const isSelected = selectedRun && r.runId === selectedRun.runId;
          const isInactive = r.accountActive === false;
          const isLive = r.runId === liveRunId;
          const vClass =
            r.verdict === "match"
              ? "badge-success"
              : r.verdict === "suspect" || r.verdict === "error"
                ? "badge-danger"
                : "badge-warning";
          const metricTxt =
            r.state === "completed"
              ? `${r.probability != null ? `${(r.probability * 100).toFixed(0)}%` : "-"} · ${r.score != null ? r.score.toFixed(2) : "-"}`
              : "失败";

          listEl.append(
            el(
              "button",
              {
                type: "button",
                class: `fp-run-btn${isSelected ? " selected" : ""}${isInactive ? " inactive" : ""}`,
                onclick: () => {
                  view.selectedRunId = r.runId;
                  refreshCardBody();
                },
              },
              el(
                "div",
                { class: "fp-run-top" },
                el(
                  "div",
                  { class: "run-left" },
                  el("span", { class: `badge ${vClass}`, text: r.prediction || (r.verdict === "error" ? "失败" : r.verdict) }),
                  isLive ? el("span", { class: "badge badge-accent", text: "线上最新" }) : null,
                  el("span", { class: "run-account", text: r.account || "默认路由" }),
                  isInactive ? el("span", { class: "badge badge-neutral", text: "已停用" }) : null,
                ),
                el("span", { class: "fp-run-time", text: formatDateTime(r.checkedAt) }),
              ),
              el(
                "div",
                { class: "fp-run-bottom" },
                el("span", { text: `${formatApiShort(r.api)} · ${r.sampleCount || 0} 样本` }),
                el("span", { class: "mono-muted", text: metricTxt }),
              ),
            ),
          );
        }
      }
      historyPane.append(listEl);
    };

    refreshCardBody();

    const card = el(
      "article",
      { class: "section-card fp-card" },
      head,
      accountStrip.childNodes.length ? accountStrip : null,
      el("div", { class: "fp-layout" }, detailPane, historyPane),
    );
    root.append(card);
  }
}

/* ============================================================================
 * Section 2: Pelican Benchmark (Independent, Versioned Animation Archive + Runs)
 * ========================================================================== */

function renderPelicanSection(data) {
  const root = $("pelican-content");
  root.replaceChildren();

  if (!data.hubAvailable) {
    $("count-pelican").textContent = "0";
    $("pelican-meta").textContent = "未接入 Hub";
    root.append(
      el(
        "div",
        { class: "empty-card" },
        el("p", {
          class: "muted",
          text: "当前远程服务器未启用 /_hub 只读状态服务；在 VPS 部署 server/hub-server.py 后即可查看鹈鹕骑车动画与历史版本存档。",
        }),
      ),
    );
    return;
  }

  const pels = data.quality?.pelicans || [];
  const displayNames = new Map((data.models || []).map((m) => [m.id, m.displayName]));
  const totalVersionsAll = pels.reduce((sum, p) => sum + ((p.versions || []).length || (p.hasArtwork ? 1 : 0)), 0);
  const totalRunsAll = pels.reduce((sum, p) => sum + (p.totalHistory || (p.history || p.recentHistory || []).length), 0);

  $("count-pelican").textContent = String(pels.length);
  $("pelican-meta").textContent = pels.length
    ? `覆盖 ${pels.length} 个模型 · 已存档 ${totalVersionsAll} 版动画 · 共 ${totalRunsAll} 次运行`
    : "暂无作品";

  if (!pels.length) {
    root.append(
      el(
        "div",
        { class: "empty-card" },
        el("p", { class: "muted", text: "当前网关 Key 有权访问的模型暂未在服务端运行过鹈鹕骑车动画测试。" }),
      ),
    );
    return;
  }

  for (const pel of pels) {
    const modelId = pel.model?.id || "";
    const modelName = pel.model?.name || displayNames.get(modelId) || modelId;
    const versions = Array.isArray(pel.versions) && pel.versions.length
      ? pel.versions
      : pel.hasArtwork
        ? [{
            id: pel.latestVersionId || "latest",
            kind: pel.artworkKind || "html",
            title: pel.artworkTitle || null,
            savedAt: pel.artworkSavedAt || pel.checkedAt,
            checkedAt: pel.checkedAt,
            durationMs: pel.recentHistory?.[0]?.durationMs || null,
            source: pel.recentHistory?.[0]?.source || null,
            size: pel.artworkSize || 0,
            isLatest: true,
          }]
        : [];
    const history = Array.isArray(pel.history) && pel.history.length ? pel.history : pel.recentHistory || [];
    const sched = pel.schedule || {};
    const schedText = sched.enabled
      ? `定时巡检：${formatInterval(sched.intervalMs)}` + (sched.nextRunAt ? ` · 下次 ${formatDateTime(sched.nextRunAt)}` : "")
      : "定时巡检：已关闭";

    let view = state.pelViewByModel.get(modelId);
    if (!view) {
      view = {
        sideTab: "versions",
        selectedVersionId: versions[0]?.id || "latest",
      };
      state.pelViewByModel.set(modelId, view);
    }
    if (versions.length && !versions.some((v) => v.id === view.selectedVersionId)) {
      view.selectedVersionId = versions[0].id;
    }

    const head = el(
      "div",
      { class: "section-card-head head-pelican" },
      el(
        "div",
        { class: "quality-title-group" },
        el("span", { class: "quality-title", text: modelName }),
        el("button", {
          type: "button",
          class: "mono-chip",
          text: modelId,
          title: "点击复制模型 ID",
          onclick: () => copyText(modelId),
        }),
        el("span", { class: "badge badge-neutral", text: schedText }),
      ),
      el(
        "div",
        { class: "quality-title-group" },
        el("span", {
          class: "badge badge-accent",
          text: `已存档 ${versions.length} 版动画 · 共 ${pel.totalHistory || history.length} 次运行`,
        }),
        pel.status === "completed"
          ? el("span", { class: "badge badge-success", text: "✓ 最新通过" })
          : el("span", { class: "badge badge-danger", text: `✗ ${pel.status || "异常"}` }),
      ),
    );

    // Left pane: Animation stage + version stepper
    const stageHead = el("div", { class: "pelican-stage-head" });
    const stage = el("div", { class: "pelican-stage" });
    const stageFoot = el("div", { class: "pelican-toolbar" });
    const viewerPane = el("div", { class: "pelican-viewer-pane" }, stageHead, stage, stageFoot);

    // Right pane: Version archive list & full run timeline
    const sidePane = el("div", { class: "pelican-side-pane" });

    let loadSeq = 0;
    let currentArtwork = null;

    const loadSelectedVersion = (verObj, verIndex) => {
      const mySeq = ++loadSeq;
      currentArtwork = null;

      stageHead.replaceChildren();
      stageFoot.replaceChildren();

      const versionNumber = versions.length - verIndex;
      const verBadge = verObj.isLatest
        ? el("span", { class: "badge badge-success", text: `最新 · v${versionNumber}` })
        : el("span", { class: "badge badge-warning", text: `历史版 · v${versionNumber}` });
      const titleSpan = el("strong", {
        class: "pel-art-title",
        text: verObj.title ? `《${verObj.title}》` : `${(verObj.kind || "HTML").toUpperCase()} 动画作品`,
      });
      const metaParts = [
        formatDateTime(verObj.savedAt || verObj.checkedAt),
        formatRelative(verObj.savedAt || verObj.checkedAt),
        verObj.durationMs ? `耗时 ${formatDuration(verObj.durationMs)}` : null,
        verObj.size ? `${(verObj.size / 1024).toFixed(1)} KB` : null,
        formatSource(verObj.source) || null,
      ].filter(Boolean);

      const prevBtn = el("button", {
        type: "button",
        class: "btn btn-secondary btn-sm",
        text: "◀ 更早一版",
        disabled: verIndex >= versions.length - 1,
        title: versions.length <= 1 ? "当前仅存档 1 个动画版本，下次生成新作品后可对比" : "切换到更早的存档版本",
        onclick: () => {
          if (verIndex < versions.length - 1) {
            view.selectedVersionId = versions[verIndex + 1].id;
            refreshPelicanCard();
          }
        },
      });
      const nextBtn = el("button", {
        type: "button",
        class: "btn btn-secondary btn-sm",
        text: "更新一版 ▶",
        disabled: verIndex <= 0,
        title: verIndex <= 0 ? "已是最新存档版本" : "切换到更新的存档版本",
        onclick: () => {
          if (verIndex > 0) {
            view.selectedVersionId = versions[verIndex - 1].id;
            refreshPelicanCard();
          }
        },
      });
      const replayBtn = el("button", {
        type: "button",
        class: "btn btn-ghost btn-sm",
        text: "重播",
        disabled: true,
        onclick: () => {
          if (currentArtwork) {
            stage.replaceChildren(makePelicanIframe(currentArtwork, `${modelName} 鹈鹕动画`));
          }
        },
      });
      const enlargeBtn = el("button", {
        type: "button",
        class: "btn btn-secondary btn-sm",
        text: "放大全屏",
        disabled: true,
        onclick: () => openPreviewModal(modelId, modelName, versions, verIndex),
      });

      stageHead.append(
        el(
          "div",
          { class: "pel-stage-title-wrap" },
          el("div", { class: "pel-stage-title-line" }, verBadge, titleSpan),
          el("div", { class: "muted-sm", text: metaParts.join(" · ") }),
        ),
        el("div", { class: "pel-stage-actions" }, prevBtn, nextBtn, replayBtn, enlargeBtn),
      );

      stageFoot.append(
        el("span", { class: "muted-sm", text: "安全沙箱渲染（禁网络 / 禁外链 · 严格只读，不会触发模型调用）" }),
      );
      if (versions.length > 1) {
        stageFoot.append(el("span", { class: "mono-muted", text: `当前第 ${verIndex + 1} / ${versions.length} 版` }));
      }

      stage.replaceChildren(el("div", { class: "stage-placeholder muted-sm", text: "正在加载鹈鹕动画…" }));

      fetchArtwork(modelId, verObj.id)
        .then((art) => {
          if (mySeq !== loadSeq) return;
          currentArtwork = art;
          stage.replaceChildren(makePelicanIframe(art, `${modelName} 鹈鹕动画`));
          replayBtn.disabled = false;
          enlargeBtn.disabled = false;
        })
        .catch((err) => {
          if (mySeq !== loadSeq) return;
          stage.replaceChildren(el("div", { class: "stage-placeholder error-text", text: `加载作品失败：${err.message}` }));
        });
    };

    const renderSidePane = () => {
      sidePane.replaceChildren();
      const tabBar = el(
        "div",
        { class: "subtab-bar" },
        el("button", {
          type: "button",
          class: `subtab-btn${view.sideTab === "versions" ? " active" : ""}`,
          text: `历史动画版本 (${versions.length})`,
          onclick: () => {
            view.sideTab = "versions";
            renderSidePane();
          },
        }),
        el("button", {
          type: "button",
          class: `subtab-btn${view.sideTab === "history" ? " active" : ""}`,
          text: `全部运行记录 (${pel.totalHistory || history.length})`,
          onclick: () => {
            view.sideTab = "history";
            renderSidePane();
          },
        }),
      );
      sidePane.append(tabBar);

      if (view.sideTab === "versions") {
        const list = el("div", { class: "pel-ver-list" });
        if (!versions.length) {
          list.append(el("p", { class: "muted-sm", style: "padding:14px;text-align:center", text: pel.error || "暂无已存档的动画作品。" }));
        } else {
          versions.forEach((v, idx) => {
            const vNum = versions.length - idx;
            const isSelected = v.id === view.selectedVersionId;
            list.append(
              el(
                "button",
                {
                  type: "button",
                  class: `pel-ver-btn${isSelected ? " selected" : ""}`,
                  onclick: () => {
                    if (view.selectedVersionId !== v.id) {
                      view.selectedVersionId = v.id;
                      refreshPelicanCard();
                    }
                  },
                },
                el(
                  "div",
                  { class: "pel-ver-top" },
                  el(
                    "div",
                    { class: "run-left" },
                    el("span", {
                      class: `badge ${v.isLatest ? "badge-success" : "badge-neutral"}`,
                      text: v.isLatest ? `最新 · v${vNum}` : `v${vNum}`,
                    }),
                    el("span", {
                      class: "pel-ver-title",
                      text: v.title ? `《${v.title}》` : `${(v.kind || "HTML").toUpperCase()} 动画`,
                    }),
                  ),
                  v.source ? el("span", { class: "badge badge-neutral", text: formatSource(v.source) }) : null,
                ),
                el(
                  "div",
                  { class: "pel-ver-bottom" },
                  el("span", { text: `${formatDateTime(v.savedAt || v.checkedAt)}（${formatRelative(v.savedAt || v.checkedAt)}）` }),
                  el("span", {
                    class: "mono-muted",
                    text: [
                      v.durationMs ? formatDuration(v.durationMs) : null,
                      v.size ? `${(v.size / 1024).toFixed(1)} KB` : null,
                    ].filter(Boolean).join(" · "),
                  }),
                ),
              ),
            );
          });
        }

        const missingEarlier = Math.max(0, (pel.totalHistory || history.length) - versions.length);
        if (missingEarlier > 0) {
          const archiveTip = pel.archiveEnabled
            ? `原插件 page-pelican-bench 仅在磁盘保留最新 1 份完整动画代码，因此更早的 ${missingEarlier} 次运行仅留有状态与耗时（可在「全部运行记录」查看）。Hub 现已开启自动归档（上限 ${pel.archiveMax || 30} 版/模型），后续每次新生成的鹈鹕动画都将自动永久保存，随时可切换对比。`
            : `原插件 page-pelican-bench 仅保留最新 1 份完整动画代码；更早的 ${missingEarlier} 次运行可在「全部运行记录」查看耗时与状态。`;
          list.append(el("div", { class: "archive-note", text: archiveTip }));
        }
        sidePane.append(list);
      } else {
        // Full run history timeline (up to 50)
        const okCount = history.filter((h) => h.status === "completed").length;
        const failCount = history.length - okCount;
        const dots = el("div", { class: "dot-strip" });
        for (const h of [...history.slice(0, 20)].reverse()) {
          dots.append(
            el("span", {
              class: `run-dot ${h.status === "completed" ? "ok" : "fail"}`,
              title: `${formatDateTime(h.endedAt || h.startedAt)} · ${h.status} · 耗时 ${formatDuration(h.durationMs)}`,
            }),
          );
        }

        sidePane.append(
          el(
            "div",
            { class: "pel-hist-summary" },
            el("span", { class: "muted-sm", text: `近 ${history.length} 次：${okCount} 通过 / ${failCount} 失败` }),
            dots,
          ),
        );

        const histList = el("div", { class: "pel-hist-list" });
        if (!history.length) {
          histList.append(el("p", { class: "muted-sm", style: "padding:14px;text-align:center", text: "暂无运行历史记录。" }));
        } else {
          for (const h of history) {
            const ok = h.status === "completed";
            const isPlaying = Boolean(h.versionId && h.versionId === view.selectedVersionId);
            const actionEl = h.versionId
              ? el("button", {
                  type: "button",
                  class: `btn ${isPlaying ? "btn-primary" : "btn-secondary"} btn-xs`,
                  text: isPlaying ? "播放中" : "▶ 播放此版",
                  onclick: () => {
                    view.selectedVersionId = h.versionId;
                    refreshPelicanCard();
                  },
                })
              : el("span", { class: "muted-xs", text: ok ? "无代码存档" : (h.status || "失败") });

            histList.append(
              el(
                "div",
                { class: `pel-hist-row${isPlaying ? " playing" : ""}` },
                el(
                  "div",
                  { class: "pel-hist-left" },
                  el("span", { class: `status-dot ${ok ? "dot-online" : "dot-err"}` }),
                  el(
                    "div",
                    { class: "pel-hist-info" },
                    el(
                      "div",
                      { class: "pel-hist-line1" },
                      el("span", { class: "mono-text", text: formatDateTime(h.endedAt || h.startedAt) }),
                      h.source ? el("span", { class: "badge badge-neutral", text: formatSource(h.source) }) : null,
                      h.artworkTitle ? el("span", { class: "muted-sm", text: `《${h.artworkTitle}》` }) : null,
                    ),
                    el("div", {
                      class: "muted-xs",
                      text: h.error ? `失败：${h.error}` : `耗时 ${formatDuration(h.durationMs)}`,
                    }),
                  ),
                ),
                actionEl,
              ),
            );
          }
        }
        sidePane.append(histList);
      }
    };

    const refreshPelicanCard = () => {
      if (versions.length) {
        const idx = Math.max(0, versions.findIndex((v) => v.id === view.selectedVersionId));
        view.selectedVersionId = versions[idx].id;
        loadSelectedVersion(versions[idx], idx);
      } else {
        stageHead.replaceChildren(
          el("div", { class: "pel-stage-title-wrap" }, el("strong", { text: "暂无可预览动画" })),
        );
        stage.replaceChildren(
          el("div", { class: "stage-placeholder muted-sm", text: pel.error || "暂无可预览的完整动画作品。" }),
        );
        stageFoot.replaceChildren();
      }
      renderSidePane();
    };

    refreshPelicanCard();

    root.append(
      el(
        "article",
        { class: "section-card pelican-card" },
        head,
        el("div", { class: "pelican-layout" }, viewerPane, sidePane),
      ),
    );
  }
}

/* ============================================================================
 * Section 3: Quotas
 * ========================================================================== */

function normalizeCardWindows(card) {
  const wins = Array.isArray(card.windows) ? card.windows : [];
  const hasPools = wins.some((w) => w && w.pool);
  if (!hasPools) return wins;

  const byPool = new Map();
  const out = [];
  for (const w of wins) {
    if (!w) continue;
    if (!w.pool) {
      out.push(w);
      continue;
    }
    const existing = byPool.get(w.pool);
    const used = Number(w.used || 0);
    if (!existing) {
      const merged = { ...w, name: w.pool, _models: [w.name] };
      byPool.set(w.pool, merged);
      out.push(merged);
    } else {
      existing._models.push(w.name);
      if (used > Number(existing.used || 0)) {
        existing.used = used;
        existing.resetsAt = w.resetsAt || existing.resetsAt;
      }
      if (!w.notReadSince) existing.notReadSince = null;
    }
  }
  return out;
}

function makeQuotaCard(card) {
  const hasErr = Boolean(card.error);
  const wins = normalizeCardWindows(card);

  const headRight = el("div", { style: "display:flex;gap:5px;flex-wrap:wrap;justify-content:flex-end" });
  if (card.plan) headRight.append(el("span", { class: "badge badge-accent", text: card.plan }));
  if (card.accountStatus === "paused") headRight.append(el("span", { class: "badge badge-warning", text: "已暂停" }));
  else if (hasErr) headRight.append(el("span", { class: "badge badge-danger", text: "异常" }));

  const head = el(
    "div",
    { class: "quota-head" },
    el(
      "div",
      {},
      el("div", { class: "quota-title", text: card.name || card.provider || "Provider" }),
      card.user ? el("div", { class: "quota-user", text: card.user }) : null,
    ),
    headRight,
  );

  const body = el("div", { class: "quota-windows" });
  if (hasErr) {
    body.append(el("div", { class: "error-text", text: card.error }));
  }

  for (const w of wins) {
    const used = Math.max(0, Math.min(100, Number(w.used || 0)));
    const left = Math.max(0, 100 - used);
    const barTone = left < 15 ? "bar-low" : left < 40 ? "bar-warn" : "bar-ok";
    const pctColor = left < 15 ? "var(--danger)" : left < 40 ? "var(--warning)" : "var(--success)";
    const label = w.name || "窗口";
    const subLeft = w.display
      ? w.display
      : w.notReadSince
        ? `暂未消耗（${formatDateTime(w.notReadSince)} 起）`
        : w._models?.length > 1
          ? `含 ${w._models.slice(0, 3).join(" / ")}${w._models.length > 3 ? " 等" : ""}`
          : `已用 ${used.toFixed(used % 1 === 0 ? 0 : 1)}%`;
    const subRight = w.resetsAt ? `${formatRelative(w.resetsAt)}重置` : "";

    body.append(
      el(
        "div",
        { class: `win-row${w.aside ? " aside" : ""}` },
        el(
          "div",
          { class: "win-top" },
          el("span", { class: "win-name", text: label }),
          el("span", { class: "win-pct", style: `color:${pctColor}`, text: `剩 ${left.toFixed(left % 1 === 0 ? 0 : 1)}%` }),
        ),
        el("div", { class: "bar-track" }, el("div", { class: `bar-fill ${barTone}`, style: `width:${left.toFixed(1)}%` })),
        el("div", { class: "win-foot" }, el("span", { text: subLeft }), el("span", { text: subRight })),
      ),
    );
  }

  if (!wins.length && !hasErr) {
    body.append(el("span", { class: "muted-sm", text: "暂无窗口数据" }));
  }

  const foot = el(
    "div",
    { class: "quota-foot" },
    el("span", { text: card.provider || "" }),
    el("span", { text: card.readAt ? `更新于 ${formatRelative(card.readAt)}` : card.until ? `有效期至 ${formatDateTime(card.until)}` : "" }),
  );

  return el("article", { class: `quota-card${hasErr ? " has-error" : ""}` }, head, body, foot);
}

function renderQuotasSection(data) {
  const root = $("quotas-content");
  root.replaceChildren();

  const q = data.quotas || {};
  if (!q.allowed) {
    $("count-quotas").textContent = "0";
    $("quotas-meta").textContent = "未开启 Quotas 权限";
    root.append(
      el(
        "div",
        { class: "empty-card" },
        el("p", { class: "muted", text: "当前网关 Key 未开启远程额度读取权限（Quotas）。请在服务端 Gateway keys 中勾选该 Key 的 Quotas 开关。" }),
      ),
    );
    return;
  }

  const cards = Array.isArray(q.cards) ? q.cards : [];
  const activeCards = [];
  const inactiveCards = [];
  for (const c of cards) {
    if (c.accountStatus === "paused" || c.accountStatus === "off" || (c.error && !(c.windows || []).length)) {
      inactiveCards.push(c);
    } else {
      activeCards.push(c);
    }
  }

  $("count-quotas").textContent = String(activeCards.length);
  $("quotas-meta").textContent = `${activeCards.length} 张活跃卡片` + (inactiveCards.length ? ` · ${inactiveCards.length} 张停用/异常` : "");

  if (!cards.length) {
    root.append(el("div", { class: "empty-card" }, el("p", { class: "muted", text: "当前网关 Key 对应的供应商暂无额度卡片（如纯按量/私有接口无订阅窗口）。" })));
    return;
  }

  if (activeCards.length) {
    const grid = el("div", { class: "quota-grid" });
    for (const c of activeCards) grid.append(makeQuotaCard(c));
    root.append(grid);
  }

  if (inactiveCards.length) {
    const grid = el("div", { class: "quota-grid" });
    for (const c of inactiveCards) grid.append(makeQuotaCard(c));
    const disc = el(
      "details",
      { class: "inactive-disclosure" },
      el("summary", { text: `已停用 / 异常账号卡片（${inactiveCards.length}）` }),
      grid,
    );
    root.append(disc);
  }
}

/* ============================================================================
 * Section 4: Models & Client Restrictions
 * ========================================================================== */

function renderModelsSection(data) {
  const allModels = data.models || [];
  $("count-models").textContent = String(allModels.length);

  const provMeta = new Map();
  for (const m of allModels) {
    const cur = provMeta.get(m.provider) || { id: m.provider, name: m.providerName || m.provider, count: 0, isGroup: m.isGroup };
    cur.count += 1;
    provMeta.set(m.provider, cur);
  }
  const provList = [...provMeta.values()].sort((a, b) => (b.isGroup ? 1 : 0) - (a.isGroup ? 1 : 0) || a.id.localeCompare(b.id));

  const chipRow = $("provider-chips");
  chipRow.replaceChildren();
  const addChip = (id, label) => {
    chipRow.append(
      el("button", {
        type: "button",
        class: `chip${state.providerFilter === id ? " active" : ""}`,
        text: label,
        onclick: () => {
          state.providerFilter = id;
          renderModelsSection(data);
        },
      }),
    );
  };
  addChip("all", `全部 (${allModels.length})`);
  for (const p of provList) {
    addChip(p.id, `${p.isGroup ? "路由组" : p.name} (${p.count})`);
  }

  const q = state.searchQuery.trim().toLowerCase();
  const filtered = allModels.filter((m) => {
    if (state.providerFilter !== "all" && m.provider !== state.providerFilter) return false;
    if (state.onlyRestricted && !m.restriction) return false;
    if (!q) return true;
    const hay = [
      m.id,
      m.displayName,
      m.provider,
      m.providerName,
      ...(m.restriction?.allowedAgents || []),
      ...(m.restriction?.rawOnlyAgents || []),
    ]
      .join(" ")
      .toLowerCase();
    return hay.includes(q);
  });

  const root = $("models-content");
  root.replaceChildren();
  if (!filtered.length) {
    root.append(el("div", { class: "empty-card" }, el("p", { class: "muted", text: "没有符合筛选条件的模型。" })));
    return;
  }

  const grouped = new Map();
  for (const m of filtered) {
    const list = grouped.get(m.provider) || [];
    list.push(m);
    grouped.set(m.provider, list);
  }

  const orderedGroups = [...grouped.entries()].sort((a, b) => {
    const ga = a[0] === "group" ? 0 : 1;
    const gb = b[0] === "group" ? 0 : 1;
    if (ga !== gb) return ga - gb;
    return a[0].localeCompare(b[0]);
  });

  for (const [pid, list] of orderedGroups) {
    const sample = list[0];
    const headLeft = el(
      "div",
      { class: "provider-group-title" },
      el("span", { text: sample.isGroup ? "路由组（Routing Groups）" : sample.providerName || pid }),
      el("span", { class: "badge badge-neutral", text: `${list.length} 个模型` }),
    );
    const headRight = el("div", { style: "display:flex;gap:6px;flex-wrap:wrap" });
    if (sample.accounts && sample.accounts.total > 0) {
      headRight.append(
        el("span", {
          class: `badge ${sample.accounts.active > 0 ? "badge-success" : "badge-danger"}`,
          text: `${sample.accounts.active} / ${sample.accounts.total} 账号在线`,
        }),
      );
    }

    const listEl = el("div", { class: "model-list" });
    for (const m of list) {
      const restLabel = formatRestrictionLabel(m.restriction);
      const caps = el("div", { class: "model-caps" });
      if (restLabel) {
        caps.append(el("span", { class: "badge badge-warning", text: restLabel.text, title: restLabel.title }));
      }
      if (m.contextLength) caps.append(el("span", { class: "cap-pill", text: `上下文 ${formatContext(m.contextLength)}` }));
      if (m.maxOutputTokens) caps.append(el("span", { class: "cap-pill", text: `输出 ${formatContext(m.maxOutputTokens)}` }));
      if (m.reasoning) caps.append(el("span", { class: "cap-pill", text: "推理" }));
      const inputs = m.modalities?.input || [];
      if (inputs.includes("image")) caps.append(el("span", { class: "cap-pill", text: "图片" }));
      if (inputs.includes("video")) caps.append(el("span", { class: "cap-pill", text: "视频" }));
      if (inputs.includes("pdf")) caps.append(el("span", { class: "cap-pill", text: "PDF" }));

      listEl.append(
        el(
          "div",
          { class: "model-row" },
          el(
            "div",
            { class: "model-main" },
            el("span", { class: "model-name", text: m.displayName }),
            el("button", {
              type: "button",
              class: "mono-chip",
              text: m.id,
              title: "点击复制模型 ID",
              onclick: () => copyText(m.id),
            }),
          ),
          caps,
        ),
      );
    }

    root.append(
      el(
        "section",
        { class: "provider-group" },
        el("div", { class: "provider-group-head" }, headLeft, headRight),
        listEl,
      ),
    );
  }
}

/* ============================================================================
 * App Lifecycle & Events
 * ========================================================================== */

function renderRemotesDropdown(remotes, current) {
  const sel = $("remote-select");
  if (state.mode !== "plugin" || !Array.isArray(remotes) || remotes.length <= 1) {
    sel.hidden = true;
    return;
  }
  sel.replaceChildren();
  for (const r of remotes) {
    sel.append(el("option", { value: r.id, text: `${r.name} (${r.baseUrl})`, selected: current && r.id === current.id }));
  }
  sel.hidden = false;
}

function renderOverview(data) {
  state.overview = data;
  $("auth-gate").hidden = true;
  $("app-shell").hidden = false;

  if (data.needsSetup) {
    $("setup-panel").hidden = false;
    $("dashboard-body").hidden = true;
    $("setup-message").textContent = data.message || "未找到 Remote Magpie 配置。";
    $("brand-sub").textContent = "等待配置 Remote Magpie";
    return;
  }

  $("setup-panel").hidden = true;
  $("dashboard-body").hidden = false;

  renderRemotesDropdown(data.remotes, data.remote);

  const serverLabel = state.mode === "plugin"
    ? `${data.remote?.name || "Remote Magpie"} · ${data.remote?.baseUrl || ""}`
    : `${location.origin}${data.magpieVersion ? ` · Magpie ${data.magpieVersion}` : ""}`;
  $("brand-title").textContent = data.title || HUB_TITLE;
  $("brand-sub").textContent = serverLabel;

  const badge = $("hub-badge");
  badge.hidden = false;
  badge.className = `badge ${data.hubAvailable ? "badge-success" : "badge-neutral"}`;
  badge.textContent = data.hubAvailable ? "Hub 已连接" : "原生接口模式";

  const keyPill = $("key-pill");
  if (data.key?.name) {
    keyPill.textContent = `Key · ${data.key.name}`;
    keyPill.hidden = false;
  } else {
    keyPill.hidden = true;
  }

  $("logout-btn").hidden = state.mode !== "web";
  $("footer-updated").textContent = data.generatedAt ? `最后刷新：${formatDateTime(data.generatedAt)}` : "";

  renderKPIs(data);
  renderFingerprintSection(data);
  renderPelicanSection(data);
  renderQuotasSection(data);
  renderModelsSection(data);
  updateTabVisibility();
}

async function loadOverview() {
  setLoading(true);
  setBanner("");
  state.artworkCache.clear();
  try {
    const query = state.mode === "plugin" && state.selectedRemoteId
      ? `?remote=${encodeURIComponent(state.selectedRemoteId)}`
      : "";
    const res = await apiGet(`./api/overview${query}`);

    if (res.status === 401) {
      if (state.mode === "web") {
        showAuthGate(res.json?.error || "网关 Key 无效或已禁用，请重新输入。");
      } else {
        $("app-shell").hidden = false;
        $("dashboard-body").hidden = true;
        renderRemotesDropdown(res.json?.remotes, res.json?.remote);
        setBanner(res.json?.error || "远程 Magpie 拒绝了本地配置的网关 Key。", "error");
      }
      return;
    }

    if (!res.ok || !res.json) {
      if (state.mode === "web" && !state.overview) {
        showAuthGate(res.json?.error || `连接失败（HTTP ${res.status}）`);
      } else {
        $("app-shell").hidden = false;
        setBanner(res.json?.error || `刷新失败（HTTP ${res.status}）`, "error");
      }
      return;
    }

    if (res.json.remote?.id) state.selectedRemoteId = res.json.remote.id;
    renderOverview(res.json);
  } catch (err) {
    const msg = `请求异常：${err?.message || err}`;
    if (state.mode === "web" && !state.overview) showAuthGate(msg);
    else {
      $("app-shell").hidden = false;
      setBanner(msg, "error");
    }
  } finally {
    setLoading(false);
  }
}

function showAuthGate(errorMessage = "") {
  $("app-shell").hidden = true;
  $("auth-gate").hidden = false;
  $("auth-title").textContent = HUB_TITLE;
  const errEl = $("auth-error");
  if (errorMessage) {
    errEl.textContent = errorMessage;
    errEl.hidden = false;
  } else {
    errEl.hidden = true;
    errEl.textContent = "";
  }
  $("auth-key-input").focus();
}

function bindEvents() {
  $("theme-btn").addEventListener("click", () => {
    const cur = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
    applyTheme(cur === "dark" ? "light" : "dark", true);
  });

  $("refresh-btn").addEventListener("click", () => loadOverview());

  $("remote-select").addEventListener("change", (e) => {
    state.selectedRemoteId = e.target.value;
    state.providerFilter = "all";
    state.fpViewByModel.clear();
    state.pelViewByModel.clear();
    loadOverview();
  });

  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  document.querySelectorAll(".kpi-clickable[data-jump-tab]").forEach((card) => {
    const jump = () => {
      switchTab(card.dataset.jumpTab);
      const sec = document.querySelector(`.panel-section[data-section="${card.dataset.jumpTab}"]`);
      if (sec) sec.scrollIntoView({ behavior: "smooth", block: "start" });
    };
    card.addEventListener("click", jump);
    card.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        jump();
      }
    });
  });

  $("model-search").addEventListener("input", (e) => {
    state.searchQuery = e.target.value;
    if (state.overview) renderModelsSection(state.overview);
  });

  $("only-restricted-toggle").addEventListener("change", (e) => {
    state.onlyRestricted = e.target.checked;
    if (state.overview) renderModelsSection(state.overview);
  });

  $("modal-close").addEventListener("click", closePreviewModal);
  $("preview-modal").addEventListener("click", (e) => {
    if (e.target === $("preview-modal")) closePreviewModal();
  });
  $("modal-replay").addEventListener("click", () => {
    const ctx = state.modalCtx;
    if (!ctx?.currentArtwork) return;
    $("modal-mount").replaceChildren(makePelicanIframe(ctx.currentArtwork, $("modal-title").textContent));
  });
  $("modal-prev").addEventListener("click", () => {
    const ctx = state.modalCtx;
    if (!ctx || ctx.index >= ctx.versions.length - 1) return;
    ctx.index += 1;
    renderModalCurrentVersion();
  });
  $("modal-next").addEventListener("click", () => {
    const ctx = state.modalCtx;
    if (!ctx || ctx.index <= 0) return;
    ctx.index -= 1;
    renderModalCurrentVersion();
  });

  $("auth-toggle-vis").addEventListener("click", () => {
    const input = $("auth-key-input");
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    $("auth-toggle-vis").textContent = show ? "隐藏" : "显示";
  });

  $("auth-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const key = $("auth-key-input").value.trim();
    if (!key) return;
    const remember = $("auth-remember").checked;
    state.webKey = key;
    $("auth-submit").disabled = true;
    $("auth-submit").textContent = "验证中…";
    $("auth-error").hidden = true;
    try {
      const res = await apiGet("./api/overview");
      if (res.status === 401) {
        state.webKey = "";
        showAuthGate(res.json?.error || "网关 Key 无效或已禁用。");
        return;
      }
      if (!res.ok || !res.json) {
        showAuthGate(res.json?.error || `服务端返回异常（HTTP ${res.status}）`);
        return;
      }
      try {
        if (remember) {
          localStorage.setItem(STORAGE_KEY, key);
          sessionStorage.removeItem(STORAGE_KEY);
        } else {
          sessionStorage.setItem(STORAGE_KEY, key);
          localStorage.removeItem(STORAGE_KEY);
        }
      } catch { /* ignore storage restrictions */ }
      renderOverview(res.json);
    } catch (err) {
      showAuthGate(`连接失败：${err?.message || err}`);
    } finally {
      $("auth-submit").disabled = false;
      $("auth-submit").textContent = "连接并查看";
    }
  });

  $("logout-btn").addEventListener("click", () => {
    state.webKey = "";
    state.overview = null;
    state.artworkCache.clear();
    state.fpViewByModel.clear();
    state.pelViewByModel.clear();
    try {
      localStorage.removeItem(STORAGE_KEY);
      sessionStorage.removeItem(STORAGE_KEY);
    } catch { /* ignore */ }
    $("auth-key-input").value = "";
    showAuthGate("");
  });
}

async function boot() {
  initTheme();
  bindEvents();

  if (state.mode === "plugin") {
    $("app-shell").hidden = false;
    await loadOverview();
    return;
  }

  let savedKey = "";
  try {
    savedKey = localStorage.getItem(STORAGE_KEY) || sessionStorage.getItem(STORAGE_KEY) || "";
  } catch { /* ignore */ }

  if (savedKey) {
    state.webKey = savedKey;
    $("app-shell").hidden = false;
    await loadOverview();
  } else {
    showAuthGate("");
  }
}

boot();
