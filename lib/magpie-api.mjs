import { localFetch } from "./local-fetch.mjs";

export const TEMPLATE_ANCHOR_PREFIX = "[portal-template] ";

export class MagpieAdminError extends Error {
  constructor(message, status = 500, code = "magpie_admin_error") {
    super(message);
    this.name = "MagpieAdminError";
    this.status = status;
    this.code = code;
  }
}

export class MagpieAdminClient {
  constructor(getConfig) {
    this.getConfig = typeof getConfig === "function" ? getConfig : () => getConfig;
  }

  _endpoint(path) {
    const cfg = this.getConfig();
    const base = String(cfg.magpieGatewayUrl || "http://127.0.0.1:3425").replace(/\/+$/, "");
    const p = path.startsWith("/") ? path : `/${path}`;
    return `${base}/v1/magpie/admin${p}`;
  }

  async request(method, path, body) {
    const cfg = this.getConfig();
    if (!cfg.adminKey) {
      throw new MagpieAdminError(
        "未配置 Magpie 管理 Key（请在「总览与连接」填入具备 admin=local 权限的网关 Key）",
        503,
        "admin_key_missing",
      );
    }
    const url = this._endpoint(path);
    const headers = {
      Authorization: `Bearer ${cfg.adminKey}`,
      Accept: "application/json",
    };
    let payload;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
    let res;
    try {
      res = await localFetch(url, {
        method,
        headers,
        body: payload,
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new MagpieAdminError(
        `无法连接 Magpie 管理接口 (${url}): ${err?.message || err}`,
        502,
        "magpie_unreachable",
      );
    }

    const text = await res.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch { /* plain text error */ }

    if (!res.ok) {
      const msg =
        parsed?.error?.message ||
        (typeof parsed?.error === "string" ? parsed.error : "") ||
        text.trim() ||
        `HTTP ${res.status}`;
      const code = parsed?.error?.code || `http_${res.status}`;
      throw new MagpieAdminError(msg, res.status, code);
    }
    return parsed;
  }

  async listGatewayKeys() {
    const data = await this.request("GET", "/gateway-keys");
    // Never read as "no keys": callers take a key missing from this list for one that is gone
    if (!Array.isArray(data?.keys)) {
      throw new MagpieAdminError("Magpie 返回的网关 Key 列表格式异常", 502, "unexpected_response");
    }
    return {
      keys: data.keys,
      accountNames: data?.accountNames && typeof data.accountNames === "object" ? data.accountNames : {},
      accountGroups: Array.isArray(data?.accountGroups) ? data.accountGroups : [],
    };
  }

  async listModels() {
    const data = await this.request("GET", "/gateway-keys/models");
    return {
      models: Array.isArray(data?.models) ? data.models : [],
      accounts: Array.isArray(data?.accounts) ? data.accounts : [],
      providers: Array.isArray(data?.providers) ? data.providers : [],
      groups: Array.isArray(data?.groups) ? data.groups : [],
    };
  }

  async listAccountGroups() {
    const data = await this.request("GET", "/account-groups");
    return Array.isArray(data?.groups) ? data.groups : [];
  }

  async keyAction(action, payload) {
    return this.request("POST", `/gateway-keys/${encodeURIComponent(action)}`, payload);
  }

  async addKey({ name, group }) {
    const body = { name };
    if (group) body.group = group;
    const data = await this.keyAction("add-key", body);
    const keys = Array.isArray(data?.keys) ? data.keys : [];
    const secret = String(data?.secret || "");
    // Find newly added key: last key matching name & group (or last entry if unique)
    let created = null;
    for (let i = keys.length - 1; i >= 0; i--) {
      const k = keys[i];
      if (k.name === name && (!group || k.group === group)) {
        created = k;
        break;
      }
    }
    if (!created && keys.length > 0) created = keys[keys.length - 1];
    if (!created || !secret) {
      throw new MagpieAdminError("Magpie 创建 Key 响应异常（缺少 key 或 secret）", 502, "unexpected_response");
    }
    return { key: created, secret, keys };
  }

  async rotateKey(keyId) {
    const data = await this.keyAction("rotate-key", { key: keyId });
    const keys = Array.isArray(data?.keys) ? data.keys : [];
    const secret = String(data?.secret || "");
    const updated = keys.find((k) => k.id === keyId) || null;
    if (!secret) {
      throw new MagpieAdminError("Magpie 重置 Key 响应异常（缺少新 secret）", 502, "unexpected_response");
    }
    return { key: updated, secret, keys };
  }

  async setKeyEnabled(keyId, enabled) {
    return this.keyAction(enabled ? "on-key" : "off-key", { key: keyId });
  }

  async removeKey(keyId) {
    return this.keyAction("remove-key", { key: keyId });
  }

  async renameKey(keyId, name) {
    return this.keyAction("rename-key", { key: keyId, name });
  }

  async setKeyGroup(keyId, group) {
    return this.keyAction("group-key", { key: keyId, group: group || "" });
  }

  /**
   * Summarizes all active Magpie Key Groups from live keys.
   * Each group's effective settings come from its valid source key (matching access/group.go's groupSource).
   */
  summarizeGroups(keys, accountGroups = []) {
    const accGroupMap = new Map(accountGroups.map((g) => [g.id, g.name || g.id]));
    const byGroup = new Map();
    for (const k of keys) {
      if (!k.group) continue;
      if (k.lan || k.readOnly || k.browser || k.issuer) continue;
      let entry = byGroup.get(k.group);
      if (!entry) {
        entry = {
          name: k.group,
          memberCount: 0,
          activeMemberCount: 0,
          anchorKeyId: null,
          sourceKeyId: k.id,
          models: Array.isArray(k.models) ? k.models : [],
          accounts: Array.isArray(k.accounts) ? k.accounts : [],
          accountsDisplay: [],
          quotas: Boolean(k.quotas),
          kinds: Boolean(k.kinds),
          limit: k.limit || null,
          moreLimits: Array.isArray(k.moreLimits) ? k.moreLimits : [],
          maxConcurrency: Number(k.maxConcurrency || 0),
          noQueue: Boolean(k.noQueue),
          maxSessions: Number(k.maxSessions || 0),
        };
        byGroup.set(k.group, entry);
      }
      const isAnchor = String(k.name || "").startsWith(TEMPLATE_ANCHOR_PREFIX);
      if (isAnchor && !entry.anchorKeyId) {
        entry.anchorKeyId = k.id;
        entry.sourceKeyId = k.id;
      }
      if (!isAnchor) {
        entry.memberCount++;
        if (!k.off) entry.activeMemberCount++;
      }
    }
    for (const entry of byGroup.values()) {
      entry.accountsDisplay = entry.accounts.map((a) => {
        if (a.startsWith("!@")) {
          const gid = a.slice(2);
          return `排除组: ${accGroupMap.get(gid) || gid}`;
        }
        if (a.startsWith("@")) {
          const gid = a.slice(1);
          return `仅组: ${accGroupMap.get(gid) || gid}`;
        }
        return a;
      });
    }
    return [...byGroup.values()].sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
  }

  /**
   * Creates or updates a Magpie Key Group via a disabled anchor key (or existing source key).
   * Because Magpie's shareGroup automatically syncs all groupShared settings to every key in the group,
   * applying settings to one non-refused key in the group updates the entire group atomically.
   */
  async upsertTemplateGroup(spec) {
    const groupName = String(spec.name || "").trim();
    if (!groupName || groupName.length > 60) {
      throw new MagpieAdminError("分组名称须为 1–60 个字符", 400, "invalid_group_name");
    }
    const { keys } = await this.listGatewayKeys();
    const anchorName = `${TEMPLATE_ANCHOR_PREFIX}${groupName}`;
    let targetKey =
      keys.find((k) => k.group === groupName && String(k.name || "").startsWith(TEMPLATE_ANCHOR_PREFIX)) ||
      keys.find((k) => k.group === groupName && !k.lan && !k.readOnly && !k.browser && !k.issuer);

    let createdAnchor = false;
    if (!targetKey) {
      const added = await this.addKey({ name: anchorName, group: groupName });
      targetKey = added.key;
      createdAnchor = true;
      // Immediately disable the template anchor key so its discarded secret can never authenticate.
      await this.setKeyEnabled(targetKey.id, false);
    } else if (spec.ensureAnchor && !String(targetKey.name || "").startsWith(TEMPLATE_ANCHOR_PREFIX)) {
      const added = await this.addKey({ name: anchorName, group: groupName });
      await this.setKeyEnabled(added.key.id, false);
      targetKey = added.key;
      createdAnchor = true;
    }

    const keyId = targetKey.id;
    try {
      if (Array.isArray(spec.models)) {
        await this.keyAction("models-key", { key: keyId, models: spec.models });
      }
      if (Array.isArray(spec.accounts)) {
        await this.keyAction("accounts-key", { key: keyId, accounts: spec.accounts });
      }
      if (typeof spec.quotas === "boolean") {
        await this.keyAction("quotas-key", { key: keyId, quotas: spec.quotas });
      }
      if (typeof spec.kinds === "boolean") {
        await this.keyAction("kinds-key", { key: keyId, kinds: spec.kinds });
      }
      if (spec.maxConcurrency !== undefined) {
        const body = {
          key: keyId,
          maxConcurrency: Math.max(0, Math.round(Number(spec.maxConcurrency) || 0)),
        };
        if (typeof spec.noQueue === "boolean") body.noQueue = spec.noQueue;
        await this.keyAction("concurrency-key", body);
      }
      if (spec.maxSessions !== undefined) {
        await this.keyAction("sessions-key", {
          key: keyId,
          maxSessions: Math.max(0, Math.round(Number(spec.maxSessions) || 0)),
        });
      }
      if (spec.limit !== undefined) {
        if (spec.limit === null) {
          await this.keyAction("limit-key", { key: keyId, limit: null });
        } else {
          const lim = {};
          lim.period = String(spec.limit.period || "day");
          if (spec.limit.days) lim.days = Math.round(Number(spec.limit.days));
          if (spec.limit.hours) lim.hours = Math.round(Number(spec.limit.hours));
          if (Number(spec.limit.cost) > 0) lim.cost = Number(spec.limit.cost);
          if (Number(spec.limit.tokens) > 0) lim.tokens = Math.round(Number(spec.limit.tokens));
          if (spec.limit.cacheReads) lim.cacheReads = true;
          if (Array.isArray(spec.limit.models) && spec.limit.models.length > 0) {
            lim.models = spec.limit.models;
          }
          if (!lim.cost && !lim.tokens) {
            await this.keyAction("limit-key", { key: keyId, limit: null });
          } else {
            await this.keyAction("limit-key", { key: keyId, limit: lim });
          }
        }
      }
    } catch (err) {
      // Roll back freshly created orphan anchor if setting validation failed
      if (createdAnchor) {
        await this.removeKey(keyId).catch(() => {});
      }
      throw err;
    }

    const refreshed = await this.listGatewayKeys();
    const groups = this.summarizeGroups(refreshed.keys, refreshed.accountGroups);
    return {
      group: groups.find((g) => g.name === groupName) || null,
      groups,
      createdAnchor,
    };
  }
}
