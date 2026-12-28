import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { keyAllowsAccountCard, keyAllowsModel, modelAllowed } from "../lib/hub-service.mjs";
import { startDualServers } from "../lib/runtime.mjs";

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

function extractCookie(setCookies, name) {
  const list = Array.isArray(setCookies) ? setCookies : [setCookies].filter(Boolean);
  for (const h of list) {
    const m = new RegExp(`^${name}=([^;]+)`).exec(String(h || ""));
    if (m) return m[1];
  }
  return "";
}

async function createMockGatewayAndAdmin(adminKey) {
  const keys = [
    {
      id: "k_alice",
      name: "Alice",
      secret: "sk-magpie-key-alice-111111",
      masked: "sk-magpie-key-…111111",
      group: "员工默认组",
      models: ["codex/*", "claude/*", "deepseek/*"],
      accounts: ["!@grp_claude"],
      quotas: true,
      off: false,
    },
    {
      id: "k_bob",
      name: "Bob",
      secret: "sk-magpie-key-bob-222222",
      masked: "sk-magpie-key-…222222",
      group: "外部访客组",
      models: ["deepseek/*"],
      accounts: ["!@grp_claude"],
      quotas: true,
      off: false,
    },
  ];
  const accountGroups = [
    { id: "grp_claude", name: "claude", accounts: ["claude/hash_claude_1"] },
  ];
  const allModels = [
    { id: "codex/gpt-5.4", display_name: "GPT-5.4", owned_by: "codex", context_length: 256000 },
    { id: "claude/claude-opus-4-6", display_name: "Claude Opus", owned_by: "claude", context_length: 200000 },
    { id: "deepseek/deepseek-v4", display_name: "DeepSeek V4", owned_by: "deepseek", context_length: 128000 },
  ];
  const allQuotaCards = [
    { provider: "codex", name: "Codex", user: "codex-active@vendor.test", plan: "pro", windows: [{ label: "5h", remaining: 80 }] },
    { provider: "claude", name: "Claude", user: "claude-secret@vendor.test", plan: "ultra", windows: [{ label: "5h", remaining: 60 }] },
    { provider: "deepseek", name: "DeepSeek", user: "", plan: "api", windows: [{ label: "day", remaining: 95 }] },
  ];
  const seenXff = [];

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const auth = req.headers.authorization || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    const xff = req.headers["x-forwarded-for"] || "";
    if (xff) seenXff.push({ path: url.pathname, xff });

    const json = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };

    if (url.pathname === "/v1/magpie/admin/gateway-keys" && req.method === "GET") {
      if (token !== adminKey) return json(401, { error: "unauthorized" });
      return json(200, { keys, accountGroups, accountNames: {} });
    }

    // Remote Hub / Gateway endpoints
    const callerKey = token ? keys.find((k) => k.secret === token) : null;
    if (token && !callerKey) return json(401, { error: "invalid key" });

    if (url.pathname === "/v1/magpie/limit") {
      if (!callerKey) return json(401, { error: "key required" });
      return json(200, { key: callerKey.name, quotas: callerKey.quotas, limited: false, heldTo: callerKey.models });
    }
    if (url.pathname === "/v1/magpie/me") {
      if (!callerKey) return json(401, { error: "key required" });
      return json(200, { name: callerKey.name, version: "0.1.9999", usage: {}, limits: [], topModels: [] });
    }
    if (url.pathname === "/v1/models") {
      const list = callerKey
        ? allModels.filter((m) => keyAllowsModel(callerKey, m.id, accountGroups))
        : allModels;
      return json(200, { data: list });
    }
    if (url.pathname === "/v1/magpie/quotas/cards") {
      const list = callerKey
        ? allQuotaCards.filter((c) => c.provider !== "claude")
        : allQuotaCards;
      return json(200, { data: list });
    }
    return json(404, { error: "not found" });
  });

  const port = await listen(server);
  return { url: `http://127.0.0.1:${port}`, seenXff, close: () => close(server) };
}

async function createMockFingerprintService() {
  const token = "fp_test_token_1234567890";
  const jobs = [];
  const startedPayloads = [];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const json = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (url.pathname === "/_fingerprint/health") {
      return json(200, { ok: true, version: "0.2.10" });
    }
    if (url.pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><script>window.__FINGERPRINT__=${JSON.stringify({ token })}</script></head><body></body></html>`);
      return;
    }
    if (req.headers.authorization !== `Bearer ${token}`) {
      return json(401, { error: "Unauthorized" });
    }
    if (url.pathname === "/api/models" && req.method === "GET") {
      return json(200, {
        models: [
          { id: "codex/gpt-5.4", name: "GPT-5.4", provider: "codex" },
          { id: "claude/claude-opus-4-6", name: "Claude Opus", provider: "claude" },
        ],
        accounts: [
          { id: "codex-active@vendor.test", name: "codex-active@vendor.test", provider: "codex" },
          { id: "codex-paused@vendor.test", name: "codex-paused@vendor.test", provider: "codex" },
        ],
      });
    }
    if (url.pathname === "/api/jobs" && req.method === "GET") {
      return json(200, jobs);
    }
    if (url.pathname === "/api/jobs" && req.method === "POST") {
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      startedPayloads.push(body);
      const job = { id: `job_${startedPayloads.length}`, state: "completed", config: body };
      jobs.push(job);
      return json(200, job);
    }
    return json(404, { error: "not found" });
  });

  const port = await listen(server);
  return { url: `http://127.0.0.1:${port}`, startedPayloads, close: () => close(server) };
}

test("modelAllowed and keyAllowsAccountCard respect globs, regex, and login hash-to-email aliases", () => {
  assert.equal(modelAllowed(["codex/*", "deepseek/deepseek-v4"], "codex/gpt-5.4"), true);
  assert.equal(modelAllowed(["codex/*"], "claude/claude-opus-4-6"), false);
  assert.equal(modelAllowed(["-"], "codex/gpt-5.4"), false);
  assert.equal(modelAllowed(["re:^claude/"], "claude/claude-opus-4-6"), true);

  const accountGroups = [{ id: "grp_claude", name: "claude", accounts: ["claude/hash_claude_1"] }];
  const aliases = new Map([
    ["claude/claude-secret@vendor.test", new Set(["claude/hash_claude_1"])],
    ["claude/hash_claude_1", new Set(["claude/claude-secret@vendor.test"])],
  ]);
  const key = { off: false, quotas: true, accounts: ["!@grp_claude"] };

  // Excluded Claude account card identified by email must be blocked via loginAliases!
  assert.equal(
    keyAllowsAccountCard(key, { provider: "claude", user: "claude-secret@vendor.test" }, accountGroups, aliases),
    false,
  );
  // Non-excluded Codex card remains allowed
  assert.equal(
    keyAllowsAccountCard(key, { provider: "codex", user: "codex-active@vendor.test" }, accountGroups, aliases),
    true,
  );
});

test("v0.3.0 Unified Hub (/_hub compat + logged-in overview), Degradation Alert Engine, Member Subscriptions, and Scheduled Fingerprint Runner", async () => {
  const configDir = mkdtempSync(join(tmpdir(), "magpie-team-cfg-"));
  const dataDir = join(configDir, "key-portal");
  const fpJobsDir = join(configDir, "fingerprint", "jobs");
  const pelicanDir = join(configDir, "pelican-bench");
  mkdirSync(fpJobsDir, { recursive: true });
  mkdirSync(pelicanDir, { recursive: true });

  // Seed logins.json (with hash id <-> email alias and one paused account) & providers.json
  writeFileSync(
    join(configDir, "logins.json"),
    JSON.stringify([
      { id: "hash_claude_1", agent: "claude", user: "claude-secret@vendor.test", on: true, paused: false },
      { id: "hash_codex_1", agent: "codex", user: "codex-active@vendor.test", on: true, paused: false },
      { id: "hash_codex_2", agent: "codex", user: "codex-paused@vendor.test", on: true, paused: true },
    ]),
  );
  writeFileSync(
    join(configDir, "providers.json"),
    JSON.stringify({
      providers: [
        { id: "codex", name: "Codex", onlyAgents: ["codex", "omp"] },
        { id: "claude", name: "Claude" },
        { id: "deepseek", name: "DeepSeek" },
      ],
      groups: [],
    }),
  );

  // Seed a historical (pre-startup) suspect fingerprint job -> MUST be seeded silently without spamming!
  const oldTs = new Date(Date.now() - 3_600_000).toISOString();
  writeFileSync(
    join(fpJobsDir, "job-old-baseline.json"),
    JSON.stringify({
      id: "oldbase01",
      createdAt: oldTs,
      finishedAt: oldTs,
      state: "completed",
      results: [
        {
          state: "completed",
          target: { model: "codex/gpt-5.4", account: "codex-active@vendor.test" },
          analysis: { decision: "scored", prediction: "gpt-5.4", results: [{ model: "gpt-5.4", probability: 0.99, score: 1.0 }] },
          samples: [],
        },
      ],
    }),
  );

  // Seed Pelican monitor.json with a completed artwork
  const pelTs = Date.now() - 120_000;
  writeFileSync(
    join(pelicanDir, "monitor.json"),
    JSON.stringify({
      config: { enabled: true, intervalMs: 3_600_000 },
      nextRunAt: Date.now() + 3_000_000,
      history: [{ id: "pelrun1", source: "scheduled", startedAt: pelTs - 5000, endedAt: pelTs, results: [{ model: { id: "codex/gpt-5.4" }, status: "completed", startedAt: pelTs - 5000, endedAt: pelTs }] }],
      health: [
        {
          model: { id: "codex/gpt-5.4", name: "GPT-5.4", provider: "codex" },
          status: "completed",
          checkedAt: pelTs,
          lastArtwork: {
            kind: "html",
            savedAt: pelTs,
            code: "<!doctype html><html><head><title>Pelican Ride V1</title></head><body><svg></svg></body></html>",
          },
        },
      ],
    }),
  );

  const ADMIN_KEY = "sk-magpie-key-admin-local-test";
  const mockGw = await createMockGatewayAndAdmin(ADMIN_KEY);
  const mockFp = await createMockFingerprintService();
  const sentEmails = [];

  const runtime = await startDualServers({
    port: 0,
    portalPort: 0,
    portalPrefix: "/_register",
    hubPrefix: "/_hub",
    gatewayUrl: mockGw.url,
    fingerprintUrl: mockFp.url,
    adminKey: ADMIN_KEY,
    configDir,
    dataDir,
    disableMonitorTimer: true,
    sendMail: async (msg) => {
      sentEmails.push(msg);
      return { ok: true };
    },
  });

  try {
    const adminBase = `http://127.0.0.1:${runtime.adminPort}`;
    const portalOrigin = `http://127.0.0.1:${runtime.portalPort}`;
    const portalBase = `${portalOrigin}/_register`;
    const hubBase = `${portalOrigin}/_hub`;

    const adminHtml = await (await fetch(`${adminBase}/`)).text();
    const adminToken = adminHtml.match(/name="portal-admin-token" content="([^"]+)"/)[1];
    const adminHeaders = { "X-Portal-Admin-Token": adminToken, "Content-Type": "application/json" };

    // 1. Configure SMTP, domains, monitor admin email, and scheduled fingerprint
    const cfgRes = await fetch(`${adminBase}/api/config`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        registration: { allowedDomains: ["company.test"], externalEmailMode: "approval" },
        email: {
          enabled: true,
          smtp: { host: "smtp.test", port: 465, security: "smtps", user: "bot@company.test", pass: "secret", fromAddress: "bot@company.test" },
        },
        monitor: {
          enabled: true,
          alertCooldownMin: 120,
          notifyOnRecovery: true,
          pelicanAlertsEnabled: true,
          adminEmails: ["admin@company.test"],
          allowMemberSubscribe: true,
          fingerprintUrl: mockFp.url,
          schedule: {
            enabled: true,
            intervalHours: 6,
            models: ["codex/gpt-5.4"],
            perAccount: true,
          },
        },
      }),
    });
    assert.equal(cfgRes.status, 200);

    // 2. Bind Alice (codex+claude+deepseek, !@grp_claude) and Bob (deepseek only, !@grp_claude)
    await fetch(`${adminBase}/api/members/bind`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ email: "alice@company.test", displayName: "Alice", keyId: "k_alice" }),
    });
    await fetch(`${adminBase}/api/members/bind`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ email: "bob@partner.org", displayName: "Bob", keyId: "k_bob" }),
    });
    // Auto-isExternal check on adminBindExistingKey!
    assert.equal(runtime.db.getMemberByEmail("alice@company.test").is_external, 0);
    assert.equal(runtime.db.getMemberByEmail("bob@partner.org").is_external, 1);

    // 3. Verify dual-port isolation: monitor endpoints MUST NOT exist on public port (:3497)
    assert.equal((await fetch(`${portalBase}/api/monitor/status`)).status, 404);
    assert.equal((await fetch(`${hubBase}/api/monitor/status`)).status, 404);

    // 4. Verify backward-compatible /_hub/* endpoints with Bearer key & non-loopback X-Forwarded-For
    assert.equal((await fetch(`${hubBase}/healthz`)).status, 200);
    assert.equal((await fetch(`${hubBase}/api/overview`)).status, 401);
    const hubOvRes = await fetch(`${hubBase}/api/overview`, {
      headers: { Authorization: "Bearer sk-magpie-key-alice-111111" },
    });
    assert.equal(hubOvRes.status, 200);
    const hubOv = await hubOvRes.json();
    assert.equal(hubOv.hubAvailable, true);
    assert.equal(hubOv.models.length, 3);
    assert.equal(hubOv.quality.fingerprints[0].model, "codex/gpt-5.4");
    assert.equal(hubOv.quality.pelicans[0].artworkTitle, "Pelican Ride V1");
    assert.ok(mockGw.seenXff.some((x) => x.path === "/v1/magpie/limit" && x.xff === "198.51.100.1"));

    // Bob cannot view codex/gpt-5.4 Pelican artwork (403)
    const bobArtRes = await fetch(`${hubBase}/api/pelican-artwork?model=codex/gpt-5.4`, {
      headers: { Authorization: "Bearer sk-magpie-key-bob-222222" },
    });
    assert.equal(bobArtRes.status, 403);
    const aliceArtRes = await fetch(`${hubBase}/api/pelican-artwork?model=codex/gpt-5.4`, {
      headers: { Authorization: "Bearer sk-magpie-key-alice-111111" },
    });
    assert.equal(aliceArtRes.status, 200);
    assert.match((await aliceArtRes.json()).code, /Pelican Ride V1/);

    // 5. Log in Alice & Bob via email OTP and verify unified Portal /api/hub/overview + /api/subscriptions
    const loginEmail = async (email) => {
      await fetch(`${portalBase}/api/email/send-code`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Portal-Action": "1" },
        body: JSON.stringify({ email }),
      });
      const code = sentEmails.at(-1).text.match(/(\d{6})/)[1];
      const vRes = await fetch(`${portalBase}/api/email/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Portal-Action": "1" },
        body: JSON.stringify({ email, code }),
      });
      assert.equal(vRes.status, 200);
      return extractCookie(vRes.headers.getSetCookie(), "magpie_portal_sid");
    };

    const aliceSid = await loginEmail("alice@company.test");
    const bobSid = await loginEmail("bob@partner.org");
    sentEmails.length = 0; // clear OTP emails

    // Alice's unified overview excludes BOTH the !@grp_claude quota card AND claude/* models (zero active claude accounts left)!
    const aliceOvRes = await fetch(`${portalBase}/api/hub/overview`, {
      headers: { Cookie: `magpie_portal_sid=${aliceSid}` },
    });
    assert.equal(aliceOvRes.status, 200);
    const aliceOv = await aliceOvRes.json();
    assert.equal(aliceOv.models.length, 2);
    assert.equal(aliceOv.models.some((m) => m.provider === "claude"), false);
    assert.equal(aliceOv.quotas.cards.some((c) => c.provider === "claude"), false);
    assert.equal(aliceOv.quotas.cards.some((c) => c.provider === "codex"), true);

    // Both Alice & Bob enable self-service degradation subscriptions (all permitted models)
    const aliceSubRes = await fetch(`${portalBase}/api/subscriptions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Portal-Action": "1", Cookie: `magpie_portal_sid=${aliceSid}` },
      body: JSON.stringify({ enabled: true, models: [], notifyFingerprint: true, notifyPelican: true, notifyRecovery: true }),
    });
    assert.equal(aliceSubRes.status, 200);
    const bobSubRes = await fetch(`${portalBase}/api/subscriptions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Portal-Action": "1", Cookie: `magpie_portal_sid=${bobSid}` },
      body: JSON.stringify({ enabled: true, models: [], notifyFingerprint: true, notifyPelican: true, notifyRecovery: true }),
    });
    assert.equal(bobSubRes.status, 200);

    // 6. Seed baseline silently via first pollOnce -> 0 emails sent
    const seedPoll = await runtime.monitorService.pollOnce({ allowSchedule: false });
    assert.equal(seedPoll.sent, 0);
    assert.equal(sentEmails.length, 0);

    // 7. New suspect fingerprint job arrives for codex/gpt-5.4 on active account!
    const degTs = new Date(Date.now() + 5000).toISOString();
    writeFileSync(
      join(fpJobsDir, "job-degraded-1.json"),
      JSON.stringify({
        id: "degjob001",
        createdAt: degTs,
        finishedAt: degTs,
        state: "completed",
        results: [
          {
            state: "completed",
            target: { model: "codex/gpt-5.4", account: "codex-active@vendor.test" },
            analysis: {
              decision: "scored",
              prediction: "gpt-4o-mini",
              results: [{ model: "gpt-4o-mini", probability: 0.91, score: 0.91 }],
            },
            samples: [],
          },
        ],
      }),
    );

    const degPoll = await runtime.monitorService.pollOnce({ allowSchedule: false, now: Date.now() + 6000 });
    assert.equal(degPoll.events.length, 1);
    assert.equal(degPoll.events[0].eventType, "degraded");
    // Expect exactly 2 emails: admin@company.test (full detail w/ account) + alice@company.test (NO vendor account leaked!). Bob has deepseek/* only -> 0 emails!
    assert.equal(sentEmails.length, 2);
    const adminMail = sentEmails.find((m) => m.to === "admin@company.test");
    const aliceMail = sentEmails.find((m) => m.to === "alice@company.test");
    const bobMail = sentEmails.find((m) => m.to === "bob@partner.org");
    assert.ok(adminMail);
    assert.ok(aliceMail);
    assert.equal(bobMail, undefined);
    assert.match(adminMail.text, /codex-active@vendor\.test/);
    assert.doesNotMatch(aliceMail.text, /codex-active@vendor\.test/);
    assert.match(aliceMail.subject, /疑似模型降级.*codex\/gpt-5\.4/);

    // 8. Another suspect run within cooldown window -> suppressed (0 extra emails)
    const degTs2 = new Date(Date.now() + 15_000).toISOString();
    writeFileSync(
      join(fpJobsDir, "job-degraded-2.json"),
      JSON.stringify({
        id: "degjob002",
        createdAt: degTs2,
        finishedAt: degTs2,
        state: "completed",
        results: [
          {
            state: "completed",
            target: { model: "codex/gpt-5.4", account: "codex-active@vendor.test" },
            analysis: { decision: "scored", prediction: "gpt-4o-mini", results: [{ model: "gpt-4o-mini", probability: 0.89 }] },
            samples: [],
          },
        ],
      }),
    );
    sentEmails.length = 0;
    const coolPoll = await runtime.monitorService.pollOnce({ allowSchedule: false, now: Date.now() + 20_000 });
    assert.equal(coolPoll.sent, 0);
    assert.equal(sentEmails.length, 0);

    // 9. Recovery run (match) -> sends recovery notification to admin & Alice
    const recTs = new Date(Date.now() + 30_000).toISOString();
    writeFileSync(
      join(fpJobsDir, "job-recovered-1.json"),
      JSON.stringify({
        id: "recjob001",
        createdAt: recTs,
        finishedAt: recTs,
        state: "completed",
        results: [
          {
            state: "completed",
            target: { model: "codex/gpt-5.4", account: "codex-active@vendor.test" },
            analysis: { decision: "scored", prediction: "gpt-5.4", results: [{ model: "gpt-5.4", probability: 0.98 }] },
            samples: [],
          },
        ],
      }),
    );
    const recPoll = await runtime.monitorService.pollOnce({ allowSchedule: false, now: Date.now() + 35_000 });
    assert.equal(recPoll.events.length, 1);
    assert.equal(recPoll.events[0].eventType, "recovered");
    assert.equal(sentEmails.length, 2);
    assert.match(sentEmails[0].subject, /已恢复正常/);

    // 10. Scheduled & manual fingerprint trigger via mock page-fingerprint (filters paused accounts when perAccount=true!)
    const schedPoll = await runtime.monitorService.pollOnce({ allowSchedule: true, now: Date.now() + 40_000 });
    assert.equal(schedPoll.scheduled?.ok, true);
    assert.equal(mockFp.startedPayloads.length, 1);
    assert.deepEqual(mockFp.startedPayloads[0].targets, [
      { model: "codex/gpt-5.4", account: "codex-active@vendor.test" },
    ]);

    // Test alert email + admin monitor status API
    sentEmails.length = 0;
    const testAlertRes = await fetch(`${adminBase}/api/monitor/test-alert`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(testAlertRes.status, 200);
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0].to, "admin@company.test");

    const monStatusRes = await fetch(`${adminBase}/api/monitor/status`, { headers: adminHeaders });
    assert.equal(monStatusRes.status, 200);
    const monStatus = await monStatusRes.json();
    assert.equal(monStatus.fingerprintService.reachable, true);
    assert.equal(monStatus.enabledSubscribers, 2);
    assert.ok(monStatus.recentAlerts.length >= 4);
  } finally {
    await runtime.close();
    await mockGw.close();
    await mockFp.close();
    rmSync(configDir, { recursive: true, force: true });
  }
});
