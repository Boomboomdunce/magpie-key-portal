import { normalizeHttpUrl } from "./config.mjs";
import { localFetch } from "./local-fetch.mjs";

function assertLoopbackUrl(raw) {
  const clean = normalizeHttpUrl(raw);
  if (!clean) throw new Error("无效的模型指纹服务地址");
  const u = new URL(clean);
  const h = u.hostname.toLowerCase();
  if (h !== "127.0.0.1" && h !== "localhost" && h !== "::1" && h !== "[::1]") {
    throw new Error("出于安全限制，模型指纹服务地址仅允许指向本机 loopback (127.0.0.1 / localhost)");
  }
  return clean;
}

/**
 * Loopback HTTP client for @magpie-community/page-fingerprint (default http://127.0.0.1:3488).
 */
export class FingerprintClient {
  constructor({ getUrl, fetchImpl = localFetch }) {
    this.getUrl = typeof getUrl === "function" ? getUrl : () => getUrl;
    this.fetchImpl = fetchImpl;
    this._cachedToken = "";
    this._cachedBase = "";
  }

  _base() {
    return assertLoopbackUrl(this.getUrl() || "http://127.0.0.1:3488");
  }

  async checkHealth() {
    let base;
    try {
      base = this._base();
    } catch (err) {
      return { reachable: false, url: String(this.getUrl() || ""), error: err.message };
    }
    try {
      const res = await this.fetchImpl(`${base}/_fingerprint/health`, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(4000),
      });
      const text = await res.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { /* ignore */ }
      if (!res.ok) {
        return { reachable: false, url: base, status: res.status, error: data?.error || `HTTP ${res.status}` };
      }
      return { reachable: true, url: base, status: res.status, info: data };
    } catch (err) {
      return { reachable: false, url: base, error: err?.message || "无法连接模型指纹插件服务" };
    }
  }

  async _fetchToken(force = false) {
    const base = this._base();
    if (!force && this._cachedToken && this._cachedBase === base) {
      return this._cachedToken;
    }
    const res = await this.fetchImpl(`${base}/`, {
      method: "GET",
      headers: { Accept: "text/html" },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      throw new Error(`无法访问模型指纹服务首页 (HTTP ${res.status})`);
    }
    const html = await res.text();
    const m = /window\.__FINGERPRINT__\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/i.exec(html);
    if (!m) {
      throw new Error("未能从模型指纹服务获取本机访问令牌");
    }
    let parsed;
    try {
      parsed = JSON.parse(m[1]);
    } catch {
      throw new Error("解析模型指纹服务令牌失败");
    }
    if (!parsed?.token || typeof parsed.token !== "string") {
      throw new Error("模型指纹服务未返回有效令牌");
    }
    this._cachedToken = parsed.token;
    this._cachedBase = base;
    return this._cachedToken;
  }

  async _api(method, path, body, retried = false) {
    const base = this._base();
    const token = await this._fetchToken(retried);
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    };
    let payload;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await this.fetchImpl(`${base}${path}`, {
      method,
      headers,
      body: payload,
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 401 && !retried) {
      this._cachedToken = "";
      return this._api(method, path, body, true);
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* ignore */ }
    if (!res.ok) {
      const err = new Error(data?.error || text.trim() || `Fingerprint API HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  async listModels() {
    const data = await this._api("GET", "/api/models");
    return {
      models: Array.isArray(data?.models) ? data.models : [],
      accounts: Array.isArray(data?.accounts) ? data.accounts : [],
    };
  }

  async listJobs() {
    const data = await this._api("GET", "/api/jobs");
    return Array.isArray(data) ? data : (Array.isArray(data?.jobs) ? data.jobs : []);
  }

  async startJob({
    models = [],
    perAccount = false,
    activeAccountsByProvider = null,
    targetParallel = 1,
    sampleParallel = 3,
    deadlineSeconds = 180,
    effort = "default",
    strict = false,
    serviceTier = "default",
    api = "auto",
  }) {
    const catalog = await this.listModels();
    const validModelSet = new Set(catalog.models.map((m) => m.id));
    const cleanModels = [...new Set((models || []).map((m) => String(m || "").trim()).filter(Boolean))];
    if (!cleanModels.length) {
      throw new Error("请至少选择一个待检测的目标模型");
    }

    const targets = [];
    const seen = new Set();
    const skipped = [];
    for (const mid of cleanModels) {
      if (!validModelSet.has(mid)) {
        skipped.push(mid);
        continue;
      }
      if (perAccount) {
        const pid = mid.includes("/") ? mid.split("/", 1)[0] : "";
        const activeSet = activeAccountsByProvider?.get(pid);
        const provAccounts = catalog.accounts.filter((a) => {
          if (a.provider !== pid) return false;
          if (!activeSet || activeSet.size === 0) return true;
          return activeSet.has(a.id) || activeSet.has(a.name);
        });
        if (provAccounts.length > 0) {
          for (const acc of provAccounts) {
            const key = `${mid}\0${acc.id}`;
            if (!seen.has(key) && targets.length < 24) {
              seen.add(key);
              targets.push({ model: mid, account: acc.id });
            }
          }
          continue;
        }
      }
      const key = `${mid}\0`;
      if (!seen.has(key) && targets.length < 24) {
        seen.add(key);
        targets.push({ model: mid });
      }
    }

    if (!targets.length) {
      throw new Error(
        skipped.length
          ? `所选模型均不在模型指纹目录中：${skipped.join(", ")}`
          : "未找到可执行的有效指纹检测目标",
      );
    }

    const payload = {
      targets,
      targetParallel: Math.max(1, Math.min(3, Math.round(Number(targetParallel) || 1))),
      sampleParallel: Math.max(1, Math.min(3, Math.round(Number(sampleParallel) || 3))),
      deadlineSeconds: Math.max(10, Math.min(900, Math.round(Number(deadlineSeconds) || 180))),
      effort: String(effort || "default").slice(0, 64),
      strict: Boolean(strict),
      serviceTier: ["default", "flex", "fast", "ultrafast"].includes(serviceTier) ? serviceTier : "default",
      api: ["auto", "responses", "chat_completions", "messages"].includes(api) ? api : "auto",
    };

    const job = await this._api("POST", "/api/jobs", payload);
    return { job, targets, skipped };
  }
}
