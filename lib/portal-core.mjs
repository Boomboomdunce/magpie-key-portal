import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import {
  buildFeishuAuthorizeUrl,
  createPkcePair,
  exchangeFeishuCode,
  fetchFeishuContactStatus,
  fetchFeishuTenantToken,
  fetchFeishuUserInfo,
} from "./feishu.mjs";
import { MagpieAdminClient, MagpieAdminError } from "./magpie-api.mjs";
import { buildOtpEmail, sendSmtpMail } from "./smtp.mjs";

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const MAX_OTP_ATTEMPTS = 5;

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

export function checkEmailPolicy(email, cfg) {
  const reg = cfg.registration || {};
  const { email: normalized, local, domain } = normalizeAndValidateEmail(email, {
    rejectPlusAlias: reg.rejectPlusAlias !== false,
  });
  if ((reg.blockedEmails || []).includes(normalized)) {
    throw new PortalError("该邮箱已被限制注册，请联系管理员", 403, "email_blocked");
  }
  const extraAllowed = reg.extraAllowedEmails || [];
  if (extraAllowed.includes(normalized)) {
    return { email: normalized, local, domain };
  }
  const domains = reg.allowedDomains || [];
  if (domains.length === 0) {
    throw new PortalError("管理员尚未配置允许注册的企业邮箱域名，请联系管理员", 503, "domains_unconfigured");
  }
  if (!domains.includes(domain)) {
    throw new PortalError(
      `仅允许使用企业邮箱（${domains.map((d) => `@${d}`).join(" / ")}）注册`,
      403,
      "domain_not_allowed",
    );
  }
  return { email: normalized, local, domain };
}

export function formatKeyName(template, { name, email, openId }) {
  const emailLocal = email ? email.split("@")[0] : "";
  const display = (name || emailLocal || openId || "member").trim();
  const tpl = String(template || "{name} ({email})");
  let out = tpl
    .replace(/\{name\}/g, display)
    .replace(/\{email\}/g, email || openId || "")
    .replace(/\{emailLocal\}/g, emailLocal || display)
    .replace(/\(\s*\)/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!out) out = display;
  if (out.length > 120) out = out.slice(0, 120).trim();
  return out;
}

export class PortalCore {
  constructor({ configStore, db, magpie, sendMail = sendSmtpMail, feishuEndpoints, fetchImpl = fetch }) {
    this.configStore = configStore;
    this.db = db;
    this.magpie = magpie || new MagpieAdminClient(() => this.configStore.get());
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

  async getPublicConfig(derivedOrigin = "", portalPrefix = "/_register") {
    const cfg = this.cfg();
    const groupState = await this.resolveDefaultGroupState();
    const emailReady = Boolean(cfg.email.enabled && cfg.email.smtp.host && (cfg.email.smtp.fromAddress || cfg.email.smtp.user));
    const feishuReady = Boolean(cfg.feishu.enabled && cfg.feishu.appId && cfg.feishu.appSecret);
    const gatewayPublicUrl = cfg.gatewayPublicUrl || derivedOrigin;
    const hubPublicUrl = cfg.hubPublicUrl || (derivedOrigin ? `${derivedOrigin}/_hub/` : "");
    return {
      portalTitle: cfg.portalTitle,
      portalSubtitle: cfg.portalSubtitle,
      allowedDomains: cfg.registration.allowedDomains || [],
      rejectPlusAlias: cfg.registration.rejectPlusAlias !== false,
      emailEnabled: emailReady,
      feishuEnabled: feishuReady,
      approvalRequired: Boolean(cfg.approvalRequired),
      allowSelfRotate: cfg.allowSelfRotate !== false,
      cooldownSec: cfg.email.cooldownSec || 60,
      otpTtlSec: cfg.email.otpTtlSec || 600,
      gatewayPublicUrl,
      hubPublicUrl,
      portalPrefix,
      groupReady: groupState.ready,
      groupIssue: groupState.ready ? "" : groupState.reason,
      defaultGroupName: cfg.defaultGroup || "",
      templateSummary:
        cfg.showTemplateSummary && groupState.group
          ? {
              name: groupState.group.name,
              models: groupState.group.models,
              accountsDisplay: groupState.group.accountsDisplay,
              quotas: groupState.group.quotas,
              limit: groupState.group.limit,
              maxConcurrency: groupState.group.maxConcurrency,
              maxSessions: groupState.group.maxSessions,
            }
          : null,
    };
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
    const hourAgo = now - 3600_000;
    if (this.db.countRate(emailBucket, hourAgo) >= (cfg.email.maxPerEmailHour || 5)) {
      throw new PortalError("该邮箱一小时内发送验证码次数已达上限，请稍后再试", 429, "otp_email_rate_limit");
    }
    if (clientIp) {
      const ipBucket = `otp:send:ip:${clientIp}`;
      if (this.db.countRate(ipBucket, hourAgo) >= (cfg.email.maxPerIpHour || 20)) {
        throw new PortalError("当前网络发送验证码过于频繁，请稍后再试", 429, "otp_ip_rate_limit");
      }
    }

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
      throw new PortalError(`验证码邮件发送失败：${err?.message || "SMTP 连接异常"}`, 502, "smtp_send_failed");
    }

    this.db.createOtp({
      email,
      codeHash: this._hashOtp(email, code),
      clientIp,
      now,
      expiresAt: now + ttlSec * 1000,
    });
    this.db.recordRate(emailBucket, now);
    if (clientIp) this.db.recordRate(`otp:send:ip:${clientIp}`, now);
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
    const { email, local } = checkEmailPolicy(rawEmail, cfg);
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
    const member = this.db.upsertMember({
      identityKey: email,
      email,
      displayName: local,
      authMethod: "email",
      lastLoginAt: now,
      now,
    });
    const session = this._issueSession({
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

  async handleFeishuCallback({ code, state, cookieState, redirectUri, clientIp = "" }) {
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

    if (!user.openId) {
      throw new PortalError("飞书未返回有效的用户 open_id", 502, "feishu_missing_openid");
    }

    const allowedTenants = cfg.feishu.allowedTenantKeys || [];
    if (allowedTenants.length > 0 && !allowedTenants.includes(user.tenantKey)) {
      this.db.addAudit({
        actor: user.email || user.openId,
        action: "feishu_login_denied",
        target: user.tenantKey,
        ip: clientIp,
        ok: false,
        detail: "tenant_not_allowed",
      });
      throw new PortalError("仅限指定企业飞书租户成员登录", 403, "feishu_tenant_forbidden");
    }

    const candidateEmail = user.enterpriseEmail || user.email || "";
    let verifiedEmail = "";
    if (cfg.feishu.requireEmailDomain !== false) {
      if (!candidateEmail) {
        throw new PortalError(
          "未从飞书获取到企业邮箱，请联系管理员在飞书应用开通 contact:user.email:readonly / contact:user.employee:readonly 权限",
          403,
          "feishu_email_missing",
        );
      }
      verifiedEmail = checkEmailPolicy(candidateEmail, cfg).email;
    } else {
      if (allowedTenants.length === 0 && !candidateEmail) {
        throw new PortalError(
          "飞书未返回邮箱且未配置允许的租户 ID（tenant_key），已拒绝登录以确保安全",
          403,
          "feishu_unrestricted_tenant",
        );
      }
      if (candidateEmail) {
        if ((cfg.registration.blockedEmails || []).includes(candidateEmail)) {
          throw new PortalError("该邮箱已被限制注册，请联系管理员", 403, "email_blocked");
        }
        verifiedEmail = candidateEmail;
      }
    }

    const identityKey = verifiedEmail || `feishu:${user.tenantKey || "default"}:${user.openId}`;
    const member = this.db.upsertMember({
      identityKey,
      email: verifiedEmail,
      displayName: user.name || user.enName || (verifiedEmail ? verifiedEmail.split("@")[0] : user.openId),
      authMethod: "feishu",
      feishuOpenId: user.openId,
      feishuUnionId: user.unionId,
      feishuTenantKey: user.tenantKey,
      feishuAvatar: user.avatarUrl,
      lastLoginAt: now,
      now,
    });

    const session = this._issueSession({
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
    const member =
      (session.feishu_open_id && this.db.getMemberByFeishuOpenId(session.feishu_open_id)) ||
      (session.email && this.db.getMemberByEmail(session.email)) ||
      this.db.getMemberByIdentity(session.identity_key);

    let liveKey = null;
    let magpieError = "";
    if (member?.key_id) {
      try {
        const { keys } = await this.magpie.listGatewayKeys();
        liveKey = keys.find((k) => k.id === member.key_id) || null;
      } catch (err) {
        magpieError = err?.message || "无法读取 Magpie Key 状态";
      }
    }

    const effectiveDisabled = Boolean(
      member?.status === "disabled" ||
        member?.status === "resigned" ||
        liveKey?.off,
    );
    const keyMissingInMagpie = Boolean(member?.key_id && !liveKey && !magpieError);

    return {
      authenticated: true,
      user: {
        identityKey: member?.identity_key || session.identity_key,
        email: member?.email || session.email || "",
        displayName: member?.display_name || session.display_name || "",
        avatarUrl: member?.feishu_avatar || session.feishu_avatar || "",
        channel: session.channel,
        authMethods: String(member?.auth_methods || session.channel)
          .split(",")
          .filter(Boolean),
      },
      member: member
        ? {
            id: member.id,
            status: effectiveDisabled ? (member.status === "resigned" ? "resigned" : "disabled") : keyMissingInMagpie ? "orphan" : member.status,
            keyId: member.key_id || "",
            keyName: liveKey?.name || member.key_name || "",
            keyMasked: liveKey?.masked || member.key_masked || "",
            keyGroup: liveKey?.group || member.key_group || "",
            claimedAt: member.claimed_at || null,
            rotatedAt: member.rotated_at || null,
            disabled: effectiveDisabled,
            keyMissingInMagpie,
            live: liveKey
              ? {
                  off: Boolean(liveKey.off),
                  quotas: Boolean(liveKey.quotas),
                  models: liveKey.models || [],
                  limit: liveKey.limit || null,
                  spend: liveKey.spend || null,
                  used: liveKey.used || null,
                }
              : null,
          }
        : null,
      magpieError,
    };
  }

  // --- Self-Service Claim & Rotate ---
  async claimKey(session, clientIp = "") {
    if (!session) throw new PortalError("请先完成身份验证", 401, "unauthenticated");
    const lockKey = session.email || session.identity_key;

    return this.withLock(lockKey, async () => {
      const cfg = this.cfg();
      let member =
        (session.feishu_open_id && this.db.getMemberByFeishuOpenId(session.feishu_open_id)) ||
        (session.email && this.db.getMemberByEmail(session.email)) ||
        this.db.getMemberByIdentity(session.identity_key);

      if (!member) {
        member = this.db.upsertMember({
          identityKey: session.identity_key,
          email: session.email,
          displayName: session.display_name,
          authMethod: session.channel,
          feishuOpenId: session.feishu_open_id || null,
          feishuUnionId: session.feishu_union_id || null,
          feishuTenantKey: session.feishu_tenant_key || null,
          feishuAvatar: session.feishu_avatar || null,
        });
      }

      if (member.status === "disabled" || member.status === "resigned") {
        throw new PortalError("您的账号已被停用，无法领取 Key，请联系管理员", 403, "member_disabled");
      }
      if (member.status === "rejected") {
        throw new PortalError("您的领取申请未通过，请联系管理员", 403, "member_rejected");
      }
      if (member.key_id) {
        // Verify whether the key still exists in Magpie
        const { keys } = await this.magpie.listGatewayKeys();
        const existing = keys.find((k) => k.id === member.key_id);
        if (existing) {
          throw new PortalError("您已领取过网关 Key，如需新密钥请使用「重新生成 Key」", 409, "already_claimed");
        }
      }

      if (cfg.approvalRequired && member.status !== "approved") {
        if (member.status !== "pending_approval") {
          member = this.db.updateMember(member.id, { status: "pending_approval" });
          this.db.addAudit({
            actor: member.email || member.identity_key,
            action: "key_approval_requested",
            target: member.identity_key,
            ip: clientIp,
            ok: true,
          });
        }
        return { pendingApproval: true, member };
      }

      return this._mintKeyForMember(member, { actor: member.email || member.identity_key, ip: clientIp });
    });
  }

  async _mintKeyForMember(member, { actor, ip = "", groupOverride = "" }) {
    const cfg = this.cfg();
    const targetGroup = (groupOverride || cfg.defaultGroup || "").trim();
    if (!targetGroup) {
      throw new PortalError("管理员尚未配置默认模板分组，暂无法发放 Key（安全兜底拒绝）", 503, "default_group_missing");
    }

    // FAIL-CLOSED: verify the target Key Group exists and has at least one valid template/member key!
    const { keys, accountGroups } = await this.magpie.listGatewayKeys();
    const groups = this.magpie.summarizeGroups(keys, accountGroups);
    const validGroup = groups.find((g) => g.name === targetGroup);
    if (!validGroup) {
      throw new PortalError(
        `默认模板分组「${targetGroup}」不存在或已清空，已中止发放以防产生无限制 Key`,
        503,
        "default_group_invalid",
      );
    }

    const keyName = formatKeyName(cfg.keyNameTemplate, {
      name: member.display_name,
      email: member.email,
      openId: member.feishu_open_id,
    });

    const { key, secret } = await this.magpie.addKey({ name: keyName, group: targetGroup });
    const now = Date.now();
    const updated = this.db.updateMember(member.id, {
      key_id: key.id,
      key_name: key.name,
      key_masked: key.masked || "",
      key_group: key.group || targetGroup,
      status: "active",
      claimed_at: now,
    });

    this.db.addAudit({
      actor,
      action: "key_claimed",
      target: member.identity_key,
      ip,
      ok: true,
      detail: `keyId=${key.id} group=${targetGroup}`,
    });

    return {
      pendingApproval: false,
      secret,
      key: {
        id: key.id,
        name: key.name,
        masked: key.masked || "",
        group: key.group || targetGroup,
      },
      member: updated,
    };
  }

  async rotateOwnKey(session, clientIp = "") {
    if (!session) throw new PortalError("请先完成身份验证", 401, "unauthenticated");
    const cfg = this.cfg();
    if (cfg.allowSelfRotate === false) {
      throw new PortalError("管理员已关闭自助重置 Key，请联系管理员处理", 403, "self_rotate_disabled");
    }
    const lockKey = session.email || session.identity_key;
    return this.withLock(lockKey, async () => {
      const member =
        (session.feishu_open_id && this.db.getMemberByFeishuOpenId(session.feishu_open_id)) ||
        (session.email && this.db.getMemberByEmail(session.email)) ||
        this.db.getMemberByIdentity(session.identity_key);

      if (!member || !member.key_id) {
        throw new PortalError("尚未领取网关 Key，请先领取", 404, "key_not_claimed");
      }
      if (member.status === "disabled" || member.status === "resigned") {
        throw new PortalError("您的密钥已被停用，无法自助重置，请联系管理员", 403, "member_disabled");
      }

      // Verify in Magpie that the key exists and is not disabled by admin
      const { keys } = await this.magpie.listGatewayKeys();
      const live = keys.find((k) => k.id === member.key_id);
      if (!live) {
        throw new PortalError("原网关 Key 在 Magpie 中已被删除，请联系管理员重新分配或点击重新领取", 404, "key_deleted_in_magpie");
      }
      if (live.off) {
        throw new PortalError("该网关 Key 当前已被管理员停用，无法自助重置", 403, "key_disabled_in_magpie");
      }

      const { key, secret } = await this.magpie.rotateKey(member.key_id);
      const updated = this.db.updateMember(member.id, {
        key_masked: key?.masked || member.key_masked,
        key_group: key?.group || member.key_group,
        rotated_at: Date.now(),
      });
      this.db.addAudit({
        actor: member.email || member.identity_key,
        action: "key_rotated",
        target: member.identity_key,
        ip: clientIp,
        ok: true,
        detail: `keyId=${member.key_id}`,
      });
      return {
        secret,
        key: {
          id: member.key_id,
          name: key?.name || member.key_name,
          masked: key?.masked || member.key_masked,
          group: key?.group || member.key_group,
        },
        member: updated,
      };
    });
  }

  // --- Admin Operations ---
  async adminListMembers() {
    const members = this.db.listMembers();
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
        const live = m.key_id ? liveMap.get(m.key_id) || null : null;
        return {
          id: m.id,
          identityKey: m.identity_key,
          email: m.email,
          displayName: m.display_name,
          authMethods: String(m.auth_methods || "").split(",").filter(Boolean),
          feishuOpenId: m.feishu_open_id || "",
          feishuTenantKey: m.feishu_tenant_key || "",
          feishuStatus: m.feishu_status || "",
          keyId: m.key_id || "",
          keyName: live?.name || m.key_name || "",
          keyMasked: live?.masked || m.key_masked || "",
          keyGroup: live?.group || m.key_group || "",
          status: m.status,
          note: m.note || "",
          createdAt: m.created_at,
          updatedAt: m.updated_at,
          claimedAt: m.claimed_at,
          rotatedAt: m.rotated_at,
          lastLoginAt: m.last_login_at,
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
      }),
    };
  }

  async adminApproveMember(memberId, { group = "", mintNow = false } = {}) {
    const member = this.db.getMemberById(memberId);
    if (!member) throw new PortalError("成员不存在", 404, "member_not_found");
    if (member.key_id) throw new PortalError("该成员已有关联的网关 Key", 409, "already_claimed");
    if (mintNow) {
      return this._mintKeyForMember(member, { actor: "admin", groupOverride: group });
    }
    const updated = this.db.updateMember(member.id, { status: "approved" });
    this.db.addAudit({ actor: "admin", action: "member_approved", target: member.identity_key, ok: true });
    return { member: updated };
  }

  async adminRejectMember(memberId) {
    const member = this.db.getMemberById(memberId);
    if (!member) throw new PortalError("成员不存在", 404, "member_not_found");
    const updated = this.db.updateMember(member.id, { status: "rejected" });
    this.db.addAudit({ actor: "admin", action: "member_rejected", target: member.identity_key, ok: true });
    return { member: updated };
  }

  async adminToggleMember(memberId, enabled) {
    const member = this.db.getMemberById(memberId);
    if (!member) throw new PortalError("成员不存在", 404, "member_not_found");
    if (member.key_id) {
      await this.magpie.setKeyEnabled(member.key_id, enabled);
    }
    const nextStatus = enabled ? (member.key_id ? "active" : "unclaimed") : "disabled";
    const updated = this.db.updateMember(member.id, { status: nextStatus });
    this.db.addAudit({
      actor: "admin",
      action: enabled ? "admin_key_enabled" : "admin_key_disabled",
      target: member.identity_key,
      ok: true,
      detail: `keyId=${member.key_id || "-"}`,
    });
    return { member: updated };
  }

  async adminChangeMemberGroup(memberId, group) {
    const member = this.db.getMemberById(memberId);
    if (!member || !member.key_id) throw new PortalError("成员未绑定网关 Key", 404, "key_not_bound");
    await this.magpie.setKeyGroup(member.key_id, group || "");
    const updated = this.db.updateMember(member.id, { key_group: group || "" });
    this.db.addAudit({
      actor: "admin",
      action: "admin_key_group_changed",
      target: member.identity_key,
      ok: true,
      detail: `keyId=${member.key_id} group=${group || "(none)"}`,
    });
    return { member: updated };
  }

  async adminRotateMemberKey(memberId) {
    const member = this.db.getMemberById(memberId);
    if (!member || !member.key_id) throw new PortalError("成员未绑定网关 Key", 404, "key_not_bound");
    const { key, secret } = await this.magpie.rotateKey(member.key_id);
    const updated = this.db.updateMember(member.id, {
      key_masked: key?.masked || member.key_masked,
      rotated_at: Date.now(),
    });
    this.db.addAudit({
      actor: "admin",
      action: "admin_key_rotated",
      target: member.identity_key,
      ok: true,
      detail: `keyId=${member.key_id}`,
    });
    return { secret, member: updated };
  }

  async adminBindExistingKey({ email: rawEmail = "", displayName = "", keyId, feishuOpenId = "", feishuTenantKey = "" }) {
    const cfg = this.cfg();
    const cleanOpenId = String(feishuOpenId || "").trim();
    const cleanTenantKey = String(feishuTenantKey || "").trim();
    let email = "";
    let local = "";
    if (String(rawEmail || "").trim()) {
      ({ email, local } = normalizeAndValidateEmail(rawEmail, {
        rejectPlusAlias: cfg.registration?.rejectPlusAlias !== false,
      }));
    } else if (!cleanOpenId) {
      throw new PortalError("请输入有效的企业邮箱地址", 400, "invalid_email");
    }
    if (!keyId) throw new PortalError("请选择要关联的现有网关 Key", 400, "missing_key_id");

    const identityKey = email || `feishu:${cleanTenantKey || "default"}:${cleanOpenId}`;
    const alreadyBound = this.db.getMemberByKeyId(keyId);
    if (alreadyBound && alreadyBound.identity_key !== identityKey && (!cleanOpenId || alreadyBound.feishu_open_id !== cleanOpenId)) {
      throw new PortalError(`该网关 Key 已关联给 ${alreadyBound.email || alreadyBound.identity_key}`, 409, "key_already_bound");
    }

    const { keys } = await this.magpie.listGatewayKeys();
    const target = keys.find((k) => k.id === keyId);
    if (!target) throw new PortalError("所选网关 Key 在 Magpie 中不存在", 404, "key_not_found");
    if (target.lan || target.admin || target.readOnly || target.browser) {
      throw new PortalError("不能将共享默认 Key、管理 Key、只读 Key 或浏览器插件 Key 关联给普通成员", 400, "special_key_forbidden");
    }

    const now = Date.now();
    let member = this.db.upsertMember({
      identityKey,
      email,
      displayName: displayName.trim() || target.name || local || cleanOpenId,
      authMethod: "admin_bind",
      feishuOpenId: cleanOpenId || null,
      feishuTenantKey: cleanTenantKey || null,
      now,
    });
    member = this.db.updateMember(member.id, {
      key_id: target.id,
      key_name: target.name || "",
      key_masked: target.masked || "",
      key_group: target.group || "",
      status: target.off ? "disabled" : "active",
      claimed_at: member.claimed_at || now,
    });
    this.db.addAudit({
      actor: "admin",
      action: "admin_key_bound",
      target: identityKey,
      ok: true,
      detail: `keyId=${target.id} name=${target.name}`,
    });
    return { member };
  }

  async adminRemoveMember(memberId, { deleteMagpieKey = false } = {}) {
    const member = this.db.getMemberById(memberId);
    if (!member) throw new PortalError("成员不存在", 404, "member_not_found");
    if (deleteMagpieKey && member.key_id) {
      await this.magpie.removeKey(member.key_id).catch((err) => {
        if (!(err instanceof MagpieAdminError && err.status === 404)) throw err;
      });
    }
    this.db.deleteMember(member.id);
    this.db.addAudit({
      actor: "admin",
      action: deleteMagpieKey ? "admin_member_and_key_deleted" : "admin_member_unbound",
      target: member.identity_key,
      ok: true,
      detail: `keyId=${member.key_id || "-"}`,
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
        results.push({ memberId: m.id, email: m.email, displayName: m.display_name, state: check.state, message: check.message, disabledKey: false });
        continue;
      }

      let disabledKey = false;
      if (check.resigned) {
        if (shouldDisable && m.key_id) {
          await this.magpie.setKeyEnabled(m.key_id, false).catch(() => {});
          disabledKey = true;
        }
        this.db.updateMember(m.id, {
          feishu_status: check.state,
          status: shouldDisable ? "resigned" : m.status,
        });
        this.db.addAudit({
          actor: "feishu-sync",
          action: disabledKey ? "feishu_resign_disabled" : "feishu_resign_detected",
          target: m.identity_key,
          ok: true,
          detail: `state=${check.state} keyId=${m.key_id || "-"}`,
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
        disabledKey,
      });
    }
    return { checked: members.length, results };
  }
}
