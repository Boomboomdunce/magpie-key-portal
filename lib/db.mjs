import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

async function openNativeSqlite(dbPath) {
  if (typeof Bun !== "undefined") {
    const { Database } = await import("bun:sqlite");
    const db = new Database(dbPath, { create: true });
    return { kind: "bun", db };
  }
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath);
  return { kind: "node", db };
}

const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  identity_key TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL DEFAULT '',
  display_name TEXT NOT NULL DEFAULT '',
  auth_methods TEXT NOT NULL DEFAULT '',
  feishu_open_id TEXT,
  feishu_union_id TEXT,
  feishu_tenant_key TEXT,
  feishu_avatar TEXT,
  feishu_status TEXT NOT NULL DEFAULT '',
  key_id TEXT,
  key_name TEXT NOT NULL DEFAULT '',
  key_masked TEXT NOT NULL DEFAULT '',
  key_group TEXT NOT NULL DEFAULT '',
  is_external INTEGER NOT NULL DEFAULT 0,
  max_keys INTEGER,
  approved_group TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending_claim',
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  claimed_at INTEGER,
  rotated_at INTEGER,
  last_login_at INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_members_feishu_open_id
  ON members(feishu_open_id) WHERE feishu_open_id IS NOT NULL AND feishu_open_id != '';
CREATE INDEX IF NOT EXISTS idx_members_email ON members(email);
CREATE INDEX IF NOT EXISTS idx_members_key_id ON members(key_id);

CREATE TABLE IF NOT EXISTS member_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  key_id TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL DEFAULT '',
  key_name TEXT NOT NULL DEFAULT '',
  key_masked TEXT NOT NULL DEFAULT '',
  key_group TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  rotated_at INTEGER,
  off_pending INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_member_keys_member ON member_keys(member_id, created_at ASC, id ASC);

CREATE TABLE IF NOT EXISTS email_otps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  client_ip TEXT NOT NULL DEFAULT '',
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_email_otps_email ON email_otps(email, created_at DESC);

CREATE TABLE IF NOT EXISTS oauth_states (
  state_hash TEXT PRIMARY KEY,
  code_verifier TEXT NOT NULL,
  client_ip TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oauth_states_exp ON oauth_states(expires_at);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  identity_key TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  display_name TEXT NOT NULL DEFAULT '',
  channel TEXT NOT NULL,
  feishu_open_id TEXT NOT NULL DEFAULT '',
  feishu_union_id TEXT NOT NULL DEFAULT '',
  feishu_tenant_key TEXT NOT NULL DEFAULT '',
  feishu_avatar TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_exp ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS rate_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bucket TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rate_events_bucket ON rate_events(bucket, created_at);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  ip TEXT NOT NULL DEFAULT '',
  ok INTEGER NOT NULL DEFAULT 1,
  detail TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_time ON audit_logs(created_at DESC);

CREATE TABLE IF NOT EXISTS alert_subscriptions (
  member_id INTEGER PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0,
  models_json TEXT NOT NULL DEFAULT '[]',
  notify_fingerprint INTEGER NOT NULL DEFAULT 1,
  notify_pelican INTEGER NOT NULL DEFAULT 0,
  notify_recovery INTEGER NOT NULL DEFAULT 1,
  notify_switch INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS alert_states (
  state_key TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  model_id TEXT NOT NULL,
  account_label TEXT NOT NULL DEFAULT '',
  last_status TEXT NOT NULL,
  last_run_id TEXT NOT NULL DEFAULT '',
  last_prediction TEXT NOT NULL DEFAULT '',
  last_checked_at INTEGER NOT NULL DEFAULT 0,
  alert_active INTEGER NOT NULL DEFAULT 0,
  last_alert_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS alert_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER NOT NULL,
  source TEXT NOT NULL,
  event_type TEXT NOT NULL,
  model_id TEXT NOT NULL DEFAULT '',
  account_label TEXT NOT NULL DEFAULT '',
  recipient TEXT NOT NULL DEFAULT '',
  recipient_role TEXT NOT NULL DEFAULT '',
  ok INTEGER NOT NULL DEFAULT 1,
  detail TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_alert_logs_time ON alert_logs(created_at DESC);

CREATE TABLE IF NOT EXISTS monitor_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

export class PortalDB {
  constructor(native, dbPath) {
    this.kind = native.kind;
    this.db = native.db;
    this.dbPath = dbPath;
    this.db.exec(SCHEMA_SQL);
    this._migrate();
  }

  _migrate() {
    const cols = new Set(this.all("PRAGMA table_info(members)").map((c) => c.name));
    if (!cols.has("is_external")) {
      this.db.exec("ALTER TABLE members ADD COLUMN is_external INTEGER NOT NULL DEFAULT 0");
    }
    if (!cols.has("max_keys")) {
      this.db.exec("ALTER TABLE members ADD COLUMN max_keys INTEGER");
    }
    if (!cols.has("approved_group")) {
      this.db.exec("ALTER TABLE members ADD COLUMN approved_group TEXT NOT NULL DEFAULT ''");
    }
    if (!this.all("PRAGMA table_info(member_keys)").some((c) => c.name === "off_pending")) {
      this.db.exec("ALTER TABLE member_keys ADD COLUMN off_pending INTEGER NOT NULL DEFAULT 0");
    }
    if (!this.all("PRAGMA table_info(alert_subscriptions)").some((c) => c.name === "notify_switch")) {
      this.db.exec("ALTER TABLE alert_subscriptions ADD COLUMN notify_switch INTEGER NOT NULL DEFAULT 1");
    }
    // Sessions from before member_id name no member to hold them to: everyone signs in again
    if (!this.all("PRAGMA table_info(sessions)").some((c) => c.name === "member_id")) {
      this.db.exec(`DROP TABLE sessions;${SCHEMA_SQL}`);
    }
    // Backfill legacy single-key rows from members into member_keys (idempotent)
    this.run(
      `INSERT OR IGNORE INTO member_keys (member_id, key_id, label, key_name, key_masked, key_group, created_at, rotated_at)
       SELECT id, key_id, '', COALESCE(key_name, ''), COALESCE(key_masked, ''), COALESCE(key_group, ''),
              COALESCE(claimed_at, created_at), rotated_at
       FROM members
       WHERE key_id IS NOT NULL AND key_id != ''`,
    );
  }

  static async open(dbPath) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    const native = await openNativeSqlite(dbPath);
    return new PortalDB(native, dbPath);
  }

  close() {
    try {
      this.db.close();
    } catch { /* ignore */ }
  }

  get(sql, ...params) {
    const row = this.db.prepare(sql).get(...params);
    return row === undefined ? null : row;
  }

  all(sql, ...params) {
    return this.db.prepare(sql).all(...params);
  }

  run(sql, ...params) {
    const res = this.db.prepare(sql).run(...params);
    return {
      changes: Number(res?.changes ?? 0),
      lastInsertRowid: Number(res?.lastInsertRowid ?? 0),
    };
  }

  pruneExpired(now = Date.now()) {
    this.run("DELETE FROM oauth_states WHERE expires_at < ?", now);
    this.run("DELETE FROM sessions WHERE expires_at < ?", now);
    this.run("DELETE FROM email_otps WHERE expires_at < ?", now - 3600_000);
    this.run("DELETE FROM rate_events WHERE created_at < ?", now - 86_400_000);
  }

  // --- Rate limits ---
  countRate(bucket, sinceMs) {
    const row = this.get("SELECT COUNT(*) AS n FROM rate_events WHERE bucket = ? AND created_at >= ?", bucket, sinceMs);
    return Number(row?.n ?? 0);
  }

  latestRate(bucket) {
    const row = this.get("SELECT created_at FROM rate_events WHERE bucket = ? ORDER BY created_at DESC LIMIT 1", bucket);
    return row ? Number(row.created_at) : 0;
  }

  recordRate(bucket, now = Date.now()) {
    this.run("INSERT INTO rate_events (bucket, created_at) VALUES (?, ?)", bucket, now);
  }

  // --- OTPs ---
  createOtp({ email, codeHash, clientIp, now, expiresAt }) {
    // Invalidate earlier unused OTPs for this email
    this.run("UPDATE email_otps SET used_at = ? WHERE email = ? AND used_at IS NULL", now, email);
    this.run(
      "INSERT INTO email_otps (email, code_hash, client_ip, attempts, created_at, expires_at) VALUES (?, ?, ?, 0, ?, ?)",
      email,
      codeHash,
      clientIp || "",
      now,
      expiresAt,
    );
  }

  getActiveOtp(email, now = Date.now()) {
    return this.get(
      "SELECT * FROM email_otps WHERE email = ? AND used_at IS NULL AND expires_at >= ? ORDER BY id DESC LIMIT 1",
      email,
      now,
    );
  }

  incrementOtpAttempt(id, now, maxAttempts) {
    this.run("UPDATE email_otps SET attempts = attempts + 1 WHERE id = ?", id);
    const row = this.get("SELECT attempts FROM email_otps WHERE id = ?", id);
    if (row && Number(row.attempts) >= maxAttempts) {
      this.run("UPDATE email_otps SET used_at = ? WHERE id = ?", now, id);
      return true;
    }
    return false;
  }

  consumeOtp(id, now = Date.now()) {
    this.run("UPDATE email_otps SET used_at = ? WHERE id = ?", now, id);
  }

  // --- OAuth state ---
  saveOAuthState({ stateHash, codeVerifier, clientIp, now, expiresAt }) {
    this.run(
      "INSERT INTO oauth_states (state_hash, code_verifier, client_ip, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
      stateHash,
      codeVerifier,
      clientIp || "",
      now,
      expiresAt,
    );
  }

  consumeOAuthState(stateHash, now = Date.now()) {
    const row = this.get("SELECT * FROM oauth_states WHERE state_hash = ? AND expires_at >= ?", stateHash, now);
    if (!row) return null;
    this.run("DELETE FROM oauth_states WHERE state_hash = ?", stateHash);
    return row;
  }

  // --- Sessions ---
  createSession(sess) {
    this.run(
      `INSERT INTO sessions (
        token_hash, member_id, identity_key, email, display_name, channel,
        feishu_open_id, feishu_union_id, feishu_tenant_key, feishu_avatar,
        created_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      sess.tokenHash,
      sess.memberId,
      sess.identityKey,
      sess.email || "",
      sess.displayName || "",
      sess.channel,
      sess.feishuOpenId || "",
      sess.feishuUnionId || "",
      sess.feishuTenantKey || "",
      sess.feishuAvatar || "",
      sess.createdAt,
      sess.expiresAt,
    );
  }

  getSession(tokenHash, now = Date.now()) {
    return this.get("SELECT * FROM sessions WHERE token_hash = ? AND expires_at >= ?", tokenHash, now);
  }

  deleteSession(tokenHash) {
    this.run("DELETE FROM sessions WHERE token_hash = ?", tokenHash);
  }

  // --- Members ---
  getMemberById(id) {
    return this.get("SELECT * FROM members WHERE id = ?", id);
  }

  getMemberByIdentity(identityKey) {
    return this.get("SELECT * FROM members WHERE identity_key = ?", identityKey);
  }

  getMemberByEmail(email) {
    if (!email) return null;
    return this.get("SELECT * FROM members WHERE email = ?", email);
  }

  getMemberByFeishuOpenId(openId) {
    if (!openId) return null;
    return this.get("SELECT * FROM members WHERE feishu_open_id = ?", openId);
  }

  getMemberByKeyId(keyId) {
    if (!keyId) return null;
    const mk = this.get("SELECT member_id FROM member_keys WHERE key_id = ?", keyId);
    if (mk) return this.getMemberById(mk.member_id);
    return this.get("SELECT * FROM members WHERE key_id = ?", keyId);
  }

  listMembers() {
    return this.all("SELECT * FROM members ORDER BY updated_at DESC, id DESC");
  }

  listFeishuTenants() {
    return this.all(
      "SELECT DISTINCT feishu_tenant_key AS t FROM members WHERE feishu_tenant_key IS NOT NULL AND feishu_tenant_key != ''",
    ).map((r) => r.t);
  }

  upsertMember(data) {
    const now = data.now || Date.now();
    const existing =
      (data.feishuOpenId && this.getMemberByFeishuOpenId(data.feishuOpenId)) ||
      (data.email && this.getMemberByEmail(data.email)) ||
      this.getMemberByIdentity(data.identityKey);

    if (existing) {
      const methods = new Set(
        String(existing.auth_methods || "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
      if (data.authMethod) methods.add(data.authMethod);
      const nextEmail = data.email || existing.email || "";
      const nextIdentity = nextEmail || existing.identity_key;
      const nextName = data.displayName || existing.display_name || "";
      const nextOpenId = data.feishuOpenId || existing.feishu_open_id || null;
      const nextUnionId = data.feishuUnionId || existing.feishu_union_id || null;
      const nextTenant = data.feishuTenantKey || existing.feishu_tenant_key || null;
      const nextAvatar = data.feishuAvatar || existing.feishu_avatar || null;
      const nextExternal =
        typeof data.isExternal === "boolean"
          ? (data.isExternal ? 1 : 0)
          : Number(existing.is_external || 0);

      this.run(
        `UPDATE members SET
          identity_key = ?, email = ?, display_name = ?, auth_methods = ?,
          feishu_open_id = ?, feishu_union_id = ?, feishu_tenant_key = ?, feishu_avatar = ?,
          is_external = ?,
          last_login_at = COALESCE(?, last_login_at), updated_at = ?
        WHERE id = ?`,
        nextIdentity,
        nextEmail,
        nextName,
        [...methods].sort().join(","),
        nextOpenId,
        nextUnionId,
        nextTenant,
        nextAvatar,
        nextExternal,
        data.lastLoginAt ?? null,
        now,
        existing.id,
      );
      return this.getMemberById(existing.id);
    }

    const res = this.run(
      `INSERT INTO members (
        identity_key, email, display_name, auth_methods,
        feishu_open_id, feishu_union_id, feishu_tenant_key, feishu_avatar,
        key_id, key_name, key_masked, key_group,
        is_external, max_keys, approved_group, status, note,
        created_at, updated_at, claimed_at, last_login_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      data.identityKey,
      data.email || "",
      data.displayName || "",
      data.authMethod || "",
      data.feishuOpenId || null,
      data.feishuUnionId || null,
      data.feishuTenantKey || null,
      data.feishuAvatar || null,
      data.keyId || null,
      data.keyName || "",
      data.keyMasked || "",
      data.keyGroup || "",
      data.isExternal ? 1 : 0,
      data.maxKeys ?? null,
      data.approvedGroup || "",
      data.status || "unclaimed",
      data.note || "",
      now,
      now,
      data.claimedAt ?? null,
      data.lastLoginAt ?? null,
    );
    const created = this.getMemberById(res.lastInsertRowid);
    if (data.keyId) {
      this.addMemberKey({
        memberId: created.id,
        keyId: data.keyId,
        label: data.label || "",
        keyName: data.keyName || "",
        keyMasked: data.keyMasked || "",
        keyGroup: data.keyGroup || "",
        createdAt: data.claimedAt ?? now,
      });
    }
    return this.getMemberById(created.id);
  }

  updateMember(id, fields) {
    const allowed = [
      "display_name",
      "email",
      "identity_key",
      "feishu_status",
      "key_id",
      "key_name",
      "key_masked",
      "key_group",
      "is_external",
      "max_keys",
      "approved_group",
      "status",
      "note",
      "claimed_at",
      "rotated_at",
      "last_login_at",
    ];
    const sets = [];
    const values = [];
    for (const col of allowed) {
      if (Object.prototype.hasOwnProperty.call(fields, col)) {
        sets.push(`${col} = ?`);
        values.push(fields[col]);
      }
    }
    sets.push("updated_at = ?");
    values.push(Date.now());
    values.push(id);
    this.run(`UPDATE members SET ${sets.join(", ")} WHERE id = ?`, ...values);
    return this.getMemberById(id);
  }

  deleteMember(id) {
    this.run("DELETE FROM member_keys WHERE member_id = ?", id);
    this.run("DELETE FROM members WHERE id = ?", id);
  }

  // --- Member Keys (1:N) ---
  listMemberKeys(memberId) {
    return this.all("SELECT * FROM member_keys WHERE member_id = ? ORDER BY created_at ASC, id ASC", memberId);
  }

  listAllMemberKeys() {
    return this.all("SELECT * FROM member_keys ORDER BY created_at ASC, id ASC");
  }

  listMembersWithPendingOff() {
    return this.all("SELECT DISTINCT member_id FROM member_keys WHERE off_pending = 1").map((r) => r.member_id);
  }

  getMemberKeyByKeyId(keyId) {
    if (!keyId) return null;
    return this.get("SELECT * FROM member_keys WHERE key_id = ?", keyId);
  }

  _syncPrimaryKeySummary(memberId) {
    const keys = this.listMemberKeys(memberId);
    const first = keys[0] || null;
    this.run(
      `UPDATE members SET
        key_id = ?, key_name = ?, key_masked = ?, key_group = ?,
        claimed_at = COALESCE(claimed_at, ?),
        updated_at = ?
      WHERE id = ?`,
      first ? first.key_id : null,
      first ? first.key_name : "",
      first ? first.key_masked : "",
      first ? first.key_group : "",
      first ? first.created_at : null,
      Date.now(),
      memberId,
    );
  }

  addMemberKey({ memberId, keyId, label = "", keyName = "", keyMasked = "", keyGroup = "", createdAt = Date.now() }) {
    const existing = this.getMemberKeyByKeyId(keyId);
    if (existing) {
      this.run(
        `UPDATE member_keys SET label = ?, key_name = ?, key_masked = ?, key_group = ? WHERE key_id = ?`,
        label || existing.label || "",
        keyName || existing.key_name || "",
        keyMasked || existing.key_masked || "",
        keyGroup !== undefined ? keyGroup : existing.key_group,
        keyId,
      );
      this._syncPrimaryKeySummary(existing.member_id);
      return this.getMemberKeyByKeyId(keyId);
    }
    this.run(
      `INSERT INTO member_keys (member_id, key_id, label, key_name, key_masked, key_group, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      memberId,
      keyId,
      label || "",
      keyName || "",
      keyMasked || "",
      keyGroup || "",
      createdAt,
    );
    this._syncPrimaryKeySummary(memberId);
    return this.getMemberKeyByKeyId(keyId);
  }

  updateMemberKey(keyId, fields) {
    const row = this.getMemberKeyByKeyId(keyId);
    if (!row) return null;
    const allowed = ["label", "key_name", "key_masked", "key_group", "rotated_at", "off_pending"];
    const sets = [];
    const values = [];
    for (const col of allowed) {
      if (Object.prototype.hasOwnProperty.call(fields, col)) {
        sets.push(`${col} = ?`);
        values.push(fields[col]);
      }
    }
    if (sets.length > 0) {
      values.push(keyId);
      this.run(`UPDATE member_keys SET ${sets.join(", ")} WHERE key_id = ?`, ...values);
      this._syncPrimaryKeySummary(row.member_id);
    }
    return this.getMemberKeyByKeyId(keyId);
  }

  removeMemberKey(keyId) {
    const row = this.getMemberKeyByKeyId(keyId);
    if (!row) return null;
    this.run("DELETE FROM member_keys WHERE key_id = ?", keyId);
    this._syncPrimaryKeySummary(row.member_id);
    return row;
  }

  // --- Audit log ---
  addAudit({ actor, action, target = "", ip = "", ok = true, detail = "" }) {
    this.run(
      "INSERT INTO audit_logs (created_at, actor, action, target, ip, ok, detail) VALUES (?, ?, ?, ?, ?, ?, ?)",
      Date.now(),
      actor || "system",
      action,
      target,
      ip,
      ok ? 1 : 0,
      typeof detail === "string" ? detail.slice(0, 1000) : JSON.stringify(detail).slice(0, 1000),
    );
  }

  listAudits(limit = 200) {
    const n = Math.max(1, Math.min(500, Number(limit) || 200));
    return this.all("SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?", n);
  }

  // --- Degradation alert subscriptions ---
  getAlertSubscription(memberId) {
    return this.get("SELECT * FROM alert_subscriptions WHERE member_id = ?", memberId);
  }

  upsertAlertSubscription({
    memberId,
    enabled = false,
    models = [],
    notifyFingerprint = true,
    notifyPelican = false,
    notifyRecovery = true,
    notifySwitch = true,
    now = Date.now(),
  }) {
    const modelsJson = JSON.stringify([...new Set((models || []).map((m) => String(m || "").trim()).filter(Boolean))].slice(0, 100));
    this.run(
      `INSERT INTO alert_subscriptions (member_id, enabled, models_json, notify_fingerprint, notify_pelican, notify_recovery, notify_switch, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(member_id) DO UPDATE SET
         enabled = excluded.enabled,
         models_json = excluded.models_json,
         notify_fingerprint = excluded.notify_fingerprint,
         notify_pelican = excluded.notify_pelican,
         notify_recovery = excluded.notify_recovery,
         notify_switch = excluded.notify_switch,
         updated_at = excluded.updated_at`,
      memberId,
      enabled ? 1 : 0,
      modelsJson,
      notifyFingerprint ? 1 : 0,
      notifyPelican ? 1 : 0,
      notifyRecovery ? 1 : 0,
      notifySwitch ? 1 : 0,
      now,
    );
    return this.getAlertSubscription(memberId);
  }

  listEnabledAlertSubscriptions() {
    return this.all(
      `SELECT s.*, m.email, m.display_name, m.status AS member_status
       FROM alert_subscriptions s
       JOIN members m ON m.id = s.member_id
       WHERE s.enabled = 1
       ORDER BY s.updated_at DESC`,
    );
  }

  listAlertSubscriptionsWithMember() {
    return this.all(
      `SELECT s.*, m.email, m.display_name, m.status AS member_status
       FROM alert_subscriptions s
       JOIN members m ON m.id = s.member_id
       ORDER BY s.enabled DESC, s.updated_at DESC`,
    );
  }

  // --- Alert state machine ---
  getAlertState(stateKey) {
    return this.get("SELECT * FROM alert_states WHERE state_key = ?", stateKey);
  }

  listAlertStatesByModel(source, modelId) {
    return this.all(
      "SELECT * FROM alert_states WHERE source = ? AND model_id = ? ORDER BY updated_at DESC",
      source,
      modelId,
    );
  }

  listActiveAlertStates() {
    return this.all("SELECT source, model_id, account_label FROM alert_states WHERE alert_active = 1");
  }

  upsertAlertState({
    stateKey,
    source,
    modelId,
    accountLabel = "",
    lastStatus,
    lastRunId = "",
    lastPrediction = "",
    lastCheckedAt = 0,
    alertActive = 0,
    lastAlertAt = 0,
    updatedAt = Date.now(),
  }) {
    this.run(
      `INSERT INTO alert_states (
         state_key, source, model_id, account_label, last_status, last_run_id,
         last_prediction, last_checked_at, alert_active, last_alert_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(state_key) DO UPDATE SET
         source = excluded.source,
         model_id = excluded.model_id,
         account_label = excluded.account_label,
         last_status = excluded.last_status,
         last_run_id = excluded.last_run_id,
         last_prediction = excluded.last_prediction,
         last_checked_at = excluded.last_checked_at,
         alert_active = excluded.alert_active,
         last_alert_at = excluded.last_alert_at,
         updated_at = excluded.updated_at`,
      stateKey,
      source,
      modelId,
      accountLabel || "",
      lastStatus,
      lastRunId || "",
      lastPrediction || "",
      Number(lastCheckedAt || 0),
      alertActive ? 1 : 0,
      Number(lastAlertAt || 0),
      updatedAt,
    );
  }

  // --- Alert delivery logs ---
  addAlertLog({
    createdAt = Date.now(),
    source,
    eventType,
    modelId = "",
    accountLabel = "",
    recipient = "",
    recipientRole = "",
    ok = true,
    detail = "",
  }) {
    this.run(
      `INSERT INTO alert_logs (created_at, source, event_type, model_id, account_label, recipient, recipient_role, ok, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      createdAt,
      source,
      eventType,
      modelId || "",
      accountLabel || "",
      recipient || "",
      recipientRole || "",
      ok ? 1 : 0,
      String(detail || "").slice(0, 600),
    );
  }

  listAlertLogs(limit = 100) {
    const n = Math.max(1, Math.min(500, Number(limit) || 100));
    return this.all("SELECT * FROM alert_logs ORDER BY id DESC LIMIT ?", n);
  }

  // --- Monitor metadata KV ---
  getMonitorMeta(key) {
    const row = this.get("SELECT value FROM monitor_meta WHERE key = ?", key);
    return row ? row.value : "";
  }

  setMonitorMeta(key, value, now = Date.now()) {
    this.run(
      `INSERT INTO monitor_meta (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      key,
      String(value ?? ""),
      now,
    );
  }
}
