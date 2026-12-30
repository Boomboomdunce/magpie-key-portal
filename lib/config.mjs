import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export function resolveConfigDir(explicitDir) {
  if (typeof explicitDir === "string" && explicitDir.trim()) {
    return explicitDir.trim();
  }
  if (process.env.MAGPIE_CONFIG_DIR && process.env.MAGPIE_CONFIG_DIR.trim()) {
    return process.env.MAGPIE_CONFIG_DIR.trim();
  }
  if (process.env.XDG_CONFIG_HOME && isAbsolute(process.env.XDG_CONFIG_HOME)) {
    return join(process.env.XDG_CONFIG_HOME, "magpie");
  }
  return join(homedir(), ".config", "magpie");
}

export function normalizePrefix(raw, fallback = "/_register") {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  const cleaned = "/" + raw.trim().replace(/^\/+|\/+$/g, "");
  return cleaned === "/" ? "" : cleaned;
}

export function normalizeHttpUrl(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    return u.href.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

export function normalizeDomain(raw) {
  if (typeof raw !== "string") return "";
  const d = raw.trim().toLowerCase().replace(/^@+/, "");
  if (!d || d.length > 253) return "";
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(d)) {
    return "";
  }
  return d;
}

export function normalizeEmailList(list) {
  if (!Array.isArray(list)) return [];
  const out = new Set();
  for (const item of list) {
    if (typeof item !== "string") continue;
    const e = item.trim().toLowerCase();
    if (e && e.includes("@") && !/\s/.test(e) && e.length <= 254) {
      out.add(e);
    }
  }
  return [...out];
}

export function normalizeDomainList(list) {
  if (!Array.isArray(list)) return [];
  const out = new Set();
  for (const item of list) {
    const d = normalizeDomain(item);
    if (d) out.add(d);
  }
  return [...out];
}

export function normalizeStringList(list) {
  if (!Array.isArray(list)) return [];
  const out = new Set();
  for (const item of list) {
    if (typeof item !== "string") continue;
    const s = item.trim();
    if (s) out.add(s);
  }
  return [...out];
}

export function maskSecret(value) {
  if (typeof value !== "string" || !value) return "";
  if (value.length <= 8) return "••••";
  return `${value.slice(0, 6)}••••${value.slice(-4)}`;
}

export function defaultConfig(overrides = {}) {
  return {
    version: 1,
    secretSeed: randomBytes(32).toString("hex"),
    magpieGatewayUrl: normalizeHttpUrl(overrides.gatewayUrl) || "http://127.0.0.1:3425",
    adminKey: typeof overrides.adminKey === "string" ? overrides.adminKey.trim() : "",
    portalTitle: "Magpie 团队密钥门户",
    portalSubtitle: "使用公司邮箱或飞书验证身份，自助领取与重置个人网关 Key",
    portalPublicUrl: "",
    gatewayPublicUrl: "",
    defaultGroup: "",
    keyNameTemplate: "{name} ({email})",
    defaultMaxKeysPerMember: 1,
    approvalRequired: false,
    allowSelfRotate: true,
    showTemplateSummary: true,
    trustProxy: true,
    trustedProxyHops: 1,
    registration: {
      allowedDomains: [],
      externalEmailMode: "reject", // "reject" | "approval"
      rejectPlusAlias: true,
      extraAllowedEmails: [],
      blockedEmails: [],
    },
    email: {
      enabled: false,
      otpTtlSec: 600,
      cooldownSec: 60,
      maxPerEmailHour: 5,
      maxPerIpHour: 20,
      smtp: {
        host: "",
        port: 465,
        security: "smtps", // "smtps" (465) | "starttls" (587) | "none"
        user: "",
        pass: "",
        fromName: "Magpie Key Portal",
        fromAddress: "",
        rejectUnauthorized: true,
      },
    },
    feishu: {
      enabled: false,
      platform: "feishu", // "feishu" | "lark"
      appId: "",
      appSecret: "",
      redirectUri: "",
      allowedTenantKeys: [],
      requireEmailDomain: true,
      oauthScopes: "",
      autoDisableOnResign: false,
    },
    hub: {
      enabled: true,
      title: "Magpie 远端总览",
      redactAccounts: false,
      pelicanArchiveMax: 30,
    },
    monitor: {
      enabled: true,
      pollIntervalSec: 60,
      alertCooldownMin: 120,
      notifyOnRecovery: true,
      notifyOnSwitch: true,
      notifyOnError: false,
      pelicanAlertsEnabled: true,
      adminEmails: [],
      allowMemberSubscribe: true,
      fingerprintUrl: normalizeHttpUrl(overrides.fingerprintUrl) || "http://127.0.0.1:3488",
      schedule: {
        enabled: false,
        intervalHours: 6,
        models: [],
        perAccount: false,
        targetParallel: 1,
        sampleParallel: 3,
        deadlineSeconds: 180,
        api: "auto",
        effort: "default",
      },
      pelicanSchedule: {
        enabled: false,
        intervalHours: 6,
        models: [],
        perAccount: true,
        concurrency: 1,
        timeoutSeconds: 300,
        api: "auto",
        prompt: "",
      },
    },
  };
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function mergeConfig(base, patch = {}) {
  const next = structuredClone(base);
  if (typeof patch.magpieGatewayUrl === "string") {
    const u = normalizeHttpUrl(patch.magpieGatewayUrl);
    if (u) next.magpieGatewayUrl = u;
  }
  if (typeof patch.adminKey === "string" && patch.adminKey.trim()) {
    next.adminKey = patch.adminKey.trim();
  } else if (patch.clearAdminKey === true) {
    next.adminKey = "";
  }
  if (typeof patch.portalTitle === "string") {
    next.portalTitle = patch.portalTitle.trim().slice(0, 80) || "Magpie 团队密钥门户";
  }
  if (typeof patch.portalSubtitle === "string") {
    next.portalSubtitle = patch.portalSubtitle.trim().slice(0, 200);
  }
  if (typeof patch.portalPublicUrl === "string") {
    next.portalPublicUrl = normalizeHttpUrl(patch.portalPublicUrl);
  }
  if (typeof patch.gatewayPublicUrl === "string") {
    next.gatewayPublicUrl = normalizeHttpUrl(patch.gatewayPublicUrl);
  }
  if (typeof patch.defaultGroup === "string") {
    next.defaultGroup = patch.defaultGroup.trim().slice(0, 60);
  }
  if (typeof patch.keyNameTemplate === "string" && patch.keyNameTemplate.trim()) {
    next.keyNameTemplate = patch.keyNameTemplate.trim().slice(0, 80);
  }
  if (patch.defaultMaxKeysPerMember !== undefined) {
    next.defaultMaxKeysPerMember = clampInt(patch.defaultMaxKeysPerMember, 1, 50, 1);
  }
  if (typeof patch.approvalRequired === "boolean") next.approvalRequired = patch.approvalRequired;
  if (typeof patch.allowSelfRotate === "boolean") next.allowSelfRotate = patch.allowSelfRotate;
  if (typeof patch.showTemplateSummary === "boolean") next.showTemplateSummary = patch.showTemplateSummary;
  if (typeof patch.trustProxy === "boolean") next.trustProxy = patch.trustProxy;
  if (patch.trustedProxyHops !== undefined) next.trustedProxyHops = clampInt(patch.trustedProxyHops, 1, 10, 1);

  if (patch.registration && typeof patch.registration === "object") {
    const r = patch.registration;
    if (Array.isArray(r.allowedDomains)) {
      next.registration.allowedDomains = normalizeDomainList(r.allowedDomains);
    }
    if (["reject", "approval"].includes(r.externalEmailMode)) {
      next.registration.externalEmailMode = r.externalEmailMode;
    }
    if (typeof r.rejectPlusAlias === "boolean") {
      next.registration.rejectPlusAlias = r.rejectPlusAlias;
    }
    if (Array.isArray(r.extraAllowedEmails)) {
      next.registration.extraAllowedEmails = normalizeEmailList(r.extraAllowedEmails);
    }
    if (Array.isArray(r.blockedEmails)) {
      next.registration.blockedEmails = normalizeEmailList(r.blockedEmails);
    }
  }

  if (patch.email && typeof patch.email === "object") {
    const e = patch.email;
    if (typeof e.enabled === "boolean") next.email.enabled = e.enabled;
    if (e.otpTtlSec !== undefined) next.email.otpTtlSec = clampInt(e.otpTtlSec, 60, 1800, 600);
    if (e.cooldownSec !== undefined) next.email.cooldownSec = clampInt(e.cooldownSec, 15, 600, 60);
    if (e.maxPerEmailHour !== undefined) next.email.maxPerEmailHour = clampInt(e.maxPerEmailHour, 1, 60, 5);
    if (e.maxPerIpHour !== undefined) next.email.maxPerIpHour = clampInt(e.maxPerIpHour, 1, 200, 20);
    if (e.smtp && typeof e.smtp === "object") {
      const s = e.smtp;
      if (typeof s.host === "string") next.email.smtp.host = s.host.trim();
      if (s.port !== undefined) next.email.smtp.port = clampInt(s.port, 1, 65535, 465);
      if (["smtps", "starttls", "none"].includes(s.security)) next.email.smtp.security = s.security;
      if (typeof s.user === "string") next.email.smtp.user = s.user.trim();
      if (typeof s.pass === "string" && s.pass.length > 0) {
        next.email.smtp.pass = s.pass;
      } else if (s.clearPass === true) {
        next.email.smtp.pass = "";
      }
      if (typeof s.fromName === "string") next.email.smtp.fromName = s.fromName.trim().slice(0, 80);
      if (typeof s.fromAddress === "string") next.email.smtp.fromAddress = s.fromAddress.trim();
      if (typeof s.rejectUnauthorized === "boolean") next.email.smtp.rejectUnauthorized = s.rejectUnauthorized;
    }
  }

  if (patch.feishu && typeof patch.feishu === "object") {
    const f = patch.feishu;
    if (typeof f.enabled === "boolean") next.feishu.enabled = f.enabled;
    if (["feishu", "lark"].includes(f.platform)) next.feishu.platform = f.platform;
    if (typeof f.appId === "string") next.feishu.appId = f.appId.trim();
    if (typeof f.appSecret === "string" && f.appSecret.trim()) {
      next.feishu.appSecret = f.appSecret.trim();
    } else if (f.clearAppSecret === true) {
      next.feishu.appSecret = "";
    }
    if (typeof f.redirectUri === "string") next.feishu.redirectUri = normalizeHttpUrl(f.redirectUri);
    if (Array.isArray(f.allowedTenantKeys)) {
      next.feishu.allowedTenantKeys = normalizeStringList(f.allowedTenantKeys);
    }
    if (typeof f.requireEmailDomain === "boolean") next.feishu.requireEmailDomain = f.requireEmailDomain;
    if (typeof f.oauthScopes === "string") next.feishu.oauthScopes = f.oauthScopes.trim().slice(0, 500);
    if (typeof f.autoDisableOnResign === "boolean") next.feishu.autoDisableOnResign = f.autoDisableOnResign;
  }

  if (patch.hub && typeof patch.hub === "object") {
    const h = patch.hub;
    if (typeof h.enabled === "boolean") next.hub.enabled = h.enabled;
    if (typeof h.title === "string") next.hub.title = h.title.trim().slice(0, 80) || "Magpie 远端总览";
    if (typeof h.redactAccounts === "boolean") next.hub.redactAccounts = h.redactAccounts;
    if (h.pelicanArchiveMax !== undefined) next.hub.pelicanArchiveMax = clampInt(h.pelicanArchiveMax, 1, 200, 30);
  }

  if (patch.monitor && typeof patch.monitor === "object") {
    const m = patch.monitor;
    if (typeof m.enabled === "boolean") next.monitor.enabled = m.enabled;
    if (m.pollIntervalSec !== undefined) next.monitor.pollIntervalSec = clampInt(m.pollIntervalSec, 15, 3600, 60);
    if (m.alertCooldownMin !== undefined) next.monitor.alertCooldownMin = clampInt(m.alertCooldownMin, 5, 10080, 120);
    if (typeof m.notifyOnRecovery === "boolean") next.monitor.notifyOnRecovery = m.notifyOnRecovery;
    if (typeof m.notifyOnSwitch === "boolean") next.monitor.notifyOnSwitch = m.notifyOnSwitch;
    if (typeof m.notifyOnError === "boolean") next.monitor.notifyOnError = m.notifyOnError;
    if (typeof m.pelicanAlertsEnabled === "boolean") next.monitor.pelicanAlertsEnabled = m.pelicanAlertsEnabled;
    if (Array.isArray(m.adminEmails)) next.monitor.adminEmails = normalizeEmailList(m.adminEmails);
    if (typeof m.allowMemberSubscribe === "boolean") next.monitor.allowMemberSubscribe = m.allowMemberSubscribe;
    if (typeof m.fingerprintUrl === "string") {
      const u = normalizeHttpUrl(m.fingerprintUrl);
      if (u) {
        try {
          const parsed = new URL(u);
          const host = parsed.hostname.toLowerCase();
          if (host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]") {
            next.monitor.fingerprintUrl = u;
          }
        } catch { /* ignore */ }
      }
    }
    if (m.schedule && typeof m.schedule === "object") {
      const s = m.schedule;
      if (typeof s.enabled === "boolean") next.monitor.schedule.enabled = s.enabled;
      if (s.intervalHours !== undefined) next.monitor.schedule.intervalHours = clampInt(s.intervalHours, 1, 168, 6);
      if (Array.isArray(s.models)) next.monitor.schedule.models = normalizeStringList(s.models).slice(0, 24);
      if (typeof s.perAccount === "boolean") next.monitor.schedule.perAccount = s.perAccount;
      if (s.targetParallel !== undefined) next.monitor.schedule.targetParallel = clampInt(s.targetParallel, 1, 3, 1);
      if (s.sampleParallel !== undefined) next.monitor.schedule.sampleParallel = clampInt(s.sampleParallel, 1, 3, 3);
      if (s.deadlineSeconds !== undefined) next.monitor.schedule.deadlineSeconds = clampInt(s.deadlineSeconds, 10, 900, 180);
      if (["auto", "responses", "chat_completions", "messages"].includes(s.api)) next.monitor.schedule.api = s.api;
      if (typeof s.effort === "string") next.monitor.schedule.effort = s.effort.trim().slice(0, 64) || "default";
    }
    if (m.pelicanSchedule && typeof m.pelicanSchedule === "object") {
      const ps = m.pelicanSchedule;
      if (typeof ps.enabled === "boolean") next.monitor.pelicanSchedule.enabled = ps.enabled;
      if (ps.intervalHours !== undefined) next.monitor.pelicanSchedule.intervalHours = clampInt(ps.intervalHours, 1, 168, 6);
      if (Array.isArray(ps.models)) next.monitor.pelicanSchedule.models = normalizeStringList(ps.models).slice(0, 24);
      if (typeof ps.perAccount === "boolean") next.monitor.pelicanSchedule.perAccount = ps.perAccount;
      if (ps.concurrency !== undefined) next.monitor.pelicanSchedule.concurrency = clampInt(ps.concurrency, 1, 4, 1);
      if (ps.timeoutSeconds !== undefined) next.monitor.pelicanSchedule.timeoutSeconds = clampInt(ps.timeoutSeconds, 60, 900, 300);
      if (["auto", "responses", "chat_completions"].includes(ps.api)) next.monitor.pelicanSchedule.api = ps.api;
      if (typeof ps.prompt === "string") next.monitor.pelicanSchedule.prompt = ps.prompt.trim().slice(0, 8000);
    }
  }

  return next;
}

export function sanitizeConfigForAdmin(cfg) {
  return {
    version: cfg.version,
    magpieGatewayUrl: cfg.magpieGatewayUrl,
    hasAdminKey: Boolean(cfg.adminKey),
    adminKeyMasked: maskSecret(cfg.adminKey),
    portalTitle: cfg.portalTitle,
    portalSubtitle: cfg.portalSubtitle,
    portalPublicUrl: cfg.portalPublicUrl,
    gatewayPublicUrl: cfg.gatewayPublicUrl,
    defaultGroup: cfg.defaultGroup,
    keyNameTemplate: cfg.keyNameTemplate,
    defaultMaxKeysPerMember: cfg.defaultMaxKeysPerMember || 1,
    approvalRequired: cfg.approvalRequired,
    allowSelfRotate: cfg.allowSelfRotate,
    showTemplateSummary: cfg.showTemplateSummary,
    trustProxy: cfg.trustProxy,
    trustedProxyHops: cfg.trustedProxyHops,
    registration: { ...cfg.registration },
    email: {
      enabled: cfg.email.enabled,
      otpTtlSec: cfg.email.otpTtlSec,
      cooldownSec: cfg.email.cooldownSec,
      maxPerEmailHour: cfg.email.maxPerEmailHour,
      maxPerIpHour: cfg.email.maxPerIpHour,
      smtp: {
        host: cfg.email.smtp.host,
        port: cfg.email.smtp.port,
        security: cfg.email.smtp.security,
        user: cfg.email.smtp.user,
        hasPass: Boolean(cfg.email.smtp.pass),
        fromName: cfg.email.smtp.fromName,
        fromAddress: cfg.email.smtp.fromAddress,
        rejectUnauthorized: cfg.email.smtp.rejectUnauthorized,
      },
    },
    feishu: {
      enabled: cfg.feishu.enabled,
      platform: cfg.feishu.platform,
      appId: cfg.feishu.appId,
      hasAppSecret: Boolean(cfg.feishu.appSecret),
      appSecretMasked: maskSecret(cfg.feishu.appSecret),
      redirectUri: cfg.feishu.redirectUri,
      allowedTenantKeys: cfg.feishu.allowedTenantKeys,
      requireEmailDomain: cfg.feishu.requireEmailDomain,
      oauthScopes: cfg.feishu.oauthScopes,
      autoDisableOnResign: cfg.feishu.autoDisableOnResign,
    },
    hub: { ...cfg.hub },
    monitor: {
      ...cfg.monitor,
      adminEmails: [...(cfg.monitor?.adminEmails || [])],
      schedule: {
        ...(cfg.monitor?.schedule || {}),
        models: [...(cfg.monitor?.schedule?.models || [])],
      },
      pelicanSchedule: {
        ...(cfg.monitor?.pelicanSchedule || {}),
        models: [...(cfg.monitor?.pelicanSchedule?.models || [])],
      },
    },
  };
}

export class ConfigStore {
  constructor(dataDir, defaults = {}) {
    this.dataDir = dataDir;
    this.filePath = join(dataDir, "config.json");
    this.defaults = defaults;
    this.config = this.load();
  }

  load() {
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const base = defaultConfig(this.defaults);
    if (!existsSync(this.filePath)) {
      this.saveRaw(base);
      return base;
    }
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf8"));
      const merged = mergeConfig(base, raw);
      if (typeof raw?.secretSeed === "string" && raw.secretSeed.length >= 32) {
        merged.secretSeed = raw.secretSeed;
      }
      // Allow env override for bootstrap without mutating disk unnecessarily
      if (!merged.adminKey && this.defaults.adminKey) {
        merged.adminKey = this.defaults.adminKey;
      }
      return merged;
    } catch {
      return base;
    }
  }

  saveRaw(cfg) {
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, this.filePath);
  }

  get() {
    return this.config;
  }

  update(patch) {
    this.config = mergeConfig(this.config, patch);
    this.saveRaw(this.config);
    return this.config;
  }
}
