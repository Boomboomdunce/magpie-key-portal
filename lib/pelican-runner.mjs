import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { normalizeHttpUrl } from "./config.mjs";
import { localFetch } from "./local-fetch.mjs";

export const PELICAN_RUNNER_UA = "magpie-team-pelican/0.6.0";
export const MAX_PELICAN_OUTPUT_CHARS = 1_000_000;
export const MAX_PELICAN_HISTORY = 200;

export const DEFAULT_PELICAN_PROMPT = `请制作一只鹈鹕骑自行车的 SVG 动画。

要求：
1. 鹈鹕应当有明显的长嘴、喉囊和鸟的体态，坐在自行车上，双脚持续踩踏。
2. 自行车的两个车轮、曲柄和脚踏要持续转动，运动关系尽可能自然、协调。
3. 画面完整、美观，有地面和简洁背景，动画可循环播放。
4. 只输出一个可直接在浏览器运行的完整 HTML 文档或完整 SVG，不要解释，不要 Markdown 代码围栏。
5. 所有样式和脚本必须内联，使用 SVG/CSS/原生 JavaScript；不要请求网络，不要引用外部图片、字体、库或资源。`;

export const PELICAN_RESPONSES_INSTRUCTIONS =
  "Create a self-contained HTML or SVG animation. " +
  "Follow the user's requirements and return the complete document as your final answer. " +
  "This is a single-turn generation task. No terminal, filesystem, network or tools are available.";

const AGENT_UA_MAP = {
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

function assertLoopbackGateway(raw) {
  const clean = normalizeHttpUrl(raw);
  if (!clean) throw new Error("无效的本机 Magpie 网关地址");
  const u = new URL(clean);
  const h = u.hostname.toLowerCase();
  if (h !== "127.0.0.1" && h !== "localhost" && h !== "::1" && h !== "[::1]") {
    throw new Error("出于安全限制，内置鹈鹕巡检仅允许连接本机 loopback Magpie 网关");
  }
  return clean;
}

function encodeAccountHeader(value) {
  const s = String(value || "").trim();
  if (!s) return "";
  return /^[\x21-\x7e]+$/.test(s) ? s : encodeURIComponent(s);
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
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, filePath);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

export function extractPelicanArtwork(value) {
  const text = String(value ?? "").replace(/^\uFEFF/, "").trim();
  if (!text) return { kind: null, code: "", error: "模型没有返回可展示的内容。" };
  const fences = [...text.matchAll(/```(?:html|svg|xml)?[^\S\r\n]*\r?\n([\s\S]*?)```/gi)];
  const candidates = [...fences.map((m) => m[1].trim()), text];
  for (const candidate of candidates) {
    const htmlStart = candidate.search(/<!doctype\s+html\b|<html(?:\s|>)/i);
    const htmlEnd = candidate.toLowerCase().lastIndexOf("</html>");
    if (htmlStart !== -1 && htmlEnd > htmlStart) {
      return { kind: "html", code: candidate.slice(htmlStart, htmlEnd + 7), error: null };
    }
    if (htmlStart !== -1) continue;
    const svgStart = candidate.search(/<svg(?:\s|>)/i);
    const svgEnd = candidate.toLowerCase().lastIndexOf("</svg>");
    if (svgStart !== -1 && svgEnd > svgStart) {
      const fragment =
        fences.some((m) => m[1].trim() === candidate) &&
        /<(?:style|script|div|body)(?:\s|>)/i.test(candidate);
      return {
        kind: fragment ? "html" : "svg",
        code: fragment ? candidate : candidate.slice(svgStart, svgEnd + 6),
        error: null,
      };
    }
  }
  return {
    kind: null,
    code: "",
    error: /<(?:svg|html)(?:\s|>)/i.test(text)
      ? "输出包含未闭合的 HTML/SVG，可能达到输出上限。"
      : "模型已返回内容，但未找到完整的 HTML 或 SVG 文档。",
  };
}

function contentText(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .filter((part) => part && (part.type === "text" || part.type === "output_text") && typeof part.text === "string")
      .map((part) => part.text)
      .join("");
  }
  return "";
}

function usageOf(value) {
  if (!value || typeof value !== "object") return null;
  const out = {};
  for (const k of ["prompt_tokens", "completion_tokens", "total_tokens"]) {
    if (Number.isFinite(value[k]) && value[k] >= 0) out[k] = value[k];
  }
  for (const [src, dst] of [["input_tokens", "prompt_tokens"], ["output_tokens", "completion_tokens"]]) {
    if (Number.isFinite(value[src]) && value[src] >= 0) out[dst] = value[src];
  }
  if (out.total_tokens === undefined && out.prompt_tokens !== undefined && out.completion_tokens !== undefined) {
    out.total_tokens = out.prompt_tokens + out.completion_tokens;
  }
  return Object.keys(out).length ? out : null;
}

function classifyGatewayFailure(value, status = 0, streaming = false) {
  const detail =
    typeof value === "string"
      ? value
      : [value?.code, value?.type, value?.message].filter((v) => typeof v === "string" && v).join(" ");
  const msg = detail.slice(0, 2000).toLowerCase();
  let hint = "请在 Magpie 用量页面查看详情。";
  if (status === 429 || /rate.?limit|too many requests|并发已满|限流/.test(msg)) {
    hint = "供应商限流或并发已满，可降低巡检并发后重试。";
  } else if (status === 401 || status === 403 || /unauthorized|forbidden|authentication|未登录|登录态失效|only\s+.*may use/.test(msg)) {
    hint = "网关鉴权、客户端限制或上游登录态未通过，请检查账号状态与权限。";
  } else if (/insufficient|quota|credit|balance|余额不足|额度不足/.test(msg)) {
    hint = "供应商余额或额度不足，请检查该账号可用额度。";
  } else if (/timed? ?out|timeout|超时/.test(msg)) {
    hint = "上游响应超时，可调大超时时间后重试。";
  } else if (/no account|not found|404/.test(msg) || status === 404) {
    hint = "目标模型或指定账号在网关中不可用。";
  } else if (/unavailable|overload|busy|temporarily|暂时不可用/.test(msg)) {
    hint = "上游服务暂时不可用，可稍后重试。";
  }
  return new Error(`${streaming ? "生成流中网关报错" : "网关调用失败"}${status ? ` (HTTP ${status})` : ""}：${hint}`);
}

async function parseChatCompletionResponse(response, signal) {
  if (!response.ok) {
    let errBody = "";
    try { errBody = (await response.text()).slice(0, 2000); } catch { /* ignore */ }
    let parsed = errBody;
    try { parsed = JSON.parse(errBody)?.error || errBody; } catch { /* ignore */ }
    throw classifyGatewayFailure(parsed, response.status, false);
  }

  const ct = String(response.headers.get("content-type") || "").toLowerCase();
  if (!ct.includes("text/event-stream")) {
    const text = await response.text();
    if (text.length > MAX_PELICAN_OUTPUT_CHARS + 65_536) throw new Error("网关响应超过安全上限。");
    let data;
    try { data = JSON.parse(text); } catch { throw new Error("Magpie 返回了无效的 JSON 响应。"); }
    if (data?.error) throw classifyGatewayFailure(data.error, 0, false);
    const choice = data?.choices?.[0];
    if (!choice) throw new Error("响应中缺少模型结果。");
    const output = contentText(choice.message?.content);
    if (output.length > MAX_PELICAN_OUTPUT_CHARS) throw new Error("模型输出超过安全上限。");
    return { output, finishReason: choice.finish_reason ?? null, usage: usageOf(data.usage) };
  }

  const reader = response.body?.getReader();
  if (!reader) throw new Error("Magpie 返回空响应流。");
  const decoder = new TextDecoder();
  let buffer = "";
  let lines = [];
  let output = "";
  let receivedDone = false;
  let finishReason = null;
  let usage = null;

  const flushEvent = () => {
    if (!lines.length) return;
    const raw = lines.join("\n");
    lines = [];
    if (raw.trim() === "[DONE]") {
      receivedDone = true;
      return;
    }
    let chunk;
    try { chunk = JSON.parse(raw); } catch { throw new Error("响应流包含无效的 JSON 片段。"); }
    if (chunk?.error) {
      throw classifyGatewayFailure(chunk.error, Number.isInteger(chunk.error?.status) ? chunk.error.status : 0, true);
    }
    const choice = chunk?.choices?.find((c) => c.index === 0) ?? chunk?.choices?.[0];
    const piece = contentText(choice?.delta?.content ?? choice?.message?.content);
    if (piece) {
      output += piece;
      if (output.length > MAX_PELICAN_OUTPUT_CHARS) throw new Error("模型输出超过安全上限。");
    }
    if (choice?.finish_reason) finishReason = choice.finish_reason;
    if (chunk?.usage) usage = usageOf(chunk.usage);
  };

  const handleLine = (line) => {
    const clean = line.replace(/\r$/, "");
    if (!clean) flushEvent();
    else if (clean.startsWith("data:")) lines.push(clean.slice(5).replace(/^ /, ""));
  };

  try {
    while (!receivedDone) {
      signal?.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        handleLine(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 1);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) handleLine(buffer);
    flushEvent();
    if (!receivedDone && !finishReason && !output.trim()) {
      throw new Error("响应流提前中断，未收到结束标记。");
    }
    return { output, finishReason, usage };
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function parseResponsesApiResponse(response, signal) {
  if (!response.ok) {
    let errBody = "";
    try { errBody = (await response.text()).slice(0, 2000); } catch { /* ignore */ }
    let parsed = errBody;
    try { parsed = JSON.parse(errBody)?.error || errBody; } catch { /* ignore */ }
    throw classifyGatewayFailure(parsed, response.status, false);
  }

  const extractFinalText = (respObj) => {
    if (!Array.isArray(respObj?.output)) return null;
    const parts = [];
    for (const item of respObj.output) {
      if (item?.type !== "message" || item.role !== "assistant" || !Array.isArray(item.content)) continue;
      for (const p of item.content) {
        if (p?.type === "refusal") throw new Error("模型拒绝了本次生成。");
        if (p?.type === "output_text" && typeof p.text === "string") parts.push(p.text);
      }
    }
    return parts.join("");
  };

  const ct = String(response.headers.get("content-type") || "").toLowerCase();
  if (!ct.includes("text/event-stream")) {
    const text = await response.text();
    if (text.length > MAX_PELICAN_OUTPUT_CHARS + 65_536) throw new Error("网关响应超过安全上限。");
    let data;
    try { data = JSON.parse(text); } catch { throw new Error("Magpie 返回了无效的 Responses JSON。"); }
    if (data?.error) throw classifyGatewayFailure(data.error, 0, false);
    if (data?.status && data.status !== "completed") {
      throw new Error(`模型响应未完整结束（状态：${data.status}）。`);
    }
    const finalText = extractFinalText(data) ?? (typeof data?.output_text === "string" ? data.output_text : "");
    if (finalText.length > MAX_PELICAN_OUTPUT_CHARS) throw new Error("模型输出超过安全上限。");
    return { output: finalText, finishReason: "stop", usage: usageOf(data?.usage) };
  }

  const reader = response.body?.getReader();
  if (!reader) throw new Error("Magpie 返回空响应流。");
  const decoder = new TextDecoder();
  let buffer = "";
  let lines = [];
  let eventName = "";
  let output = "";
  let completed = false;
  let usage = null;
  const partMap = new Map();

  const appendText = (key, text, snapshot = false) => {
    if (typeof text !== "string") return;
    const prev = partMap.get(key) || "";
    const delta = snapshot ? (text.startsWith(prev) ? text.slice(prev.length) : text) : text;
    partMap.set(key, snapshot ? text : prev + text);
    if (delta) {
      output += delta;
      if (output.length > MAX_PELICAN_OUTPUT_CHARS) throw new Error("模型输出超过安全上限。");
    }
  };

  const dispatchEvent = () => {
    const raw = lines.join("\n");
    const name = eventName;
    lines = [];
    eventName = "";
    if (!raw || raw.trim() === "[DONE]") return;
    let chunk;
    try { chunk = JSON.parse(raw); } catch { throw new Error("Responses 响应流包含无效片段。"); }
    const type = chunk?.type || name;
    if (chunk?.error || type === "error" || type === "response.failed") {
      throw classifyGatewayFailure(chunk?.error || chunk?.response?.error || chunk, 0, true);
    }
    if (type === "response.incomplete") throw new Error("模型响应未完整结束（达到输出上限或中断）。");
    if (type === "response.refusal.delta" || type === "response.refusal.done") {
      throw new Error("模型拒绝了本次生成。");
    }
    const key = `${chunk?.output_index ?? 0}:${chunk?.content_index ?? 0}`;
    if (type === "response.output_text.delta") {
      appendText(key, chunk.delta, false);
    } else if (type === "response.output_text.done") {
      appendText(key, chunk.text, true);
    } else if (type === "response.output_item.done" && chunk.item?.type === "message" && chunk.item.role === "assistant") {
      for (const [idx, p] of (chunk.item.content || []).entries()) {
        if (p?.type === "refusal") throw new Error("模型拒绝了本次生成。");
        if (p?.type === "output_text") appendText(`${chunk.output_index ?? 0}:${idx}`, p.text, true);
      }
    } else if (type === "response.completed") {
      const resp = chunk.response || {};
      if (resp.error) throw classifyGatewayFailure(resp.error, 0, true);
      if (resp.status && resp.status !== "completed") {
        throw new Error(`模型响应未完整结束（状态：${resp.status}）。`);
      }
      const fin = extractFinalText(resp);
      if (fin && fin.length > output.length) output = fin;
      usage = usageOf(resp.usage);
      completed = true;
    }
  };

  const handleLine = (line) => {
    const clean = line.replace(/\r$/, "");
    if (!clean) {
      dispatchEvent();
      return;
    }
    if (clean.startsWith("data:")) lines.push(clean.slice(5).replace(/^ /, ""));
    else if (clean.startsWith("event:")) eventName = clean.slice(6).trim();
  };

  try {
    while (!completed) {
      signal?.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while (!completed && (idx = buffer.indexOf("\n")) !== -1) {
        handleLine(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 1);
      }
    }
    if (!completed) {
      buffer += decoder.decode();
      if (buffer.trim()) handleLine(buffer);
      dispatchEvent();
    }
    if (!completed) throw new Error("模型响应流提前中断，未收到 response.completed。");
    return { output, finishReason: "stop", usage };
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function resolvePelicanApiMode(modelId, configuredApi = "auto") {
  if (configuredApi === "responses" || configuredApi === "chat_completions") return configuredApi;
  const pid = String(modelId || "").includes("/") ? String(modelId).split("/", 1)[0].toLowerCase() : "";
  if (pid === "codex" || pid === "openai") return "responses";
  return "chat_completions";
}

export class PelicanRunner {
  constructor({ configDir, dataDir, hubService, getConfig, fetchImpl = localFetch }) {
    this.configDir = configDir;
    this.dataDir = dataDir;
    this.hub = hubService;
    this.getConfig = getConfig;
    this.fetchImpl = fetchImpl;
    this.runsPath = join(dataDir, "pelican-runs.json");
    this._running = false;
    this._currentBatch = null;
  }

  get isRunning() {
    return this._running;
  }

  get currentBatch() {
    return this._currentBatch ? { ...this._currentBatch } : null;
  }

  _gatewayBase() {
    const cfg = this.getConfig();
    return assertLoopbackGateway(cfg.magpieGatewayUrl || "http://127.0.0.1:3425");
  }

  readRuns() {
    const raw = readJsonSafe(this.runsPath);
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.history)) return [];
    return raw.history;
  }

  _appendRuns(newEntries, { scheduledAt = null } = {}) {
    if (!Array.isArray(newEntries) || !newEntries.length) return;
    const prevRaw = readJsonSafe(this.runsPath);
    const prev = Array.isArray(prevRaw?.history) ? prevRaw.history : [];
    const lastScheduledAt = scheduledAt || prevRaw?.lastScheduledAt || null;
    const merged = [...newEntries, ...prev]
      .sort((a, b) => Number(b.endedAt || b.startedAt || 0) - Number(a.endedAt || a.startedAt || 0))
      .slice(0, MAX_PELICAN_HISTORY);
    atomicWriteJson(this.runsPath, { version: 1, lastScheduledAt, history: merged });
  }

  _selectUserAgent(providerId, providersMap) {
    const prov = providersMap?.get(providerId);
    const only = Array.isArray(prov?.onlyAgents)
      ? prov.onlyAgents.map((a) => String(a || "").trim()).filter(Boolean)
      : [];
    if (!only.length) return PELICAN_RUNNER_UA;
    if (only.includes("magpie")) return "magpie";
    for (const a of only) {
      const mapped = AGENT_UA_MAP[a.toLowerCase()];
      if (mapped) return mapped;
    }
    return `${only[0]}/1.0`;
  }

  async _fetchGatewayAccounts() {
    try {
      const base = this._gatewayBase();
      const res = await this.fetchImpl(`${base}/v1/magpie/accounts`, {
        method: "GET",
        headers: { Accept: "application/json", "User-Agent": "magpie" },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) return [];
      const data = await res.json();
      return Array.isArray(data?.data) ? data.data : [];
    } catch {
      return [];
    }
  }

  async listAvailableModels() {
    const { providers } = this.hub.loadProvidersState();
    const res = await this.hub._fetchModels(providers);
    const models = res.status === 200 ? res.models : [];
    return models
      .map((m) => ({
        id: String(m.id || "").trim(),
        name: String(m.display_name || m.magpie_label || m.name || m.id || "").trim(),
        provider: String(m.id || "").includes("/")
          ? String(m.id).split("/", 1)[0]
          : String(m.owned_by || "other"),
      }))
      .filter((m) => m.id)
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  async resolveTargets({ models = [], perAccount = true } = {}) {
    const cleanModels = [...new Set((models || []).map((m) => String(m || "").trim()).filter(Boolean))];
    if (!cleanModels.length) {
      throw new Error("请至少选择一个待巡检的鹈鹕目标模型");
    }

    const [catalogModels, gwAccounts] = await Promise.all([
      this.listAvailableModels(),
      perAccount ? this._fetchGatewayAccounts() : Promise.resolve([]),
    ]);
    const catalogById = new Map(catalogModels.map((m) => [m.id, m]));
    const { active: activeLogins } = this.hub.loadLoginsState();

    // Build provider -> active accounts list with pin + readable label
    const activeByProvider = new Map();
    for (const acc of gwAccounts) {
      if (!acc || typeof acc !== "object") continue;
      if (acc.on === false || acc.paused === true) continue;
      const pid = String(acc.provider || "").trim();
      const user = String(acc.user || acc.label || acc.id || "").trim();
      const pin = String(acc.pin || (pid && acc.id ? `${pid}/${acc.id}` : user)).trim();
      if (!pid || !user) continue;
      // Cross-check against logins.json when available so paused subscription logins are excluded
      const loginActive = activeLogins.get(pid);
      if (acc.kind === "account" && loginActive && loginActive.size > 0 && !loginActive.has(user)) {
        continue;
      }
      if (!activeByProvider.has(pid)) activeByProvider.set(pid, []);
      const list = activeByProvider.get(pid);
      if (!list.some((x) => x.account === user)) {
        list.push({ account: user, accountPin: pin });
      }
    }

    // Fallback to logins.json if /v1/magpie/accounts was empty or unavailable
    for (const [pid, users] of activeLogins.entries()) {
      if (activeByProvider.has(pid) && activeByProvider.get(pid).length > 0) continue;
      activeByProvider.set(
        pid,
        [...users].sort().map((u) => ({ account: u, accountPin: u })),
      );
    }

    const targets = [];
    const seen = new Set();
    const skipped = [];

    for (const mid of cleanModels) {
      const meta = catalogById.get(mid);
      if (catalogById.size > 0 && !meta) {
        skipped.push(mid);
        continue;
      }
      const pid = mid.includes("/") ? mid.split("/", 1)[0] : (meta?.provider || "");
      const modelName = meta?.name || mid;
      if (perAccount && pid && pid !== "group") {
        const provAccs = activeByProvider.get(pid) || [];
        if (provAccs.length > 0) {
          for (const a of provAccs) {
            const key = `${mid}\0${a.account}`;
            if (!seen.has(key) && targets.length < 24) {
              seen.add(key);
              targets.push({
                model: mid,
                modelName,
                provider: pid,
                account: a.account,
                accountPin: a.accountPin,
              });
            }
          }
          continue;
        }
      }
      const key = `${mid}\0`;
      if (!seen.has(key) && targets.length < 24) {
        seen.add(key);
        targets.push({
          model: mid,
          modelName,
          provider: pid,
          account: null,
          accountPin: null,
        });
      }
    }

    if (!targets.length) {
      throw new Error(
        skipped.length
          ? `所选模型均不在当前 Magpie 目录中：${skipped.join(", ")}`
          : "未找到可执行的有效鹈鹕巡检目标",
      );
    }

    return { targets, skipped };
  }

  async _runSingleTarget(target, { api, prompt, timeoutMs, batchId, source, providersMap }) {
    const startedAt = Date.now();
    const base = this._gatewayBase();
    const apiMode = resolvePelicanApiMode(target.model, api);
    const runId = `pel-${startedAt}-${randomBytes(4).toString("hex")}`;
    const userAgent = this._selectUserAgent(target.provider, providersMap);

    const headers = {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      "User-Agent": userAgent,
      "X-Magpie-Session": randomUUID(),
    };
    if (target.accountPin || target.account) {
      headers["X-Magpie-Account"] = encodeAccountHeader(target.accountPin || target.account);
    }

    const usePrompt = String(prompt || "").trim() || DEFAULT_PELICAN_PROMPT;
    const body =
      apiMode === "responses"
        ? {
            model: target.model,
            input: [
              { type: "message", role: "developer", content: [{ type: "input_text", text: PELICAN_RESPONSES_INSTRUCTIONS }] },
              { type: "message", role: "user", content: [{ type: "input_text", text: usePrompt }] },
            ],
            tools: [],
            tool_choice: "auto",
            parallel_tool_calls: false,
            store: false,
            stream: true,
          }
        : {
            model: target.model,
            messages: [{ role: "user", content: usePrompt }],
            stream: true,
          };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`单目标超时（${Math.round(timeoutMs / 1000)}s）`)), timeoutMs);
    timer.unref?.();

    try {
      const endpoint = `${base}/v1/${apiMode === "responses" ? "responses" : "chat/completions"}`;
      const response = await this.fetchImpl(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const parsed =
        apiMode === "responses"
          ? await parseResponsesApiResponse(response, controller.signal)
          : await parseChatCompletionResponse(response, controller.signal);

      const extracted = extractPelicanArtwork(parsed.output);
      const endedAt = Date.now();
      if (!extracted.kind || !extracted.code) {
        return {
          runId,
          batchId,
          source,
          model: target.model,
          modelName: target.modelName || target.model,
          provider: target.provider,
          account: target.account || null,
          accountPin: target.accountPin || null,
          api: apiMode,
          status: "failed",
          error: extracted.error || "未能提取完整 HTML/SVG 动画。",
          startedAt,
          endedAt,
          durationMs: Math.max(0, endedAt - startedAt),
          versionId: null,
          artworkKind: null,
          artworkTitle: null,
          artworkSize: 0,
          usage: parsed.usage || null,
        };
      }

      const durationMs = Math.max(0, endedAt - startedAt);
      const archived = this.hub.pelicanArchive.recordArtwork({
        modelId: target.model,
        modelName: target.modelName || target.model,
        account: target.account || null,
        kind: extracted.kind,
        code: extracted.code,
        savedAt: endedAt,
        checkedAt: endedAt,
        runId,
        source,
        durationMs,
      });

      return {
        runId,
        batchId,
        source,
        model: target.model,
        modelName: target.modelName || target.model,
        provider: target.provider,
        account: target.account || null,
        accountPin: target.accountPin || null,
        api: apiMode,
        status: "completed",
        error: null,
        startedAt,
        endedAt,
        durationMs,
        versionId: archived?.id || null,
        artworkKind: extracted.kind,
        artworkTitle: archived?.title || null,
        artworkSize: archived?.size || Buffer.byteLength(extracted.code, "utf8"),
        usage: parsed.usage || null,
      };
    } catch (err) {
      const endedAt = Date.now();
      const errMsg = err?.name === "AbortError"
        ? `请求超时（>${Math.round(timeoutMs / 1000)}s）`
        : String(err?.message || err || "鹈鹕巡检执行失败").slice(0, 400);
      return {
        runId,
        batchId,
        source,
        model: target.model,
        modelName: target.modelName || target.model,
        provider: target.provider,
        account: target.account || null,
        accountPin: target.accountPin || null,
        api: apiMode,
        status: "failed",
        error: errMsg,
        startedAt,
        endedAt,
        durationMs: Math.max(0, endedAt - startedAt),
        versionId: null,
        artworkKind: null,
        artworkTitle: null,
        artworkSize: 0,
        usage: null,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async executeBatch({
    targets,
    api = "auto",
    prompt = "",
    concurrency = 1,
    timeoutSeconds = 300,
    source = "manual",
    batchId = randomBytes(6).toString("hex"),
  }) {
    if (this._running) {
      throw new Error("当前已有鹈鹕按账号巡检任务正在执行，请稍候");
    }
    this._running = true;
    const startedAt = Date.now();
    this._currentBatch = {
      batchId,
      source,
      startedAt,
      total: targets.length,
      completed: 0,
      failed: 0,
      targets: targets.map((t) => (t.account ? `${t.model}[${t.account}]` : t.model)),
    };

    const { providers } = this.hub.loadProvidersState();
    const timeoutMs = Math.max(60, Math.min(900, Math.round(Number(timeoutSeconds) || 300))) * 1000;
    const workers = Math.max(1, Math.min(4, Math.round(Number(concurrency) || 1), targets.length));
    const results = [];
    let cursor = 0;

    try {
      await Promise.all(
        Array.from({ length: workers }, async () => {
          while (cursor < targets.length) {
            const target = targets[cursor++];
            const entry = await this._runSingleTarget(target, {
              api,
              prompt,
              timeoutMs,
              batchId,
              source,
              providersMap: providers,
            });
            results.push(entry);
            this._appendRuns([entry], { scheduledAt: source === "scheduled" ? startedAt : null });
            if (entry.status === "completed") this._currentBatch.completed++;
            else this._currentBatch.failed++;
          }
        }),
      );
      return {
        batchId,
        startedAt,
        endedAt: Date.now(),
        results,
        completed: results.filter((r) => r.status === "completed").length,
        failed: results.filter((r) => r.status !== "completed").length,
      };
    } finally {
      this._running = false;
      this._currentBatch = null;
    }
  }
}
