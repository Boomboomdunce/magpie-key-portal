import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import {
  buildFeishuAuthorizeUrl,
  createPkcePair,
  exchangeFeishuCode,
  fetchFeishuContactStatus,
  fetchFeishuTenantToken,
  fetchFeishuUserInfo,
} from "./feishu.mjs";
import { MagpieAdminClient } from "./magpie-api.mjs";
import { buildOtpEmail, sendSmtpMail } from "./smtp.mjs";

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const MAX_OTP_ATTEMPTS = 5;
// The OAuth callback needs no sign-in: bounds the audit rows one address can write.
const MAX_FEISHU_FAILURE_AUDITS_PER_IP_HOUR = 30;
// Sign-ins one address may start while a state lives. Generous: a whole office can sit behind one address.
const MAX_FEISHU_STARTS_PER_IP = 300;
// How long the default group as Magpie last told it serves portal page loads
const GROUP_STATE_TTL_MS = 10_000;
const DENIED_FEISHU_LOGINS = new Set(["feishu_tenant_unconfigured", "feishu_tenant_forbidden", "feishu_identity_conflict"]);

export class PortalError extends Error {
  constructor(message, status = 400, code = "portal_error") {
    super(message);
    this.name = "PortalError";
    this.status = status;
    this.code = code;
  }
}

export function sha256Hex(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

export function normalizeAndValidateEmail(raw, { rejectPlusAlias = true } = {}) {
  if (typeof raw !== "string") {
    throw new PortalError("请输入有效的企业邮箱地址", 400, "invalid_email");
  }
  const email = raw.trim().toLowerCase();
  if (!email || email.length > 254 || /\s/.test(email)) {
    throw new PortalError("请输入有效的企业邮箱地址", 400, "invalid_email");
  }
  const parts = email.split("@");
  if (parts.length !== 2) {
    throw new PortalError("邮箱格式不正确", 400, "invalid_email");
  }
  const [local, domain] = parts;
  if (!local || local.length > 64 || !domain || domain.length > 253) {
    throw new PortalError("邮箱格式不正确", 400, "invalid_email");
  }
  if (!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(local) || local.startsWith(".") || local.endsWith(".") || local.includes("..")) {
    throw new PortalError("邮箱用户名包含非法字符", 400, "invalid_email");
  }
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(domain)) {
    throw new PortalError("邮箱域名格式不正确", 400, "invalid_email");
  }
  if (rejectPlusAlias && local.includes("+")) {
    throw new PortalError("不支持含 + 别名的邮箱地址，请使用本人主企业邮箱", 400, "plus_alias_forbidden");
  }
  return { email, local, domain };
}

export function checkEmailPolicy(email, cfg, { strictDomain = false } = {}) {
  const reg = cfg.registration || {};
  const { email: normalized, local, domain } = normalizeAndValidateEmail(email, {
    rejectPlusAlias: reg.rejectPlusAlias !== false,
  });
  if ((reg.blockedEmails || []).includes(normalized)) {
    throw new PortalError("该邮箱已被限制注册，请联系管理员", 403, "email_blocked");
  }
  const extraAllowed = reg.extraAllowedEmails || [];
  if (extraAllowed.includes(normalized)) {
    return { email: normalized, local, domain, isExternal: false };
  }
  const domains = reg.allowedDomains || [];
  if (domains.includes(domain)) {
    return { email: normalized, local, domain, isExternal: false };
  }
  if (!strictDomain && reg.externalEmailMode === "approval") {
    return { email: normalized, local, domain, isExternal: true };
  }
  if (domains.length === 0) {
    throw new PortalError("管理员尚未配置允许注册的企业邮箱域名，请联系管理员", 503, "domains_unconfigured");
  }
  throw new PortalError(
    `仅允许使用企业邮箱（${domains.map((d) => `@${d}`).join(" / ")}）注册`,
    403,
    "domain_not_allowed",
  );
}

export function sanitizeKeyLabel(raw) {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\r\n\t\x00-\x1f\x7f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 32);
}

export function formatKeyName(template, { name, email, openId, label = "", sequence = 0 }) {
  const emailLocal = email ? email.split("@")[0] : "";
  const display = (name || emailLocal || openId || "member").trim();
  const cleanLabel = sanitizeKeyLabel(label);
  const suffix = cleanLabel || (sequence > 1 ? String(sequence) : "");
  const tpl = String(template || "{name} ({email})");
  let out;
  if (tpl.includes("{label}")) {
    out = tpl
      .replace(/\{name\}/g, display)
      .replace(/\{label\}/g, suffix)
      .replace(/\{email\}/g, email || openId || "")
      .replace(/\{emailLocal\}/g, emailLocal || display);
  } else {
    const taggedDisplay = suffix ? `${display}-${suffix}` : display;
    const taggedLocal = suffix ? `${emailLocal || display}-${suffix}` : (emailLocal || display);
    out = tpl
      .replace(/\{name\}/g, taggedDisplay)
      .replace(/\{email\}/g, email || openId || "")
      .replace(/\{emailLocal\}/g, tpl.includes("{name}") ? (emailLocal || display) : taggedLocal);
    if (suffix && !tpl.includes("{name}") && !tpl.includes("{emailLocal}")) {
      out = `${out}-${suffix}`;
    }
  }
  out = out
    .replace(/\(\s*\)/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!out) out = suffix ? `${display}-${suffix}` : display;
  if (out.length > 120) out = out.slice(0, 120).trim();
  return out;
}

/** A colleague who signed in through the company's Feishu stays internal, whatever domain their email is on. */
function isExternalMember(member, emailIsExternal) {
  return emailIsExternal && !(member?.feishu_open_id && !member.is_external);
}

function spendCostOf(bucket) {
  if (bucket && typeof bucket === "object") return Number(bucket.cost || 0);
  return Number(bucket || 0);
}

export class PortalCore {
  constructor({ configStore, db, magpie, hubService = null, sendMail = sendSmtpMail, feishuEndpoints, fetchImpl = fetch }) {
    this.configStore = configStore;
    this.db = db;
    this.magpie = magpie || new MagpieAdminClient(() => this.configStore.get());
    this.hubService = hubService;
    this.sendMail = sendMail;
    this.feishuEndpoints = feishuEndpoints;
    this.fetchImpl = fetchImpl;
    this._locks = new Map();
  }

  cfg() {
    return this.configStore.get();
  }

  async withLock(key, fn) {
    const prev = this._locks.get(key) || Promise.resolve();
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const next = prev.then(() => gate);
    this._locks.set(key, next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this._locks.get(key) === next) {
        this._locks.delete(key);
      }
    }
  }

  _hashOtp(email, code) {
    return createHmac("sha256", this.cfg().secretSeed)
      .update(`otp:${email}:${code}`)
      .digest("hex");
  }

  _verifyOtpHash(email, code, expectedHex) {
    const actual = Buffer.from(this._hashOtp(email, code), "hex");
    const expected = Buffer.from(String(expectedHex || ""), "hex");
    if (actual.length !== expected.length) return false;
    return timingSafeEqual(actual, expected);
  }

  _issueSession(info) {
    const token = randomBytes(32).toString("hex");
    const tokenHash = sha256Hex(token);
    const now = Date.now();
    this.db.createSession({
      tokenHash,
      memberId: info.memberId,
      identityKey: info.identityKey,
      email: info.email || "",
      displayName: info.displayName || "",
      channel: info.channel,
      feishuOpenId: info.feishuOpenId || "",
      feishuUnionId: info.feishuUnionId || "",
      feishuTenantKey: info.feishuTenantKey || "",
      feishuAvatar: info.feishuAvatar || "",
      createdAt: now,
      expiresAt: now + SESSION_TTL_MS,
    });
    return { token, expiresAt: now + SESSION_TTL_MS };
  }

  getSession(rawToken) {
    if (!rawToken || typeof rawToken !== "string") return null;
    return this.db.getSession(sha256Hex(rawToken));
  }

  logout(rawToken) {
    if (!rawToken || typeof rawToken !== "string") return;
    this.db.deleteSession(sha256Hex(rawToken));
  }

  /**
   * The member a session was issued to, held to what a fresh sign-in would be allowed now: an email blocked or a
   * tenant taken off the list since stops a session that is still open. A removed member's sessions are gone.
   */
  _requireMember(session) {
    const member = session && this.db.getMemberById(session.member_id);
    if (!member) throw new PortalError("请先完成身份验证", 401, "unauthenticated");
    const cfg = this.cfg();
    if (session.channel === "feishu") {
      this._checkFeishuPolicy({ tenantKey: session.feishu_tenant_key, email: session.email }, cfg);
      return member;
    }
    const { isExternal } = checkEmailPolicy(session.email, cfg);
    if (isExternalMember(member, isExternal) && !member.is_external) {
      return this.db.updateMember(member.id, { is_external: 1 });
    }
    return member;
  }

  async resolveDefaultGroupState() {
    const cfg = this.cfg();
    if (!cfg.defaultGroup) {
      return { ready: false, reason: "管理员尚未指定默认模板分组", group: null, groups: [] };
    }
    try {
      const { keys, accountGroups } = await this.magpie.listGatewayKeys();
      const groups = this.magpie.summarizeGroups(keys, accountGroups);
      const group = groups.find((g) => g.name === cfg.defaultGroup) || null;
      if (!group) {
        return {
          ready: false,
          reason: `默认模板分组「${cfg.defaultGroup}」在 Magpie 中不存在或没有任何模板 Key`,
          group: null,
          groups,
        };
      }
      return { ready: true, reason: "", group, groups };
    } catch (err) {
      return {
        ready: false,
        reason: err?.message || "无法连接 Magpie 管理接口",
        group: null,
        groups: [],
      };
    }
  }

  /** resolveDefaultGroupState, asked of Magpie at most once in a while however often the portal is loaded. */
  _cachedGroupState() {
    const cfg = this.cfg(); // saving the config replaces the object, which drops what was cached
    const now = Date.now();
    const cached = this._groupState;
    if (cached && cached.cfg === cfg && now - cached.at < GROUP_STATE_TTL_MS) return cached.state;
    const state = this.resolveDefaultGroupState();
    this._groupState = { cfg, at: now, state };
    return state;
  }

  /** What anyone may be told: no group, model, limit or reason it isn't ready, which can name internal addresses. */
  async getPublicConfig(derivedOrigin = "", portalPrefix = "/_register") {
    const cfg = this.cfg();
    const groupState = await this._cachedGroupState();
    const emailReady = Boolean(cfg.email.enabled && cfg.email.smtp.host && (cfg.email.smtp.fromAddress || cfg.email.smtp.user));
    const feishuReady = Boolean(cfg.feishu.enabled && cfg.feishu.appId && cfg.feishu.appSecret);
    const gatewayPublicUrl = cfg.gatewayPublicUrl || derivedOrigin;
    return {
      portalTitle: cfg.portalTitle,
      portalSubtitle: cfg.portalSubtitle,
      allowedDomains: cfg.registration.allowedDomains || [],
      externalEmailMode: cfg.registration.externalEmailMode || "reject",
      rejectPlusAlias: cfg.registration.rejectPlusAlias !== false,
      defaultMaxKeysPerMember: cfg.defaultMaxKeysPerMember || 1,
      emailEnabled: emailReady,
      feishuEnabled: feishuReady,
      approvalRequired: Boolean(cfg.approvalRequired),
      allowSelfRotate: cfg.allowSelfRotate !== false,
      cooldownSec: cfg.email.cooldownSec || 60,
      otpTtlSec: cfg.email.otpTtlSec || 600,
      gatewayPublicUrl,
      portalPrefix,
      hubEnabled: cfg.hub?.enabled !== false && Boolean(this.hubService),
      allowMemberSubscribe: Boolean(cfg.monitor?.allowMemberSubscribe !== false),
      emailReady,
      groupReady: groupState.ready,
      groupIssue: groupState.ready ? "" : "默认模板分组暂不可用，请联系管理员",
    };
  }

  async _templateSummary() {
    if (!this.cfg().showTemplateSummary) return null;
    const { group } = await this._cachedGroupState();
    if (!group) return null;
    const { name, models, accountsDisplay, quotas, limit, maxConcurrency, maxSessions } = group;
    return { name, models, accountsDisplay, quotas, limit, maxConcurrency, maxSessions };
  }

  effectiveMaxKeys(member, cfg = this.cfg()) {
    if (member && member.max_keys !== null && member.max_keys !== undefined) {
      const n = Number(member.max_keys);
      if (Number.isFinite(n) && n >= 1) return Math.min(50, Math.round(n));
    }
    return Math.max(1, Math.min(50, Number(cfg.defaultMaxKeysPerMember || 1)));
  }

  // --- Email OTP Flow ---
  async sendEmailOtp({ email: rawEmail, clientIp = "" }) {
    const cfg = this.cfg();
    if (!cfg.email.enabled) {
      throw new PortalError("邮箱验证码注册通道未启用", 403, "email_channel_disabled");
    }
    if (!cfg.email.smtp.host) {
      throw new PortalError("管理员尚未配置 SMTP 发信服务器", 503, "smtp_unconfigured");
    }
    const { email } = checkEmailPolicy(rawEmail, cfg);
    const now = Date.now();
    this.db.pruneExpired(now);

    const emailBucket = `otp:send:email:${email}`;
    const lastSent = this.db.latestRate(emailBucket);
    const cooldownMs = (cfg.email.cooldownSec || 60) * 1000;
    if (lastSent && now - lastSent < cooldownMs) {
      const waitSec = Math.ceil((cooldownMs - (now - lastSent)) / 1000);
      throw new PortalError(`发送过于频繁，请 ${waitSec} 秒后再试`, 429, "otp_cooldown");
    }
    const ipBucket = clientIp ? `otp:send:ip:${clientIp}` : "";
    const hourAgo = now - 3600_000;
    if (this.db.countRate(emailBucket, hourAgo) >= (cfg.email.maxPerEmailHour || 5)) {
      throw new PortalError("该邮箱一小时内发送验证码次数已达上限，请稍后再试", 429, "otp_email_rate_limit");
    }
    if (ipBucket && this.db.countRate(ipBucket, hourAgo) >= (cfg.email.maxPerIpHour || 20)) {
      throw new PortalError("当前网络发送验证码过于频繁，请稍后再试", 429, "otp_ip_rate_limit");
    }
    // Counted before the mail goes out, sent or not: requests arriving while it is on its way are held to the caps too
    this.db.recordRate(emailBucket, now);
    if (ipBucket) this.db.recordRate(ipBucket, now);

    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    const ttlSec = cfg.email.otpTtlSec || 600;
    const msg = buildOtpEmail({
      portalTitle: cfg.portalTitle,
      email,
      code,
      ttlMinutes: Math.max(1, Math.round(ttlSec / 60)),
    });

    try {
      await this.sendMail({
        smtp: cfg.email.smtp,
        to: email,
        subject: msg.subject,
        text: msg.text,
        html: msg.html,
      });
    } catch (err) {
      this.db.addAudit({
        actor: email,
        action: "otp_send_failed",
        target: email,
        ip: clientIp,
        ok: false,
        detail: err?.message || String(err),
      });
      // Why is in the audit log: it names the mail server, which the visitor isn't told
      throw new PortalError("验证码邮件发送失败，请稍后重试或联系管理员", 502, "smtp_send_failed");
    }

    this.db.createOtp({
      email,
      codeHash: this._hashOtp(email, code),
      clientIp,
      now,
      expiresAt: now + ttlSec * 1000,
    });
    this.db.addAudit({ actor: email, action: "otp_sent", target: email, ip: clientIp, ok: true });

    return {
      ok: true,
      email,
      cooldownSec: cfg.email.cooldownSec || 60,
      ttlSec,
    };
  }

  verifyEmailOtp({ email: rawEmail, code: rawCode, clientIp = "" }) {
    const cfg = this.cfg();
    if (!cfg.email.enabled) {
      throw new PortalError("邮箱验证码注册通道未启用", 403, "email_channel_disabled");
    }
    const { email, local, isExternal } = checkEmailPolicy(rawEmail, cfg);
    const code = String(rawCode || "").trim();
    if (!/^\d{6}$/.test(code)) {
      throw new PortalError("请输入 6 位数字验证码", 400, "invalid_otp_format");
    }
    const now = Date.now();
    if (clientIp) {
      const verifyBucket = `otp:verify:ip:${clientIp}`;
      if (this.db.countRate(verifyBucket, now - 15 * 60_000) >= 15) {
        throw new PortalError("验证失败次数过多，请 15 分钟后再试", 429, "otp_verify_rate_limit");
      }
      this.db.recordRate(verifyBucket, now);
    }

    const active = this.db.getActiveOtp(email, now);
    if (!active) {
      this.db.addAudit({ actor: email, action: "otp_verify_failed", target: email, ip: clientIp, ok: false, detail: "expired_or_missing" });
      throw new PortalError("验证码不存在或已过期，请重新获取", 400, "otp_expired");
    }

    if (!this._verifyOtpHash(email, code, active.code_hash)) {
      const exhausted = this.db.incrementOtpAttempt(active.id, now, MAX_OTP_ATTEMPTS);
      this.db.addAudit({
        actor: email,
        action: "otp_verify_failed",
        target: email,
        ip: clientIp,
        ok: false,
        detail: exhausted ? "max_attempts_exhausted" : "wrong_code",
      });
      throw new PortalError(
        exhausted ? "验证码错误次数过多，已作废，请重新获取" : "验证码错误，请检查后重试",
        400,
        exhausted ? "otp_exhausted" : "otp_invalid",
      );
    }

    this.db.consumeOtp(active.id, now);
    const existingMember = this.db.getMemberByEmail(email) || this.db.getMemberByIdentity(email);
    const member = this.db.upsertMember({
      identityKey: email,
      email,
      displayName: local,
      authMethod: "email",
      isExternal: isExternalMember(existingMember, isExternal),
      lastLoginAt: now,
      now,
    });
    const session = this._issueSession({
      memberId: member.id,
      identityKey: member.identity_key,
      email: member.email,
      displayName: member.display_name || local,
      channel: "email",
      feishuOpenId: member.feishu_open_id || "",
      feishuUnionId: member.feishu_union_id || "",
      feishuTenantKey: member.feishu_tenant_key || "",
      feishuAvatar: member.feishu_avatar || "",
    });
    this.db.addAudit({ actor: email, action: "email_login", target: email, ip: clientIp, ok: true });
    return { member, session };
  }

  // --- Feishu OAuth Flow ---
  /**
   * Installs from before allowedTenantKeys was required go on working: with one tenant among the members, that is
   * the company's. With several, or none yet, the admin names it.
   */
  pinKnownFeishuTenant() {
    const { feishu } = this.cfg();
    if (!feishu.enabled || feishu.allowedTenantKeys.length > 0) return;
    const tenants = this.db.listFeishuTenants();
    if (tenants.length !== 1) return;
    this.configStore.update({ feishu: { allowedTenantKeys: tenants } });
    this.db.addAudit({ actor: "system", action: "feishu_tenant_pinned", target: tenants[0], ok: true });
  }

  /** Refuses a Feishu account outside the allowed tenants and email policy. Returns the email it may go by, or "". */
  _checkFeishuPolicy({ tenantKey, email }, cfg) {
    const allowedTenants = cfg.feishu.allowedTenantKeys || [];
    if (allowedTenants.length === 0) {
      throw new PortalError("管理员尚未配置允许登录的飞书租户（tenant_key），请联系管理员", 403, "feishu_tenant_unconfigured");
    }
    if (!allowedTenants.includes(tenantKey)) {
      throw new PortalError("仅限指定企业飞书租户成员登录", 403, "feishu_tenant_forbidden");
    }
    if (cfg.feishu.requireEmailDomain !== false) {
      if (!email) {
        throw new PortalError(
          "未从飞书获取到企业邮箱，请联系管理员在飞书应用开通 contact:user.email:readonly / contact:user.employee:readonly 权限",
          403,
          "feishu_email_missing",
        );
      }
      return checkEmailPolicy(email, cfg, { strictDomain: true }).email;
    }
    if (email && (cfg.registration.blockedEmails || []).includes(email)) {
      throw new PortalError("该邮箱已被限制注册，请联系管理员", 403, "email_blocked");
    }
    return email;
  }

  /**
   * Refuses a Feishu account whose email is another account's member: taking that member over would hand it the
   * member's keys. The same person under a new Feishu app has a new open_id but keeps their union_id.
   */
  _checkFeishuIdentity(user, email) {
    const byEmail = this.db.getMemberByEmail(email);
    if (!byEmail || byEmail.feishu_open_id === user.openId) return;
    const samePerson = Boolean(user.unionId) && byEmail.feishu_union_id === user.unionId;
    if (this.db.getMemberByFeishuOpenId(user.openId) || (byEmail.feishu_open_id && !samePerson)) {
      throw new PortalError("该邮箱已属于另一条成员记录，请联系管理员在成员台账中核实处理", 409, "feishu_identity_conflict");
    }
  }

  startFeishuOAuth({ redirectUri, clientIp = "" }) {
    const cfg = this.cfg();
    if (!cfg.feishu.enabled) {
      throw new PortalError("飞书 OAuth 登录通道未启用", 403, "feishu_channel_disabled");
    }
    if (!cfg.feishu.appId || !cfg.feishu.appSecret) {
      throw new PortalError("管理员尚未配置飞书 App ID / App Secret", 503, "feishu_unconfigured");
    }
    const now = Date.now();
    this.db.pruneExpired(now);
    const bucket = `feishu:start:${clientIp || "-"}`;
    if (this.db.countRate(bucket, now - OAUTH_STATE_TTL_MS) >= MAX_FEISHU_STARTS_PER_IP) {
      throw new PortalError("发起飞书登录过于频繁，请稍后再试", 429, "feishu_start_rate_limit");
    }
    this.db.recordRate(bucket, now);
    const state = randomBytes(24).toString("hex");
    const pkce = createPkcePair();
    const effectiveRedirect = cfg.feishu.redirectUri || redirectUri;
    if (!effectiveRedirect) {
      throw new PortalError("无法确定飞书 OAuth Redirect URI", 500, "feishu_redirect_missing");
    }
    this.db.saveOAuthState({
      stateHash: sha256Hex(state),
      codeVerifier: pkce.verifier,
      clientIp,
      now,
      expiresAt: now + OAUTH_STATE_TTL_MS,
    });
    const authorizeUrl = buildFeishuAuthorizeUrl({
      feishu: cfg.feishu,
      redirectUri: effectiveRedirect,
      state,
      codeChallenge: pkce.challenge,
      endpoints: this.feishuEndpoints,
    });
    return { state, authorizeUrl };
  }

  recordFeishuLoginFailure({ action = "feishu_login_failed", actor = "", target = "", detail, clientIp = "" }) {
    const now = Date.now();
    const bucket = `feishu:fail:${clientIp || "-"}`;
    if (this.db.countRate(bucket, now - 3600_000) >= MAX_FEISHU_FAILURE_AUDITS_PER_IP_HOUR) return;
    this.db.recordRate(bucket, now);
    this.db.addAudit({ actor: actor || "anonymous", action, target, ip: clientIp, ok: false, detail });
  }

  async handleFeishuCallback(params) {
    // Filled in as the sign-in goes, so a failure names who and which tenant.
    const who = { actor: "", target: "" };
    try {
      return await this._completeFeishuLogin(params, who);
    } catch (err) {
      const reason = err?.message || String(err);
      this.recordFeishuLoginFailure({
        ...who,
        action: DENIED_FEISHU_LOGINS.has(err?.code) ? "feishu_login_denied" : "feishu_login_failed",
        detail: typeof err?.code === "string" ? `${err.code}: ${reason}` : reason,
        clientIp: params.clientIp,
      });
      throw err;
    }
  }

  async _completeFeishuLogin({ code, state, cookieState, redirectUri, clientIp = "" }, who) {
    const cfg = this.cfg();
    if (!cfg.feishu.enabled) {
      throw new PortalError("飞书 OAuth 登录通道未启用", 403, "feishu_channel_disabled");
    }
    if (!code || !state) {
      throw new PortalError("缺少飞书授权参数 (code/state)", 400, "feishu_missing_params");
    }
    if (!cookieState || cookieState.length !== state.length) {
      throw new PortalError("登录状态校验失败，请返回门户重新发起飞书登录", 400, "feishu_state_cookie_mismatch");
    }
    if (!timingSafeEqual(Buffer.from(cookieState), Buffer.from(state))) {
      throw new PortalError("登录状态校验失败，请返回门户重新发起飞书登录", 400, "feishu_state_cookie_mismatch");
    }

    const now = Date.now();
    const saved = this.db.consumeOAuthState(sha256Hex(state), now);
    if (!saved) {
      throw new PortalError("飞书登录会话已过期或已使用，请重新登录", 400, "feishu_state_expired");
    }

    const effectiveRedirect = cfg.feishu.redirectUri || redirectUri;
    const tokenRes = await exchangeFeishuCode({
      feishu: cfg.feishu,
      code,
      redirectUri: effectiveRedirect,
      codeVerifier: saved.code_verifier,
      endpoints: this.feishuEndpoints,
      fetchImpl: this.fetchImpl,
    });

    const user = await fetchFeishuUserInfo({
      feishu: cfg.feishu,
      accessToken: tokenRes.accessToken,
      endpoints: this.feishuEndpoints,
      fetchImpl: this.fetchImpl,
    });

    who.actor = user.enterpriseEmail || user.email || user.openId;
    who.target = user.tenantKey;
    if (!user.openId) {
      throw new PortalError("飞书未返回有效的用户 open_id", 502, "feishu_missing_openid");
    }

    const verifiedEmail = this._checkFeishuPolicy(
      { tenantKey: user.tenantKey, email: user.enterpriseEmail || user.email },
      cfg,
    );
    this._checkFeishuIdentity(user, verifiedEmail);

    const identityKey = verifiedEmail || `feishu:${user.tenantKey || "default"}:${user.openId}`;
    const member = this.db.upsertMember({
      identityKey,
      email: verifiedEmail,
      displayName: user.name || user.enName || (verifiedEmail ? verifiedEmail.split("@")[0] : user.openId),
      authMethod: "feishu",
      isExternal: false,
      feishuOpenId: user.openId,
      feishuUnionId: user.unionId,
      feishuTenantKey: user.tenantKey,
      feishuAvatar: user.avatarUrl,
      lastLoginAt: now,
      now,
    });

    const session = this._issueSession({
      memberId: member.id,
      identityKey: member.identity_key,
      email: member.email,
      displayName: member.display_name,
      channel: "feishu",
      feishuOpenId: member.feishu_open_id || "",
      feishuUnionId: member.feishu_union_id || "",
      feishuTenantKey: member.feishu_tenant_key || "",
      feishuAvatar: member.feishu_avatar || "",
    });
    this.db.addAudit({
      actor: member.email || member.feishu_open_id,
      action: "feishu_login",
      target: member.identity_key,
      ip: clientIp,
      ok: true,
      detail: `tenant=${user.tenantKey || "-"}`,
    });
    return { member, session };
  }

  // --- Portal Member Session View ---
  async getMemberPortalState(session) {
    if (!session) return null;
    const cfg = this.cfg();
    const member = this.db.getMemberById(session.member_id);

    const dbKeys = member ? this.db.listMemberKeys(member.id) : [];
    let liveMap = new Map();
    let magpieError = "";
    if (dbKeys.length > 0) {
      try {
        const { keys } = await this.magpie.listGatewayKeys();
        liveMap = new Map(keys.map((k) => [k.id, k]));
      } catch (err) {
        console.error("[magpie-key-portal] reading key state failed:", err?.message || err);
        magpieError = "暂时无法读取网关 Key 状态";
      }
    }

    const mappedKeys = dbKeys.map((mk) => {
      const live = liveMap.get(mk.key_id) || null;
      return {
        id: mk.id,
        keyId: mk.key_id,
        label: mk.label || "",
        keyName: live?.name || mk.key_name || "",
        keyMasked: live?.masked || mk.key_masked || "",
        keyGroup: live?.group || mk.key_group || "",
        createdAt: mk.created_at || null,
        rotatedAt: mk.rotated_at || null,
        existsInMagpie: Boolean(live) || Boolean(magpieError),
        off: Boolean(live?.off),
        live: live
          ? {
              off: Boolean(live.off),
              quotas: Boolean(live.quotas),
              models: live.models || [],
              limit: live.limit || null,
              spend: live.spend || null,
              used: live.used || null,
            }
          : null,
      };
    });

    const primary = mappedKeys[0] || null;
    const liveKeyCount = mappedKeys.filter((k) => k.existsInMagpie).length;
    const maxKeys = this.effectiveMaxKeys(member, cfg);
    const memberBlocked = Boolean(member?.status === "disabled" || member?.status === "resigned");
    const allLiveOff = liveKeyCount > 0 && mappedKeys.filter((k) => k.existsInMagpie).every((k) => k.off);
    const effectiveDisabled = memberBlocked || allLiveOff;
    const keyMissingInMagpie = Boolean(dbKeys.length > 0 && liveKeyCount === 0 && !magpieError);
    const needsApproval = Boolean(
      (cfg.approvalRequired || member?.is_external) &&
        member?.status !== "approved" &&
        member?.status !== "active" &&
        liveKeyCount === 0,
    );
    const canCreateMore = Boolean(
      !memberBlocked &&
        member?.status !== "rejected" &&
        member?.status !== "pending_approval" &&
        liveKeyCount < maxKeys,
    );
    // Shown beside the claim button: for colleagues yet to claim, not for an outside address awaiting approval
    const templateSummary =
      member && !member.is_external && !memberBlocked && dbKeys.length === 0 ? await this._templateSummary() : null;

    return {
      templateSummary,
      authenticated: true,
      user: {
        identityKey: member?.identity_key || session.identity_key,
        email: member?.email || session.email || "",
        displayName: member?.display_name || session.display_name || "",
        avatarUrl: member?.feishu_avatar || session.feishu_avatar || "",
        channel: session.channel,
        isExternal: Boolean(member?.is_external),
        authMethods: String(member?.auth_methods || session.channel)
          .split(",")
          .filter(Boolean),
      },
      member: member
        ? {
            id: member.id,
            status: memberBlocked
              ? (member.status === "resigned" ? "resigned" : "disabled")
              : keyMissingInMagpie
                ? "orphan"
                : member.status,
            isExternal: Boolean(member.is_external),
            maxKeys,
            liveKeyCount,
            approvedGroup: member.approved_group || "",
            needsApproval,
            canCreateMore,
            keys: mappedKeys,
            // Backward-compatible primary key fields
            keyId: primary?.keyId || "",
            keyName: primary?.keyName || "",
            keyMasked: primary?.keyMasked || "",
            keyGroup: primary?.keyGroup || "",
            claimedAt: member.claimed_at || primary?.createdAt || null,
            rotatedAt: primary?.rotatedAt || member.rotated_at || null,
            disabled: effectiveDisabled,
            keyMissingInMagpie,
            live: primary?.live || null,
          }
        : null,
      magpieError,
    };
  }

  // --- Self-Service Claim & Rotate ---
  async claimKey(session, optsOrIp = "") {
    const opts = typeof optsOrIp === "string" ? { clientIp: optsOrIp, label: "" } : (optsOrIp || {});
    const clientIp = opts.clientIp || "";
    const cleanLabel = sanitizeKeyLabel(opts.label || "");

    return this.withLock(this._requireMember(session).id, async () => {
      const cfg = this.cfg();
      let member = this._requireMember(session);

      if (member.status === "disabled" || member.status === "resigned") {
        throw new PortalError("您的账号已被停用，无法领取 Key，请联系管理员", 403, "member_disabled");
      }
      if (member.status === "rejected") {
        throw new PortalError("您的领取申请未通过，请联系管理员", 403, "member_rejected");
      }

      const dbKeys = this.db.listMemberKeys(member.id);
      const { keys: liveAll } = await this.magpie.listGatewayKeys();
      const liveSet = new Set(liveAll.map((k) => k.id));
      const liveMemberKeys = dbKeys.filter((mk) => liveSet.has(mk.key_id));

      const needsApproval = Boolean(cfg.approvalRequired || member.is_external);
      if (needsApproval && member.status !== "approved" && member.status !== "active" && liveMemberKeys.length === 0) {
        if (member.status !== "pending_approval") {
          member = this.db.updateMember(member.id, { status: "pending_approval" });
          this.db.addAudit({
            actor: member.email || member.identity_key,
            action: "key_approval_requested",
            target: member.identity_key,
            ip: clientIp,
            ok: true,
            detail: member.is_external ? "external=1" : "global_approval=1",
          });
        }
        return { pendingApproval: true, member };
      }

      const limit = this.effectiveMaxKeys(member, cfg);
      if (liveMemberKeys.length >= limit) {
        if (limit === 1) {
          throw new PortalError("您已领取过网关 Key，如需新密钥请使用「重新生成 Key」", 409, "already_claimed");
        }
        throw new PortalError(
          `您已达到个人网关 Key 上限（${liveMemberKeys.length}/${limit}），如需更多请联系管理员调高配额`,
          409,
          "key_limit_reached",
        );
      }

      const sequence = liveMemberKeys.length > 0 && !cleanLabel ? liveMemberKeys.length + 1 : 0;
      return this._mintKeyForMember(member, {
        actor: member.email || member.identity_key,
        ip: clientIp,
        label: cleanLabel,
        sequence,
      });
    });
  }

  async _mintKeyForMember(member, { actor, ip = "", groupOverride = "", label = "", sequence = 0 }) {
    const cfg = this.cfg();
    const targetGroup = (groupOverride || member.approved_group || cfg.defaultGroup || "").trim();
    if (!targetGroup) {
      throw new PortalError("管理员尚未配置默认模板分组，暂无法发放 Key（安全兜底拒绝）", 503, "default_group_missing");
    }

    // FAIL-CLOSED: verify the target Key Group exists and has at least one valid template/member key!
    const { keys, accountGroups } = await this.magpie.listGatewayKeys();
    const groups = this.magpie.summarizeGroups(keys, accountGroups);
    const validGroup = groups.find((g) => g.name === targetGroup);
    if (!validGroup) {
      throw new PortalError(
        `目标模板分组「${targetGroup}」不存在或已清空，已中止发放以防产生无限制 Key`,
        503,
        "default_group_invalid",
      );
    }

    const cleanLabel = sanitizeKeyLabel(label);
    const keyName = formatKeyName(cfg.keyNameTemplate, {
      name: member.display_name,
      email: member.email,
      openId: member.feishu_open_id,
      label: cleanLabel,
      sequence,
    });

    const { key, secret } = await this.magpie.addKey({ name: keyName, group: targetGroup });
    const now = Date.now();
    this.db.addMemberKey({
      memberId: member.id,
      keyId: key.id,
      label: cleanLabel,
      keyName: key.name,
      keyMasked: key.masked || "",
      keyGroup: key.group || targetGroup,
      createdAt: now,
    });
    const updated = this.db.updateMember(member.id, {
      status: "active",
      claimed_at: member.claimed_at || now,
    });

    this.db.addAudit({
      actor,
      action: "key_claimed",
      target: member.identity_key,
      ip,
      ok: true,
      detail: `keyId=${key.id} group=${targetGroup}${cleanLabel ? ` label=${cleanLabel}` : ""}`,
    });

    return {
      pendingApproval: false,
      secret,
      key: {
        id: key.id,
        name: key.name,
        label: cleanLabel,
        masked: key.masked || "",
        group: key.group || targetGroup,
      },
      member: updated,
    };
  }

  async rotateOwnKey(session, optsOrIp = "") {
    const opts = typeof optsOrIp === "string" ? { clientIp: optsOrIp, keyId: "" } : (optsOrIp || {});
    const clientIp = opts.clientIp || "";
    const requestedKeyId = String(opts.keyId || "").trim();
    const cfg = this.cfg();
    if (cfg.allowSelfRotate === false) {
      throw new PortalError("管理员已关闭自助重置 Key，请联系管理员处理", 403, "self_rotate_disabled");
    }
    return this.withLock(this._requireMember(session).id, async () => {
      const member = this._requireMember(session);
      const memberKeys = this.db.listMemberKeys(member.id);
      if (memberKeys.length === 0) {
        throw new PortalError("尚未领取网关 Key，请先领取", 404, "key_not_claimed");
      }
      if (member.status === "disabled" || member.status === "resigned" || member.status === "rejected") {
        throw new PortalError("您的账号已被停用或未获批准，无法自助重置，请联系管理员", 403, "member_disabled");
      }

      const targetKey = requestedKeyId
        ? memberKeys.find((k) => k.key_id === requestedKeyId)
        : memberKeys.length === 1
          ? memberKeys[0]
          : null;
      if (!targetKey) {
        throw new PortalError(
          requestedKeyId ? "未找到属于您的该网关 Key" : "您名下有多把 Key，请指定要重置的那一把",
          requestedKeyId ? 404 : 400,
          requestedKeyId ? "key_not_owned" : "key_id_required",
        );
      }

      // Verify in Magpie that the key exists and is not disabled by admin
      const { keys } = await this.magpie.listGatewayKeys();
      const live = keys.find((k) => k.id === targetKey.key_id);
      if (!live) {
        throw new PortalError("原网关 Key 在 Magpie 中已被删除，请联系管理员处理", 404, "key_deleted_in_magpie");
      }
      if (live.off) {
        throw new PortalError("该网关 Key 当前已被管理员停用，无法自助重置", 403, "key_disabled_in_magpie");
      }

      const { key, secret } = await this.magpie.rotateKey(targetKey.key_id);
      const now = Date.now();
      this.db.updateMemberKey(targetKey.key_id, {
        key_name: key?.name || targetKey.key_name,
        key_masked: key?.masked || targetKey.key_masked,
        key_group: key?.group || targetKey.key_group,
        rotated_at: now,
      });
      const updated = this.db.updateMember(member.id, { rotated_at: now });
      this.db.addAudit({
        actor: member.email || member.identity_key,
        action: "key_rotated",
        target: member.identity_key,
        ip: clientIp,
        ok: true,
        detail: `keyId=${targetKey.key_id}`,
      });
      return {
        secret,
        key: {
          id: targetKey.key_id,
          name: key?.name || targetKey.key_name,
          label: targetKey.label || "",
          masked: key?.masked || targetKey.key_masked,
          group: key?.group || targetKey.key_group,
        },
        member: updated,
      };
    });
  }

  // --- Admin Operations ---
  // Those that change a member's status or keys take the member's lock, as claiming and rotating do: a key being
  // minted when the member is blocked is finished first, then turned off with the rest.

  /**
   * Turns each of a member's keys on or off in Magpie, trying all of them. A key Magpie no longer has needs neither.
   * One that failed to turn off stays marked, for retryPendingKeyDisables.
   */
  async _setMemberKeysEnabled(memberKeys, enabled) {
    for (const mk of memberKeys) this.db.updateMemberKey(mk.key_id, { off_pending: enabled ? 0 : 1 });
    const changed = [];
    let failed = [];
    for (const { key_id: keyId } of memberKeys) {
      try {
        await this.magpie.setKeyEnabled(keyId, enabled);
        changed.push(keyId);
      } catch (err) {
        failed.push({ keyId, error: err?.message || String(err) });
      }
    }
    if (failed.length > 0) {
      const live = await this._liveKeyIds().catch(() => null);
      if (live) failed = failed.filter((f) => live.has(f.keyId));
    }
    if (!enabled) {
      const stillOn = new Set(failed.map((f) => f.keyId));
      for (const mk of memberKeys) {
        if (!stillOn.has(mk.key_id)) this.db.updateMemberKey(mk.key_id, { off_pending: 0 });
      }
    }
    return { changed, failed };
  }

  /** Magpie answers 400 for a key it doesn't have, as for any other refusal: only its list tells a key is gone. */
  async _liveKeyIds() {
    const { keys } = await this.magpie.listGatewayKeys();
    return new Set(keys.map((k) => k.id));
  }

  async _removeMagpieKey(keyId) {
    try {
      await this.magpie.removeKey(keyId);
    } catch (err) {
      if ((await this._liveKeyIds()).has(keyId)) throw err;
    }
  }

  async retryPendingKeyDisables() {
    for (const memberId of this.db.listMembersWithPendingOff()) {
      await this.withLock(memberId, async () => {
        const pending = this.db.listMemberKeys(memberId).filter((mk) => mk.off_pending);
        if (pending.length === 0) return;
        const { changed } = await this._setMemberKeysEnabled(pending, false);
        if (changed.length === 0) return;
        this.db.addAudit({
          actor: "system",
          action: "pending_keys_disabled",
          target: this.db.getMemberById(memberId).identity_key,
          ok: true,
          detail: `keys=${changed.join(",")}`,
        });
      });
    }
  }

  async adminListMembers() {
    const cfg = this.cfg();
    const members = this.db.listMembers();
    const allKeys = this.db.listAllMemberKeys();
    const keysByMember = new Map();
    for (const mk of allKeys) {
      let arr = keysByMember.get(mk.member_id);
      if (!arr) {
        arr = [];
        keysByMember.set(mk.member_id, arr);
      }
      arr.push(mk);
    }

    let liveMap = new Map();
    let magpieError = "";
    try {
      const { keys } = await this.magpie.listGatewayKeys();
      liveMap = new Map(keys.map((k) => [k.id, k]));
    } catch (err) {
      magpieError = err?.message || "无法连接 Magpie";
    }

    return {
      magpieError,
      members: members.map((m) => {
        const mKeys = (keysByMember.get(m.id) || []).map((mk) => {
          const live = liveMap.get(mk.key_id) || null;
          return {
            id: mk.id,
            keyId: mk.key_id,
            label: mk.label || "",
            keyName: live?.name || mk.key_name || "",
            keyMasked: live?.masked || mk.key_masked || "",
            keyGroup: live?.group || mk.key_group || "",
            createdAt: mk.created_at,
            rotatedAt: mk.rotated_at,
            live: live
              ? {
                  exists: true,
                  off: Boolean(live.off),
                  group: live.group || "",
                  quotas: Boolean(live.quotas),
                  spend: live.spend || null,
                  used: live.used || null,
                }
              : { exists: false, off: false },
          };
        });
        const primary = mKeys[0] || null;
        let todayCost = 0;
        let monthCost = 0;
        let hasSpend = false;
        for (const k of mKeys) {
          if (k.live?.spend) {
            hasSpend = true;
            todayCost += spendCostOf(k.live.spend.today ?? k.live.spend.day);
            monthCost += spendCostOf(k.live.spend.month);
          }
        }
        return {
          id: m.id,
          identityKey: m.identity_key,
          email: m.email,
          displayName: m.display_name,
          authMethods: String(m.auth_methods || "").split(",").filter(Boolean),
          isExternal: Boolean(m.is_external),
          maxKeys: m.max_keys !== null && m.max_keys !== undefined ? Number(m.max_keys) : null,
          effectiveMaxKeys: this.effectiveMaxKeys(m, cfg),
          approvedGroup: m.approved_group || "",
          feishuOpenId: m.feishu_open_id || "",
          feishuTenantKey: m.feishu_tenant_key || "",
          feishuStatus: m.feishu_status || "",
          keys: mKeys,
          totalSpend: hasSpend ? { todayCost, monthCost } : null,
          // Backward-compatible primary key fields
          keyId: primary?.keyId || "",
          keyName: primary?.keyName || "",
          keyMasked: primary?.keyMasked || "",
          keyGroup: primary?.keyGroup || "",
          status: m.status,
          note: m.note || "",
          createdAt: m.created_at,
          updatedAt: m.updated_at,
          claimedAt: m.claimed_at,
          rotatedAt: primary?.rotatedAt || m.rotated_at,
          lastLoginAt: m.last_login_at,
          live: primary?.live || { exists: false, off: false },
        };
      }),
    };
  }

  async adminApproveMember(memberId, opts) {
    return this.withLock(memberId, () => this._approveMember(memberId, opts));
  }

  async _approveMember(memberId, { group = "", maxKeys, mintNow = false } = {}) {
    const cfg = this.cfg();
    const member = this.db.getMemberById(memberId);
    if (!member) throw new PortalError("成员不存在", 404, "member_not_found");

    const targetGroup = String(group || member.approved_group || cfg.defaultGroup || "").trim();
    if (!targetGroup) {
      throw new PortalError("请选择审批通过后分配的模板分组（或先配置默认分组）", 400, "group_required");
    }
    const { keys, accountGroups } = await this.magpie.listGatewayKeys();
    const groups = this.magpie.summarizeGroups(keys, accountGroups);
    if (!groups.find((g) => g.name === targetGroup)) {
      throw new PortalError(`所选分组「${targetGroup}」在 Magpie 中不存在`, 404, "group_not_found");
    }

    const patch = {
      status: "approved",
      approved_group: targetGroup,
    };
    if (maxKeys !== undefined) {
      const n = Number(maxKeys);
      patch.max_keys = Number.isFinite(n) && n >= 1 ? Math.min(50, Math.round(n)) : null;
    }
    const updated = this.db.updateMember(member.id, patch);

    if (mintNow) {
      const existingKeys = this.db.listMemberKeys(member.id);
      const minted = await this._mintKeyForMember(updated, {
        actor: "admin",
        groupOverride: targetGroup,
        sequence: existingKeys.length > 0 ? existingKeys.length + 1 : 0,
      });
      this.db.addAudit({
        actor: "admin",
        action: "member_approved",
        target: member.identity_key,
        ok: true,
        detail: `group=${targetGroup} mintNow=true`,
      });
      return minted;
    }

    this.db.addAudit({
      actor: "admin",
      action: "member_approved",
      target: member.identity_key,
      ok: true,
      detail: `group=${targetGroup} mintNow=false`,
    });
    return { member: updated };
  }

  async adminUpdateMemberQuota(memberId, { maxKeys, approvedGroup } = {}) {
    const member = this.db.getMemberById(memberId);
    if (!member) throw new PortalError("成员不存在", 404, "member_not_found");
    const patch = {};
    if (maxKeys !== undefined) {
      if (maxKeys === null || maxKeys === "" || Number(maxKeys) === 0) {
        patch.max_keys = null;
      } else {
        const n = Number(maxKeys);
        if (!Number.isFinite(n) || n < 1 || n > 50) {
          throw new PortalError("个人 Key 上限须为 1–50 之间的整数（留空或 0 表示跟随全局默认）", 400, "invalid_max_keys");
        }
        patch.max_keys = Math.round(n);
      }
    }
    if (approvedGroup !== undefined) {
      const g = String(approvedGroup || "").trim();
      if (g) {
        const { keys, accountGroups } = await this.magpie.listGatewayKeys();
        const groups = this.magpie.summarizeGroups(keys, accountGroups);
        if (!groups.find((x) => x.name === g)) {
          throw new PortalError(`分组「${g}」在 Magpie 中不存在`, 404, "group_not_found");
        }
      }
      patch.approved_group = g;
    }
    const updated = this.db.updateMember(member.id, patch);
    this.db.addAudit({
      actor: "admin",
      action: "admin_member_quota_updated",
      target: member.identity_key,
      ok: true,
      detail: `maxKeys=${updated.max_keys ?? "default"} group=${updated.approved_group || "default"}`,
    });
    return { member: updated };
  }

  async adminRejectMember(memberId) {
    return this.withLock(memberId, async () => {
      const member = this.db.getMemberById(memberId);
      if (!member) throw new PortalError("成员不存在", 404, "member_not_found");
      const updated = this.db.updateMember(member.id, { status: "rejected" });
      this.db.addAudit({ actor: "admin", action: "member_rejected", target: member.identity_key, ok: true });
      return { member: updated };
    });
  }

  async adminToggleMember(memberId, enabled, { keyId = "" } = {}) {
    return this.withLock(memberId, async () => {
      const member = this.db.getMemberById(memberId);
      if (!member) throw new PortalError("成员不存在", 404, "member_not_found");
      const memberKeys = this.db.listMemberKeys(member.id);
      const targets = keyId ? memberKeys.filter((k) => k.key_id === keyId) : memberKeys;
      if (keyId && targets.length === 0) throw new PortalError("该成员未绑定此网关 Key", 404, "key_not_bound");

      // Blocked before any key is touched, so that a failure below leaves the member blocked, not let in
      if (!keyId && !enabled) this.db.updateMember(member.id, { status: "disabled" });
      const { failed } = await this._setMemberKeysEnabled(targets, enabled);
      this.db.addAudit({
        actor: "admin",
        action: enabled ? "admin_key_enabled" : "admin_key_disabled",
        target: member.identity_key,
        ok: failed.length === 0,
        detail:
          `keys=${targets.map((k) => k.key_id).join(",") || "-"}` +
          (failed.length > 0 ? ` failed=${failed.map((f) => `${f.keyId}(${f.error})`).join(",")}` : ""),
      });
      if (failed.length > 0) {
        throw new PortalError(
          `${failed.length} 把 Key ${enabled ? "启用失败，请重试" : "停用失败，目前仍可使用，系统会每分钟自动重试"}：${failed[0].error}`,
          502,
          "member_keys_update_failed",
        );
      }
      if (!keyId && enabled) {
        this.db.updateMember(member.id, { status: memberKeys.length > 0 ? "active" : "unclaimed" });
      }
      return { member: this.db.getMemberById(member.id) };
    });
  }

  async adminChangeMemberGroup(memberId, group, opts) {
    return this.withLock(memberId, () => this._changeMemberGroup(memberId, group, opts));
  }

  async _changeMemberGroup(memberId, group, { keyId = "" } = {}) {
    const member = this.db.getMemberById(memberId);
    if (!member) throw new PortalError("成员不存在", 404, "member_not_found");
    const memberKeys = this.db.listMemberKeys(member.id);
    if (memberKeys.length === 0) throw new PortalError("成员未绑定网关 Key", 404, "key_not_bound");

    const targets = keyId ? memberKeys.filter((k) => k.key_id === keyId) : memberKeys;
    if (targets.length === 0) throw new PortalError("该成员未绑定此网关 Key", 404, "key_not_bound");

    for (const mk of targets) {
      await this.magpie.setKeyGroup(mk.key_id, group || "");
      this.db.updateMemberKey(mk.key_id, { key_group: group || "" });
    }
    const updated = this.db.getMemberById(member.id);
    this.db.addAudit({
      actor: "admin",
      action: "admin_key_group_changed",
      target: member.identity_key,
      ok: true,
      detail: `keyId=${targets.map((k) => k.key_id).join(",")} group=${group || "(none)"}`,
    });
    return { member: updated };
  }

  async adminRotateMemberKey(memberId, opts) {
    return this.withLock(memberId, () => this._rotateMemberKey(memberId, opts));
  }

  async _rotateMemberKey(memberId, { keyId = "" } = {}) {
    const member = this.db.getMemberById(memberId);
    if (!member) throw new PortalError("成员不存在", 404, "member_not_found");
    const memberKeys = this.db.listMemberKeys(member.id);
    const target = keyId ? memberKeys.find((k) => k.key_id === keyId) : memberKeys[0];
    if (!target) throw new PortalError("成员未绑定目标网关 Key", 404, "key_not_bound");

    const { key, secret } = await this.magpie.rotateKey(target.key_id);
    const now = Date.now();
    this.db.updateMemberKey(target.key_id, {
      key_name: key?.name || target.key_name,
      key_masked: key?.masked || target.key_masked,
      key_group: key?.group || target.key_group,
      rotated_at: now,
    });
    const updated = this.db.updateMember(member.id, { rotated_at: now });
    this.db.addAudit({
      actor: "admin",
      action: "admin_key_rotated",
      target: member.identity_key,
      ok: true,
      detail: `keyId=${target.key_id}`,
    });
    return { secret, keyId: target.key_id, keyName: key?.name || target.key_name, member: updated };
  }

  async adminBindExistingKey({
    memberId = null,
    email: rawEmail = "",
    displayName = "",
    keyId,
    label = "",
    feishuOpenId = "",
    feishuTenantKey = "",
  }) {
    const cfg = this.cfg();
    if (!keyId) throw new PortalError("请选择要关联的现有网关 Key", 400, "missing_key_id");

    let targetMember = memberId ? this.db.getMemberById(Number(memberId)) : null;
    if (memberId && !targetMember) {
      throw new PortalError("所选成员不存在", 404, "member_not_found");
    }

    const cleanOpenId = String(feishuOpenId || "").trim();
    const cleanTenantKey = String(feishuTenantKey || "").trim();
    let email = "";
    let local = "";
    let domain = "";
    if (!targetMember) {
      if (String(rawEmail || "").trim()) {
        ({ email, local, domain } = normalizeAndValidateEmail(rawEmail, {
          rejectPlusAlias: cfg.registration?.rejectPlusAlias !== false,
        }));
      } else if (!cleanOpenId) {
        throw new PortalError("请输入有效的企业邮箱地址，或选择已有成员", 400, "invalid_email");
      }
    }
    const allowedDomains = cfg.registration?.allowedDomains || [];
    const extraAllowed = new Set(cfg.registration?.extraAllowedEmails || []);
    const computedExternal = Boolean(
      email && !cleanOpenId && allowedDomains.length > 0 && !allowedDomains.includes(domain) && !extraAllowed.has(email),
    );

    const { keys } = await this.magpie.listGatewayKeys();
    const targetKey = keys.find((k) => k.id === keyId);
    if (!targetKey) throw new PortalError("所选网关 Key 在 Magpie 中不存在", 404, "key_not_found");
    if (targetKey.lan || targetKey.admin || targetKey.readOnly || targetKey.browser) {
      throw new PortalError("不能将共享默认 Key、管理 Key、只读 Key 或浏览器插件 Key 关联给普通成员", 400, "special_key_forbidden");
    }

    const now = Date.now();
    // Read again: the member may have been blocked while Magpie was asked
    if (targetMember) {
      targetMember = this.db.getMemberById(targetMember.id);
      if (!targetMember) throw new PortalError("所选成员不存在", 404, "member_not_found");
    }
    if (!targetMember) {
      const identityKey = email || `feishu:${cleanTenantKey || "default"}:${cleanOpenId}`;
      const existingHolder = this.db.getMemberByKeyId(keyId);
      if (
        existingHolder &&
        existingHolder.identity_key !== identityKey &&
        (!cleanOpenId || existingHolder.feishu_open_id !== cleanOpenId)
      ) {
        throw new PortalError(`该网关 Key 已关联给 ${existingHolder.email || existingHolder.identity_key}`, 409, "key_already_bound");
      }
      targetMember = this.db.upsertMember({
        identityKey,
        email,
        displayName: displayName.trim() || targetKey.name || local || cleanOpenId,
        authMethod: "admin_bind",
        feishuOpenId: cleanOpenId || null,
        feishuTenantKey: cleanTenantKey || null,
        isExternal: computedExternal,
        now,
      });
    } else {
      const existingHolder = this.db.getMemberByKeyId(keyId);
      if (existingHolder && existingHolder.id !== targetMember.id) {
        throw new PortalError(`该网关 Key 已关联给 ${existingHolder.email || existingHolder.identity_key}`, 409, "key_already_bound");
      }
    }

    this.db.addMemberKey({
      memberId: targetMember.id,
      keyId: targetKey.id,
      label: sanitizeKeyLabel(label),
      keyName: targetKey.name || "",
      keyMasked: targetKey.masked || "",
      keyGroup: targetKey.group || "",
      createdAt: now,
    });
    const nextStatus =
      targetMember.status === "disabled" || targetMember.status === "resigned"
        ? targetMember.status
        : targetKey.off && this.db.listMemberKeys(targetMember.id).length === 1
          ? "disabled"
          : "active";
    targetMember = this.db.updateMember(targetMember.id, {
      status: nextStatus,
      claimed_at: targetMember.claimed_at || now,
    });

    this.db.addAudit({
      actor: "admin",
      action: "admin_key_bound",
      target: targetMember.identity_key,
      ok: true,
      detail: `keyId=${targetKey.id} name=${targetKey.name}`,
    });
    return { member: targetMember };
  }

  async adminRemoveMemberKey(memberId, keyId, opts) {
    return this.withLock(memberId, () => this._removeMemberKey(memberId, keyId, opts));
  }

  async _removeMemberKey(memberId, keyId, { deleteMagpieKey = false } = {}) {
    const member = this.db.getMemberById(memberId);
    if (!member) throw new PortalError("成员不存在", 404, "member_not_found");
    const mk = this.db.getMemberKeyByKeyId(keyId);
    if (!mk || mk.member_id !== member.id) {
      throw new PortalError("该成员未绑定此网关 Key", 404, "key_not_bound");
    }
    if (deleteMagpieKey) await this._removeMagpieKey(keyId);
    this.db.removeMemberKey(keyId);
    const remaining = this.db.listMemberKeys(member.id);
    if (remaining.length === 0 && member.status === "active") {
      this.db.updateMember(member.id, { status: "unclaimed" });
    }
    this.db.addAudit({
      actor: "admin",
      action: deleteMagpieKey ? "admin_key_deleted" : "admin_key_unbound",
      target: member.identity_key,
      ok: true,
      detail: `keyId=${keyId}`,
    });
    return { ok: true, remainingKeys: remaining.length };
  }

  async adminRemoveMember(memberId, opts) {
    return this.withLock(memberId, () => this._removeMember(memberId, opts));
  }

  async _removeMember(memberId, { deleteMagpieKey = false } = {}) {
    const member = this.db.getMemberById(memberId);
    if (!member) throw new PortalError("成员不存在", 404, "member_not_found");
    const memberKeys = this.db.listMemberKeys(member.id);
    if (deleteMagpieKey) {
      for (const mk of memberKeys) await this._removeMagpieKey(mk.key_id);
    }
    this.db.deleteMember(member.id);
    this.db.addAudit({
      actor: "admin",
      action: deleteMagpieKey ? "admin_member_and_key_deleted" : "admin_member_unbound",
      target: member.identity_key,
      ok: true,
      detail: `keys=${memberKeys.map((k) => k.key_id).join(",") || "-"}`,
    });
    return { ok: true };
  }

  async adminSyncFeishuOffboarding({ disableResigned } = {}) {
    const cfg = this.cfg();
    const shouldDisable = disableResigned !== undefined ? Boolean(disableResigned) : Boolean(cfg.feishu.autoDisableOnResign);
    const { tenantAccessToken } = await fetchFeishuTenantToken({
      feishu: cfg.feishu,
      endpoints: this.feishuEndpoints,
      fetchImpl: this.fetchImpl,
    });

    const members = this.db.listMembers().filter((m) => m.feishu_open_id);
    const results = [];
    for (const m of members) {
      const check = await fetchFeishuContactStatus({
        feishu: cfg.feishu,
        tenantAccessToken,
        openId: m.feishu_open_id,
        endpoints: this.feishuEndpoints,
        fetchImpl: this.fetchImpl,
      });
      if (!check.ok) {
        results.push({
          memberId: m.id,
          email: m.email,
          displayName: m.display_name,
          state: check.state,
          message: check.message,
          disabledKey: false,
          disabledCount: 0,
          disabledKeyIds: [],
        });
        continue;
      }

      let disabledKeyIds = [];
      let failedKeyIds = [];
      if (check.resigned) {
        await this.withLock(m.id, async () => {
          this.db.updateMember(m.id, { feishu_status: check.state, ...(shouldDisable && { status: "resigned" }) });
          if (!shouldDisable) return;
          const { changed, failed } = await this._setMemberKeysEnabled(this.db.listMemberKeys(m.id), false);
          disabledKeyIds = changed;
          failedKeyIds = failed.map((f) => f.keyId);
        });
        this.db.addAudit({
          actor: "feishu-sync",
          action:
            failedKeyIds.length > 0
              ? "feishu_resign_disable_failed"
              : disabledKeyIds.length > 0
                ? "feishu_resign_disabled"
                : "feishu_resign_detected",
          target: m.identity_key,
          ok: failedKeyIds.length === 0,
          detail:
            `state=${check.state} disabledKeys=${disabledKeyIds.join(",") || "-"}` +
            (failedKeyIds.length > 0 ? ` failedKeys=${failedKeyIds.join(",")}` : ""),
        });
      } else {
        this.db.updateMember(m.id, { feishu_status: check.state });
      }
      results.push({
        memberId: m.id,
        email: m.email,
        displayName: m.display_name,
        state: check.state,
        resigned: Boolean(check.resigned),
        disabledKey: disabledKeyIds.length > 0,
        disabledCount: disabledKeyIds.length,
        disabledKeyIds,
        failedKeyIds,
      });
    }
    return { checked: members.length, results };
  }

  // --- Member Unified Hub Overview & Degradation Alert Subscriptions ---
  _resolveSessionMember(session) {
    const member = this._requireMember(session);
    if (member.status === "disabled" || member.status === "resigned" || member.status === "rejected") {
      throw new PortalError("当前账号已被停用或未获批准，无法查看总览或订阅告警", 403, "member_blocked");
    }
    return member;
  }

  async _resolveMemberLiveKeys(member) {
    const dbKeys = this.db.listMemberKeys(member.id);
    if (!dbKeys.length) return { liveKeys: [], accountGroups: [] };
    const { keys, accountGroups } = await this.magpie.listGatewayKeys();
    const byId = new Map(keys.map((k) => [k.id, k]));
    const liveKeys = dbKeys.map((mk) => byId.get(mk.key_id)).filter(Boolean);
    return { liveKeys, accountGroups };
  }

  _requireHub() {
    if (!this.hubService || this.cfg().hub?.enabled === false) {
      throw new PortalError("远端总览服务未启用", 503, "hub_disabled");
    }
  }

  async getMemberHubOverview(session) {
    this._requireHub();
    const member = this._resolveSessionMember(session);
    const { liveKeys, accountGroups } = await this._resolveMemberLiveKeys(member);
    return this.hubService.getOverviewForMember(member, liveKeys, accountGroups);
  }

  async getMemberPelicanArtwork(session, modelId, versionId = "") {
    this._requireHub();
    const member = this._resolveSessionMember(session);
    const { liveKeys, accountGroups } = await this._resolveMemberLiveKeys(member);
    return this.hubService.getPelicanArtworkForMember(member, liveKeys, accountGroups, modelId, versionId);
  }

  /** The models a member may pick to be told about: those their keys may use. None when Magpie can't say. */
  async _subscribableModels(member) {
    if (!this.hubService) return [];
    try {
      const { liveKeys, accountGroups } = await this._resolveMemberLiveKeys(member);
      return await this.hubService.modelIdsForMember(liveKeys, accountGroups);
    } catch (err) {
      console.error("[magpie-key-portal] listing a member's models failed:", err?.message || err);
      return [];
    }
  }

  async getMemberSubscription(session, availableModels = null) {
    const cfg = this.cfg();
    const member = this._resolveSessionMember(session);
    const row = this.db.getAlertSubscription(member.id);
    let models = [];
    if (row?.models_json) {
      try { models = JSON.parse(row.models_json); } catch { models = []; }
    }
    const emailReady = Boolean(cfg.email?.enabled && cfg.email?.smtp?.host && (cfg.email?.smtp?.fromAddress || cfg.email?.smtp?.user));
    return {
      allowMemberSubscribe: Boolean(cfg.monitor?.allowMemberSubscribe !== false),
      emailReady,
      email: member.email || "",
      enabled: Boolean(row?.enabled),
      models: Array.isArray(models) ? models : [],
      // Those picked before stay to pick: a provider turned off lists its models no more
      availableModels: [...new Set([...(availableModels || (await this._subscribableModels(member))), ...models])],
      notifyFingerprint: row ? Boolean(row.notify_fingerprint) : true,
      notifyPelican: row ? Boolean(row.notify_pelican) : false,
      notifyRecovery: row ? Boolean(row.notify_recovery) : true,
      notifySwitch: row ? Boolean(row.notify_switch) : true,
      updatedAt: row?.updated_at || null,
    };
  }

  async saveMemberSubscription(session, payload = {}, clientIp = "") {
    const cfg = this.cfg();
    if (cfg.monitor?.allowMemberSubscribe === false) {
      throw new PortalError("管理员当前未开启成员自助订阅功能", 403, "member_subscribe_disabled");
    }
    const member = this._resolveSessionMember(session);
    const enabled = Boolean(payload.enabled);
    if (enabled && !member.email) {
      throw new PortalError("当前账号未绑定邮箱，无法接收邮件提醒", 400, "member_email_missing");
    }
    let models = Array.isArray(payload.models)
      ? [...new Set(payload.models.map((m) => String(m || "").trim()).filter(Boolean))].slice(0, 100)
      : [];

    // Ensure any specifically chosen models are within the member's permitted scope
    const { availableModels } = await this.getMemberSubscription(session);
    if (availableModels.length > 0) {
      const allowed = new Set(availableModels);
      models = models.filter((m) => allowed.has(m));
    }

    this.db.upsertAlertSubscription({
      memberId: member.id,
      enabled,
      models,
      notifyFingerprint: payload.notifyFingerprint !== false,
      notifyPelican: Boolean(payload.notifyPelican),
      notifyRecovery: payload.notifyRecovery !== false,
      notifySwitch: payload.notifySwitch !== false,
    });
    this.db.addAudit({
      actor: member.email || member.identity_key,
      action: "member_alert_subscription_updated",
      target: member.identity_key,
      ip: clientIp,
      ok: true,
      detail: `enabled=${enabled} models=${models.length || "all"}`,
    });
    return this.getMemberSubscription(session, availableModels);
  }
}
