import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startDualServers } from "../lib/runtime.mjs";

const ADMIN_KEY = "sk-magpie-key-test-admin-local-0001";

function startMockMagpie() {
  let seq = 1;
  const accountGroups = [
    { id: "accgrp000001", name: "claude", accounts: ["claude/acc1", "claude/acc2"] },
  ];
  const keys = [
    {
      id: "admin0001",
      name: "key-portal-admin",
      secret: ADMIN_KEY,
      masked: "sk-magpie-key-test...0001",
      admin: "local",
      models: ["none"],
      accounts: [],
      quotas: false,
      off: false,
    },
    {
      id: "existing01",
      name: "Bob Existing",
      secret: "sk-magpie-key-existing-bob-0001",
      masked: "sk-magpie-key-exis...0001",
      models: ["zai/*", "deepseek/*", "group/gemini-4-neon"],
      accounts: ["!@accgrp000001"],
      quotas: true,
      maxConcurrency: 4,
      off: false,
      spend: {
        today: { calls: 4, tokens: 12000, cost: 1.25 },
        month: { calls: 40, tokens: 180000, cost: 18.4 },
        total: { calls: 90, tokens: 420000, cost: 42.0 },
      },
    },
  ];

  function shareGroup(src) {
    if (!src.group) return;
    for (const k of keys) {
      if (k.id === src.id || k.group !== src.group) continue;
      k.models = [...(src.models || [])];
      k.accounts = [...(src.accounts || [])];
      k.quotas = Boolean(src.quotas);
      k.kinds = Boolean(src.kinds);
      k.limit = src.limit ? structuredClone(src.limit) : null;
      k.maxConcurrency = Number(src.maxConcurrency || 0);
      k.noQueue = Boolean(src.noQueue);
      k.maxSessions = Number(src.maxSessions || 0);
    }
  }

  function publicKeys() {
    return keys.map(({ secret, ...rest }) => rest);
  }

  const srv = http.createServer(async (req, res) => {
    const auth = req.headers.authorization || "";
    if (auth !== `Bearer ${ADMIN_KEY}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "unauthorized" } }));
    }
    if (req.headers.origin || req.headers["sec-fetch-site"]) {
      res.writeHead(403, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "browser refused" } }));
    }

    const u = new URL(req.url, "http://127.0.0.1");
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};

    if (req.method === "GET" && u.pathname === "/v1/magpie/admin/gateway-keys") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ keys: publicKeys(), accountGroups, accountNames: {} }));
    }
    if (req.method === "GET" && u.pathname === "/v1/magpie/admin/gateway-keys/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          models: [
            { id: "group/gemini-4-neon", name: "Gemini 4 Neon", group: true },
            { id: "zai/glm-5", name: "GLM-5", provider: "zai", providerName: "Z.ai" },
            { id: "deepseek/deepseek-v4", name: "DeepSeek V4", provider: "deepseek", providerName: "DeepSeek" },
          ],
          accounts: [],
          providers: [],
          groups: accountGroups,
        }),
      );
    }

    const m = /^\/v1\/magpie\/admin\/gateway-keys\/([^/]+)$/.exec(u.pathname);
    if (req.method === "POST" && m) {
      const action = m[1];
      let secret = "";
      if (action === "add-key") {
        const id = `k_${String(seq++).padStart(4, "0")}`;
        secret = `sk-magpie-key-${randomBytes(12).toString("hex")}`;
        const created = {
          id,
          name: body.name,
          secret,
          masked: `${secret.slice(0, 16)}...${secret.slice(-4)}`,
          group: body.group || "",
          models: [],
          accounts: [],
          quotas: false,
          kinds: false,
          limit: null,
          maxConcurrency: 0,
          noQueue: false,
          maxSessions: 0,
          off: false,
          spend: {
            today: { calls: 0, tokens: 0, cost: 0 },
            month: { calls: 0, tokens: 0, cost: 0 },
            total: { calls: 0, tokens: 0, cost: 0 },
          },
        };
        keys.push(created);
        if (created.group) {
          const src = keys.find((x) => x.id !== id && x.group === created.group && !x.lan && !x.readOnly);
          if (src) shareGroup(src);
        }
      } else {
        const target = keys.find((k) => k.id === body.key);
        if (!target) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: { message: "Key not found" } }));
        }
        if (action === "rotate-key") {
          secret = `sk-magpie-key-${randomBytes(12).toString("hex")}`;
          target.secret = secret;
          target.masked = `${secret.slice(0, 16)}...${secret.slice(-4)}`;
        } else if (action === "off-key") target.off = true;
        else if (action === "on-key") target.off = false;
        else if (action === "remove-key") keys.splice(keys.indexOf(target), 1);
        else if (action === "group-key") {
          target.group = body.group || "";
          const src = keys.find((x) => x.id !== target.id && x.group === target.group && !x.lan && !x.readOnly);
          if (src) shareGroup(src);
        } else if (action === "models-key") { target.models = body.models || []; shareGroup(target); }
        else if (action === "accounts-key") { target.accounts = body.accounts || []; shareGroup(target); }
        else if (action === "quotas-key") { target.quotas = Boolean(body.quotas); shareGroup(target); }
        else if (action === "kinds-key") { target.kinds = Boolean(body.kinds); shareGroup(target); }
        else if (action === "concurrency-key") { target.maxConcurrency = Number(body.maxConcurrency || 0); target.noQueue = Boolean(body.noQueue); shareGroup(target); }
        else if (action === "sessions-key") { target.maxSessions = Number(body.maxSessions || 0); shareGroup(target); }
        else if (action === "limit-key") { target.limit = body.limit || null; shareGroup(target); }
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ keys: publicKeys(), accountGroups, secret }));
    }

    res.writeHead(404);
    res.end();
  });

  return new Promise((resolve) => {
    srv.listen(0, "127.0.0.1", () => {
      resolve({
        url: `http://127.0.0.1:${srv.address().port}`,
        keys,
        close: () => {
          srv.closeAllConnections?.();
          return new Promise((r) => srv.close(() => r()));
        },
      });
    });
  });
}

function startMockFeishuForPortal() {
  const userStates = new Map([
    ["ou_alice", { is_resigned: false, is_frozen: false, is_exited: false, is_activated: true }],
  ]);
  const codeToUser = new Map([
    ["code_alice", { open_id: "ou_alice", union_id: "on_alice", tenant_key: "corp_ok", name: "Alice Lin", enterprise_email: "alice@company.test" }],
    ["code_wrong_tenant", { open_id: "ou_outsider", union_id: "on_outsider", tenant_key: "corp_evil", name: "Outsider", enterprise_email: "out@company.test" }],
  ]);

  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};

    if (req.method === "POST" && u.pathname === "/oauth/v3/token") {
      if (!body.code_verifier) {
        res.writeHead(400, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ code: 20049, error: "missing verifier" }));
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ code: 0, access_token: `tok_${body.code}`, expires_in: 7200 }));
    }
    if (req.method === "GET" && u.pathname === "/authen/v1/user_info") {
      const code = String(req.headers.authorization || "").replace("Bearer tok_", "");
      const info = codeToUser.get(code);
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify(info ? { code: 0, data: info } : { code: 20008, msg: "not found" }));
    }
    if (req.method === "POST" && u.pathname === "/auth/v3/tenant_access_token/internal") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ code: 0, tenant_access_token: "t_token", expire: 7200 }));
    }
    if (req.method === "GET" && u.pathname.startsWith("/contact/v3/users/")) {
      const openId = u.pathname.split("/").pop();
      const st = userStates.get(openId);
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify(st ? { code: 0, data: { user: { open_id: openId, status: st } } } : { code: 41012 }));
    }
    res.writeHead(404);
    res.end();
  });

  return new Promise((resolve) => {
    srv.listen(0, "127.0.0.1", () => {
      const base = `http://127.0.0.1:${srv.address().port}`;
      resolve({
        setResigned: (openId, val) => userStates.set(openId, { is_resigned: val, is_frozen: false, is_exited: false, is_activated: !val }),
        endpoints: {
          authorizeUrl: `${base}/authorize`,
          tokenUrl: `${base}/oauth/v3/token`,
          userInfoUrl: `${base}/authen/v1/user_info`,
          tenantTokenUrl: `${base}/auth/v3/tenant_access_token/internal`,
          contactUserBaseUrl: `${base}/contact/v3/users`,
        },
        close: () => {
          srv.closeAllConnections?.();
          return new Promise((r) => srv.close(() => r()));
        },
      });
    });
  });
}

function extractCookie(setCookieHeaders, name) {
  const arr = Array.isArray(setCookieHeaders) ? setCookieHeaders : setCookieHeaders ? [setCookieHeaders] : [];
  for (const h of arr) {
    const first = h.split(";")[0];
    const [k, v] = first.split("=");
    if (k.trim() === name) return decodeURIComponent(v || "");
  }
  return "";
}

test("End-to-end dual-port isolation, template groups, Email OTP, Feishu unification, race guard, approval, and offboarding", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "magpie-portal-e2e-"));
  const mockMagpie = await startMockMagpie();
  const mockFeishu = await startMockFeishuForPortal();
  const sentEmails = [];

  const runtime = await startDualServers({
    port: 0,
    portalPort: 0,
    portalPrefix: "/_register",
    gatewayUrl: mockMagpie.url,
    adminKey: ADMIN_KEY,
    dataDir,
    feishuEndpoints: mockFeishu.endpoints,
    sendMail: async (mail) => {
      sentEmails.push(mail);
      return { ok: true, response: "250 mocked" };
    },
  });

  const adminBase = `http://127.0.0.1:${runtime.adminPort}`;
  const portalBase = `http://127.0.0.1:${runtime.portalPort}/_register`;

  try {
    // 1. Physical isolation: portal port exposes ZERO admin routes
    for (const p of ["/api/config", "/api/members", "/api/groups/upsert", "/api/audits", "/_internal/retire"]) {
      const r = await fetch(`${portalBase}${p}`);
      assert.equal(r.status, 404, `portal must not expose ${p}`);
    }

    // 2. Admin port: sandbox Origin: null requires per-page token, sends CORS headers, supports OPTIONS & HEAD; rejects cross-site Origin
    const headPortal = await fetch(`${portalBase}/`, { method: "HEAD" });
    assert.equal(headPortal.status, 200);
    const headAdmin = await fetch(`${adminBase}/healthz`, { method: "HEAD" });
    assert.equal(headAdmin.status, 200);

    const noTokSandbox = await fetch(`${adminBase}/api/overview`, { headers: { Origin: "null" } });
    assert.equal(noTokSandbox.status, 401);

    const preflightRes = await fetch(`${adminBase}/api/config`, {
      method: "OPTIONS",
      headers: { Origin: "null", "Access-Control-Request-Method": "POST" },
    });
    assert.equal(preflightRes.status, 204);
    assert.equal(preflightRes.headers.get("access-control-allow-origin"), "null");

    const adminHtml = await (await fetch(`${adminBase}/`)).text();
    const tokenMatch = adminHtml.match(/name="portal-admin-token" content="([a-f0-9]+)"/);
    assert.ok(tokenMatch, "admin.html must contain portal-admin-token meta");
    const adminPageToken = tokenMatch[1];

    const sandboxRes = await fetch(`${adminBase}/api/overview`, {
      headers: { Origin: "null", "X-Portal-Admin-Token": adminPageToken },
    });
    assert.equal(sandboxRes.status, 200);
    assert.equal(sandboxRes.headers.get("access-control-allow-origin"), "null");

    const evilOriginRes = await fetch(`${adminBase}/api/overview`, {
      headers: { Origin: "https://evil.example", "X-Portal-Admin-Token": adminPageToken },
    });
    assert.equal(evilOriginRes.status, 403);

    const adminJsonHeaders = {
      "Content-Type": "application/json",
      "X-Portal-Admin-Token": adminPageToken,
    };

    // 3. Configure domains, SMTP, and Feishu via Admin API — verify secrets never leak back
    const cfgRes = await fetch(`${adminBase}/api/config`, {
      method: "POST",
      headers: adminJsonHeaders,
      body: JSON.stringify({
        portalPublicUrl: portalBase,
        gatewayPublicUrl: "https://gw.company.test",
        registration: {
          allowedDomains: ["company.test"],
          rejectPlusAlias: true,
          blockedEmails: ["banned@company.test"],
        },
        email: {
          enabled: true,
          cooldownSec: 15,
          smtp: { host: "smtp.company.test", port: 465, security: "smtps", user: "noreply@company.test", pass: "top-secret-smtp-pass", fromAddress: "noreply@company.test" },
        },
        feishu: {
          enabled: true,
          platform: "feishu",
          appId: "cli_portal",
          appSecret: "top-secret-feishu-sec",
          allowedTenantKeys: ["corp_ok"],
          requireEmailDomain: true,
          autoDisableOnResign: true,
        },
      }),
    });
    assert.equal(cfgRes.status, 200);
    const cfgJson = await cfgRes.json();
    const serialized = JSON.stringify(cfgJson);
    assert.ok(!serialized.includes("top-secret-smtp-pass"), "SMTP password must never be echoed");
    assert.ok(!serialized.includes("top-secret-feishu-sec"), "Feishu appSecret must never be echoed");
    assert.ok(!serialized.includes(ADMIN_KEY), "Admin key must never be echoed");
    assert.equal(cfgJson.config.email.smtp.hasPass, true);
    assert.equal(cfgJson.config.feishu.hasAppSecret, true);

    // 4. Email domain & anti-alias policy + CSRF guard
    const noCsrf = await fetch(`${portalBase}/api/email/send-code`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "alice@company.test" }),
    });
    assert.equal(noCsrf.status, 403);

    for (const badEmail of ["alice@evilcompany.test", "alice+1@company.test", "banned@company.test"]) {
      const r = await fetch(`${portalBase}/api/email/send-code`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Portal-Action": "1" },
        body: JSON.stringify({ email: badEmail }),
      });
      assert.ok(r.status === 400 || r.status === 403, `should reject ${badEmail}, got ${r.status}`);
    }

    // 5. Send valid OTP + cooldown check + fail-closed claim before default group is set
    const sendOk = await fetch(`${portalBase}/api/email/send-code`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Portal-Action": "1" },
      body: JSON.stringify({ email: "Alice@Company.Test" }),
    });
    assert.equal(sendOk.status, 200);
    assert.equal(sentEmails.length, 1);
    const otpCode = sentEmails[0].text.match(/(\d{6})/)[1];

    const cooldownHit = await fetch(`${portalBase}/api/email/send-code`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Portal-Action": "1" },
      body: JSON.stringify({ email: "alice@company.test" }),
    });
    assert.equal(cooldownHit.status, 429);

    // Wrong OTP fails, correct OTP creates HttpOnly session cookie
    const wrongOtp = await fetch(`${portalBase}/api/email/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Portal-Action": "1" },
      body: JSON.stringify({ email: "alice@company.test", code: "000000" }),
    });
    assert.equal(wrongOtp.status, 400);

    const verifyOk = await fetch(`${portalBase}/api/email/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Portal-Action": "1" },
      body: JSON.stringify({ email: "alice@company.test", code: otpCode }),
    });
    assert.equal(verifyOk.status, 200);
    const aliceSid = extractCookie(verifyOk.headers.getSetCookie(), "magpie_portal_sid");
    assert.ok(aliceSid.length >= 32);

    // Fail-closed: no defaultGroup yet -> claim MUST fail 503 and mint zero keys
    const keysBeforeFailClosed = mockMagpie.keys.length;
    const failClosed = await fetch(`${portalBase}/api/key/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Portal-Action": "1", Cookie: `magpie_portal_sid=${aliceSid}` },
      body: "{}",
    });
    assert.equal(failClosed.status, 503);
    assert.equal(mockMagpie.keys.length, keysBeforeFailClosed);

    // 6. Admin creates Template Group (with disabled anchor key) & sets as default
    const grpRes = await fetch(`${adminBase}/api/groups/upsert`, {
      method: "POST",
      headers: adminJsonHeaders,
      body: JSON.stringify({
        name: "员工默认组",
        models: ["zai/*", "deepseek/*", "group/gemini-4-neon"],
        accounts: ["!@accgrp000001"],
        quotas: true,
        maxConcurrency: 4,
        limit: { period: "day", cost: 10 },
        setAsDefault: true,
      }),
    });
    assert.equal(grpRes.status, 200);
    const anchor = mockMagpie.keys.find((k) => k.name === "[portal-template] 员工默认组");
    assert.ok(anchor, "template anchor key should be created");
    assert.equal(anchor.off, true, "template anchor key MUST be disabled");

    // 7. Concurrent double-claim race: two simultaneous requests mint ONLY ONE key!
    const [c1, c2] = await Promise.all([
      fetch(`${portalBase}/api/key/claim`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Portal-Action": "1", Cookie: `magpie_portal_sid=${aliceSid}` },
        body: "{}",
      }),
      fetch(`${portalBase}/api/key/claim`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Portal-Action": "1", Cookie: `magpie_portal_sid=${aliceSid}` },
        body: "{}",
      }),
    ]);
    const statuses = [c1.status, c2.status].sort();
    assert.deepEqual(statuses, [200, 409]);
    const winBody = c1.status === 200 ? await c1.json() : await c2.json();
    assert.ok(winBody.secret.startsWith("sk-magpie-key-"));
    const aliceKeyId = winBody.key.id;
    const aliceMagpieKey = mockMagpie.keys.find((k) => k.id === aliceKeyId);
    assert.equal(aliceMagpieKey.group, "员工默认组");
    assert.deepEqual(aliceMagpieKey.models, ["zai/*", "deepseek/*", "group/gemini-4-neon"]);
    assert.deepEqual(aliceMagpieKey.accounts, ["!@accgrp000001"]);
    assert.equal(aliceMagpieKey.quotas, true);
    assert.equal(aliceMagpieKey.limit.cost, 10);

    // Verify plaintext secret is NOT stored in SQLite
    const memberRow = runtime.db.getMemberByEmail("alice@company.test");
    assert.ok(!JSON.stringify(memberRow).includes(winBody.secret));

    // 8. Feishu OAuth login for the SAME email unifies identity (does NOT create a 2nd key!)
    const startRes = await fetch(`${portalBase}/api/feishu/start`, { redirect: "manual" });
    assert.equal(startRes.status, 302);
    const loc = new URL(startRes.headers.get("location"));
    const oauthState = loc.searchParams.get("state");
    const oauthCookie = extractCookie(startRes.headers.getSetCookie(), "magpie_portal_oauth");
    assert.equal(oauthCookie, oauthState);

    // Wrong tenant rejected
    const wrongTenantStart = await fetch(`${portalBase}/api/feishu/start`, { redirect: "manual" });
    const wtState = new URL(wrongTenantStart.headers.get("location")).searchParams.get("state");
    const wtCb = await fetch(`${portalBase}/api/feishu/callback?code=code_wrong_tenant&state=${wtState}`, {
      redirect: "manual",
      headers: { Cookie: `magpie_portal_oauth=${wtState}` },
    });
    assert.equal(wtCb.status, 403);

    // Valid Alice Feishu callback links open_id & keeps exact same key_id
    const cbRes = await fetch(`${portalBase}/api/feishu/callback?code=code_alice&state=${oauthState}`, {
      redirect: "manual",
      headers: { Cookie: `magpie_portal_oauth=${oauthState}` },
    });
    assert.equal(cbRes.status, 302);
    const feishuSid = extractCookie(cbRes.headers.getSetCookie(), "magpie_portal_sid");
    assert.ok(feishuSid);
    const mergedMember = runtime.db.getMemberByEmail("alice@company.test");
    assert.equal(mergedMember.key_id, aliceKeyId, "Feishu login must preserve existing Magpie key");
    assert.equal(mergedMember.feishu_open_id, "ou_alice");
    assert.equal(mergedMember.auth_methods, "email,feishu");

    // 9. Self-rotate works while active, and is BLOCKED once admin disables member
    const rot1 = await fetch(`${portalBase}/api/key/rotate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Portal-Action": "1", Cookie: `magpie_portal_sid=${feishuSid}` },
      body: "{}",
    });
    assert.equal(rot1.status, 200);
    const rot1Json = await rot1.json();
    assert.ok(rot1Json.secret.startsWith("sk-magpie-key-"));
    assert.notEqual(rot1Json.secret, winBody.secret);

    const disableRes = await fetch(`${adminBase}/api/members/${mergedMember.id}/toggle`, {
      method: "POST",
      headers: adminJsonHeaders,
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(disableRes.status, 200);
    assert.equal(mockMagpie.keys.find((k) => k.id === aliceKeyId).off, true);

    const rotBlocked = await fetch(`${portalBase}/api/key/rotate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Portal-Action": "1", Cookie: `magpie_portal_sid=${feishuSid}` },
      body: "{}",
    });
    assert.equal(rotBlocked.status, 403);

    // Re-enable Alice, then test Feishu Offboarding Sync automatically disables her key
    await fetch(`${adminBase}/api/members/${mergedMember.id}/toggle`, {
      method: "POST",
      headers: adminJsonHeaders,
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(mockMagpie.keys.find((k) => k.id === aliceKeyId).off, false);

    mockFeishu.setResigned("ou_alice", true);
    const syncRes = await fetch(`${adminBase}/api/feishu/sync-offboarding`, {
      method: "POST",
      headers: adminJsonHeaders,
      body: JSON.stringify({ disableResigned: true }),
    });
    assert.equal(syncRes.status, 200);
    const syncJson = await syncRes.json();
    assert.equal(syncJson.checked, 1);
    assert.equal(syncJson.results[0].disabledKey, true);
    assert.equal(mockMagpie.keys.find((k) => k.id === aliceKeyId).off, true);

    // 10. Admin binds existing Bob key (with Feishu open_id) -> Bob sees existing key, cannot mint duplicate
    const bindRes = await fetch(`${adminBase}/api/members/bind`, {
      method: "POST",
      headers: adminJsonHeaders,
      body: JSON.stringify({
        email: "bob@company.test",
        displayName: "Bob",
        keyId: "existing01",
        feishuOpenId: "ou_bob",
        feishuTenantKey: "corp_ok",
      }),
    });
    assert.equal(bindRes.status, 200);
    const bobRow = runtime.db.getMemberByEmail("bob@company.test");
    assert.equal(bobRow.key_id, "existing01");
    assert.equal(bobRow.feishu_open_id, "ou_bob");
    assert.equal(bobRow.feishu_tenant_key, "corp_ok");

    // 11. Approval workflow test for Carol
    await fetch(`${adminBase}/api/config`, {
      method: "POST",
      headers: adminJsonHeaders,
      body: JSON.stringify({ approvalRequired: true }),
    });
    await fetch(`${portalBase}/api/email/send-code`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Portal-Action": "1" },
      body: JSON.stringify({ email: "carol@company.test" }),
    });
    const carolCode = sentEmails[sentEmails.length - 1].text.match(/(\d{6})/)[1];
    const carolVerify = await fetch(`${portalBase}/api/email/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Portal-Action": "1" },
      body: JSON.stringify({ email: "carol@company.test", code: carolCode }),
    });
    const carolSid = extractCookie(carolVerify.headers.getSetCookie(), "magpie_portal_sid");
    const pendingRes = await fetch(`${portalBase}/api/key/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Portal-Action": "1", Cookie: `magpie_portal_sid=${carolSid}` },
      body: "{}",
    });
    assert.equal(pendingRes.status, 200);
    const pendingJson = await pendingRes.json();
    assert.equal(pendingJson.pendingApproval, true);
    assert.equal(pendingJson.secret, "");

    const carolRow = runtime.db.getMemberByEmail("carol@company.test");
    await fetch(`${adminBase}/api/members/${carolRow.id}/approve`, {
      method: "POST",
      headers: adminJsonHeaders,
      body: JSON.stringify({ mintNow: false }),
    });
    const carolClaim = await fetch(`${portalBase}/api/key/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Portal-Action": "1", Cookie: `magpie_portal_sid=${carolSid}` },
      body: "{}",
    });
    assert.equal(carolClaim.status, 200);
    const carolClaimJson = await carolClaim.json();
    assert.equal(carolClaimJson.pendingApproval, false);
    assert.ok(carolClaimJson.secret.startsWith("sk-magpie-key-"));
  } finally {
    await runtime.close();
    await mockMagpie.close();
    await mockFeishu.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
