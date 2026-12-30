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
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const auth = req.headers.authorization || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";

    const json = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };

    if (url.pathname === "/v1/magpie/admin/gateway-keys" && req.method === "GET") {
      if (token !== adminKey) return json(401, { error: "unauthorized" });
      return json(200, { keys, accountGroups, accountNames: {} });
    }

    if (url.pathname === "/v1/models") {
      return json(200, { data: allModels });
    }
    if (url.pathname === "/v1/magpie/quotas/cards") {
      return json(200, { data: allQuotaCards });
    }
    return json(404, { error: "not found" });
  });

  const port = await listen(server);
  return { url: `http://127.0.0.1:${port}`, close: () => close(server) };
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

test("v0.4.0 Unified Portal Overview (no /_hub compat), Degradation Alert Engine, Member Subscriptions, and Scheduled Fingerprint Runner", async () => {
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

    // 3. Verify dual-port isolation & removal of legacy /_hub/* routes
    assert.equal((await fetch(`${portalBase}/api/monitor/status`)).status, 404);
    assert.equal((await fetch(`${portalOrigin}/_hub/`)).status, 404);
    assert.equal((await fetch(`${portalOrigin}/_hub/healthz`)).status, 404);
    assert.equal((await fetch(`${portalOrigin}/_hub/api/overview`)).status, 404);

    // 4. Log in Alice & Bob via email OTP and verify unified Portal /api/hub/* + /api/subscriptions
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
    assert.equal(aliceOv.quality.fingerprints[0].model, "codex/gpt-5.4");
    assert.equal(aliceOv.quality.pelicans[0].artworkTitle, "Pelican Ride V1");

    // Session-scoped Pelican artwork: Alice allowed (200), Bob forbidden (403)
    const aliceArtRes = await fetch(`${portalBase}/api/hub/pelican-artwork?model=codex/gpt-5.4`, {
      headers: { Cookie: `magpie_portal_sid=${aliceSid}` },
    });
    assert.equal(aliceArtRes.status, 200);
    assert.match((await aliceArtRes.json()).code, /Pelican Ride V1/);
    const bobArtRes = await fetch(`${portalBase}/api/hub/pelican-artwork?model=codex/gpt-5.4`, {
      headers: { Cookie: `magpie_portal_sid=${bobSid}` },
    });
    assert.equal(bobArtRes.status, 403);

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
    assert.ok(monStatus.fingerprints[0].history.length >= 3);
    assert.ok(monStatus.fingerprints[0].accountsSummary.length >= 1);
    assert.ok(monStatus.pelicans[0].history.length >= 1);
  } finally {
    await runtime.close();
    await mockGw.close();
    await mockFp.close();
    rmSync(configDir, { recursive: true, force: true });
  }
});

test("v0.4.2 Default-routed (__default__) fingerprint degradation alerts when per-account activeAccounts exist, with cross-track dedup, restart resilience, and recovery", async () => {
  const adminKey = "sk-magpie-key-admin-v042";
  const mockGw = await createMockGatewayAndAdmin(adminKey);
  const mockFp = await createMockFingerprintService();
  const configDir = mkdtempSync(join(tmpdir(), "magpie-portal-mon-v042-"));
  const fpJobsDir = join(configDir, "fingerprint", "jobs");
  mkdirSync(fpJobsDir, { recursive: true });

  const baseNow = Date.now();
  writeFileSync(
    join(configDir, "providers.json"),
    JSON.stringify({ providers: [{ id: "codex" }, { id: "deepseek" }], groups: [] }),
  );
  writeFileSync(
    join(configDir, "logins.json"),
    JSON.stringify([
      { agent: "codex", id: "acc_active", user: "codex-active@vendor.test", on: true, paused: false },
    ]),
  );

  // Initial per-account match run (like scheduled perAccount=true check)
  const t0 = new Date(baseNow - 60_000).toISOString();
  writeFileSync(
    join(fpJobsDir, "job-0-per-account-match.json"),
    JSON.stringify({
      id: "peracc01",
      createdAt: t0,
      finishedAt: t0,
      state: "completed",
      results: [
        {
          state: "completed",
          target: { model: "codex/gpt-5.4", account: "codex-active@vendor.test" },
          analysis: { decision: "scored", prediction: "gpt-5.4", results: [{ model: "gpt-5.4", probability: 0.96, score: 3.7 }] },
          samples: [],
        },
      ],
    }),
  );

  const sentEmails = [];
  const sendMail = async (msg) => {
    sentEmails.push(msg);
    return { ok: true };
  };
  const dataDir = join(configDir, "key-portal");

  const startTestRuntime = () =>
    startDualServers({
      port: 0,
      portalPort: 0,
      portalPrefix: "/_register",
      gatewayUrl: mockGw.url,
      fingerprintUrl: mockFp.url,
      adminKey,
      configDir,
      dataDir,
      disableMonitorTimer: true,
      sendMail,
    });

  let runtime = await startTestRuntime();
  try {
    const adminBase = `http://127.0.0.1:${runtime.adminPort}`;
    const adminHtml = await (await fetch(`${adminBase}/`)).text();
    const adminToken = adminHtml.match(/name="portal-admin-token" content="([^"]+)"/)[1];
    const adminHeaders = { "Content-Type": "application/json", "X-Portal-Admin-Token": adminToken };

    const cfgRes = await fetch(`${adminBase}/api/config`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        registration: { allowedDomains: ["company.test"], externalEmailMode: "approval" },
        email: {
          enabled: true,
          smtp: { host: "smtp.test", port: 465, security: "smtps", user: "bot@company.test", pass: "secret", fromAddress: "noreply@company.test" },
        },
        monitor: {
          enabled: true,
          alertCooldownMin: 120,
          notifyOnRecovery: true,
          adminEmails: ["admin@company.test"],
          allowMemberSubscribe: true,
          fingerprintUrl: mockFp.url,
        },
      }),
    });
    assert.equal(cfgRes.status, 200);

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

    const alice = runtime.core.db.getMemberByEmail("alice@company.test");
    const bob = runtime.core.db.getMemberByEmail("bob@partner.org");
    runtime.core.db.upsertAlertSubscription({ memberId: alice.id, enabled: true, models: [], notifyFingerprint: true, notifyPelican: false, notifyRecovery: true });
    runtime.core.db.upsertAlertSubscription({ memberId: bob.id, enabled: true, models: [], notifyFingerprint: true, notifyPelican: false, notifyRecovery: true });

    // 1. Baseline poll seeds per-account match silently
    const seed = await runtime.monitorService.pollOnce({ allowSchedule: false, now: baseNow });
    assert.equal(seed.sent, 0);
    assert.equal(sentEmails.length, 0);

    // 2. Write a newer default-routed (account=null) suspect run AFTER baseline_seeded_at,
    //    then restart the server (simulating plugin upgrade/restart AFTER the run finished!)
    const tDefSuspect = baseNow + 10_000;
    writeFileSync(
      join(fpJobsDir, "job-1-default-suspect.json"),
      JSON.stringify({
        id: "defdeg01",
        createdAt: new Date(tDefSuspect).toISOString(),
        finishedAt: new Date(tDefSuspect).toISOString(),
        state: "completed",
        results: [
          {
            state: "completed",
            target: { model: "codex/gpt-5.4" },
            analysis: { decision: "scored", prediction: "gpt-4o-mini", results: [{ model: "gpt-4o-mini", probability: 1, score: 4.5 }] },
            samples: [],
          },
        ],
      }),
    );

    await runtime.close();
    runtime = await startTestRuntime();

    // Even after restart (startedAt > tDefSuspect > baseline_seeded_at), default-routed suspect MUST alert!
    const p1 = await runtime.monitorService.pollOnce({ allowSchedule: false, now: tDefSuspect + 5_000 });
    assert.equal(p1.events.length, 1);
    assert.equal(p1.events[0].eventType, "degraded");
    assert.equal(p1.events[0].modelId, "codex/gpt-5.4");
    assert.equal(sentEmails.length, 2); // admin + Alice (Bob has deepseek/* only)
    assert.ok(sentEmails.some((m) => m.to === "admin@company.test"));
    assert.ok(sentEmails.some((m) => m.to === "alice@company.test"));
    assert.equal(sentEmails.some((m) => m.to === "bob@partner.org"), false);

    // 3. Subsequent per-account suspect run within cooldown window -> suppressed (0 extra emails), alert_active=1 saved
    sentEmails.length = 0;
    const tAccSuspect = tDefSuspect + 60_000;
    writeFileSync(
      join(fpJobsDir, "job-2-per-account-suspect.json"),
      JSON.stringify({
        id: "perdeg02",
        createdAt: new Date(tAccSuspect).toISOString(),
        finishedAt: new Date(tAccSuspect).toISOString(),
        state: "completed",
        results: [
          {
            state: "completed",
            target: { model: "codex/gpt-5.4", account: "codex-active@vendor.test" },
            analysis: { decision: "scored", prediction: "gpt-4o-mini", results: [{ model: "gpt-4o-mini", probability: 0.99, score: 4.4 }] },
            samples: [],
          },
        ],
      }),
    );
    const p2 = await runtime.monitorService.pollOnce({ allowSchedule: false, now: tAccSuspect + 2_000 });
    assert.equal(p2.events.length, 0);
    assert.equal(sentEmails.length, 0);
    assert.equal(runtime.core.db.getAlertState("fp:codex/gpt-5.4:codex-active@vendor.test")?.alert_active, 1);

    // 4. Recovery via per-account match newer than both -> clears BOTH tracks and sends exactly 1 recovery per recipient!
    const tAccRec = tAccSuspect + 120_000;
    writeFileSync(
      join(fpJobsDir, "job-3-per-account-recovered.json"),
      JSON.stringify({
        id: "perrec03",
        createdAt: new Date(tAccRec).toISOString(),
        finishedAt: new Date(tAccRec).toISOString(),
        state: "completed",
        results: [
          {
            state: "completed",
            target: { model: "codex/gpt-5.4", account: "codex-active@vendor.test" },
            analysis: { decision: "scored", prediction: "gpt-5.4", results: [{ model: "gpt-5.4", probability: 0.98, score: 3.9 }] },
            samples: [],
          },
        ],
      }),
    );
    const p3 = await runtime.monitorService.pollOnce({ allowSchedule: false, now: tAccRec + 2_000 });
    assert.equal(p3.events.length, 1);
    assert.equal(p3.events[0].eventType, "recovered");
    assert.equal(sentEmails.length, 2);
    assert.equal(runtime.core.db.getAlertState("fp:codex/gpt-5.4:codex-active@vendor.test")?.alert_active, 0);
    assert.equal(runtime.core.db.getAlertState("fp:codex/gpt-5.4:__default__")?.alert_active, 0);

    // 5. Repeat poll does NOT re-trigger on the stale older default-routed suspect job
    sentEmails.length = 0;
    const p4 = await runtime.monitorService.pollOnce({ allowSchedule: false, now: tAccRec + 10_000 });
    assert.equal(p4.events.length, 0);
    assert.equal(sentEmails.length, 0);

    // 6. Cross-track recovery when ONLY __default__ alerted (per-account stayed match), then newer per-account match arrives
    const tDefSuspect2 = tAccRec + 60_000;
    writeFileSync(
      join(fpJobsDir, "job-4-default-suspect-only.json"),
      JSON.stringify({
        id: "defdeg04",
        createdAt: new Date(tDefSuspect2).toISOString(),
        finishedAt: new Date(tDefSuspect2).toISOString(),
        state: "completed",
        results: [
          {
            state: "completed",
            target: { model: "codex/gpt-5.4" },
            analysis: { decision: "scored", prediction: "gpt-4o-mini", results: [{ model: "gpt-4o-mini", probability: 0.99, score: 4.3 }] },
            samples: [],
          },
        ],
      }),
    );
    const p5 = await runtime.monitorService.pollOnce({ allowSchedule: false, now: tDefSuspect2 + 2_000 });
    assert.equal(p5.events.length, 1);
    assert.equal(p5.events[0].eventType, "degraded");
    assert.equal(sentEmails.length, 2);

    sentEmails.length = 0;
    const tAccRec2 = tDefSuspect2 + 60_000;
    writeFileSync(
      join(fpJobsDir, "job-5-per-account-recovers-default.json"),
      JSON.stringify({
        id: "perrec05",
        createdAt: new Date(tAccRec2).toISOString(),
        finishedAt: new Date(tAccRec2).toISOString(),
        state: "completed",
        results: [
          {
            state: "completed",
            target: { model: "codex/gpt-5.4", account: "codex-active@vendor.test" },
            analysis: { decision: "scored", prediction: "gpt-5.4", results: [{ model: "gpt-5.4", probability: 0.97, score: 3.8 }] },
            samples: [],
          },
        ],
      }),
    );
    const p6 = await runtime.monitorService.pollOnce({ allowSchedule: false, now: tAccRec2 + 2_000 });
    assert.equal(p6.events.length, 1);
    assert.equal(p6.events[0].eventType, "recovered");
    assert.equal(sentEmails.length, 2);
    assert.equal(runtime.core.db.getAlertState("fp:codex/gpt-5.4:__default__")?.alert_active, 0);

    // 7. Cross-track recovery B: single active account degrades, then newer __default__ match recovers it
    sentEmails.length = 0;
    const tAccDeg3 = tAccRec2 + 60_000;
    writeFileSync(
      join(fpJobsDir, "job-6-acc-suspect.json"),
      JSON.stringify({
        id: "perdeg06",
        createdAt: new Date(tAccDeg3).toISOString(),
        finishedAt: new Date(tAccDeg3).toISOString(),
        state: "completed",
        results: [
          {
            state: "completed",
            target: { model: "codex/gpt-5.4", account: "codex-active@vendor.test" },
            analysis: { decision: "scored", prediction: "gpt-4o-mini", results: [{ model: "gpt-4o-mini", probability: 0.95, score: 4.1 }] },
            samples: [],
          },
        ],
      }),
    );
    const p7 = await runtime.monitorService.pollOnce({ allowSchedule: false, now: tAccDeg3 + 2_000 });
    assert.equal(p7.events.length, 1);
    assert.equal(p7.events[0].eventType, "degraded");
    assert.equal(sentEmails.length, 2);

    sentEmails.length = 0;
    const tDefRec3 = tAccDeg3 + 60_000;
    writeFileSync(
      join(fpJobsDir, "job-7-default-recovers-acc.json"),
      JSON.stringify({
        id: "defrec07",
        createdAt: new Date(tDefRec3).toISOString(),
        finishedAt: new Date(tDefRec3).toISOString(),
        state: "completed",
        results: [
          {
            state: "completed",
            target: { model: "codex/gpt-5.4" },
            analysis: { decision: "scored", prediction: "gpt-5.4", results: [{ model: "gpt-5.4", probability: 0.99, score: 4.0 }] },
            samples: [],
          },
        ],
      }),
    );
    const p8 = await runtime.monitorService.pollOnce({ allowSchedule: false, now: tDefRec3 + 2_000 });
    assert.equal(p8.events.length, 1);
    assert.equal(p8.events[0].eventType, "recovered");
    assert.equal(sentEmails.length, 2);
    assert.equal(runtime.core.db.getAlertState("fp:codex/gpt-5.4:codex-active@vendor.test")?.alert_active, 0);
    assert.equal(runtime.core.db.getAlertState("fp:codex/gpt-5.4:__default__")?.alert_active, 0);
  } finally {
    await runtime.close();
    await mockGw.close();
    await mockFp.close();
    rmSync(configDir, { recursive: true, force: true });
  }
});

async function createMultiAccountMockGateway(adminKey, { failAccounts = new Set() } = {}) {
  const keys = [
    {
      id: "k_alice",
      name: "Alice",
      secret: "sk-magpie-key-alice-333333",
      masked: "sk-magpie-key-…333333",
      group: "员工默认组",
      models: ["codex/*"],
      accounts: [],
      quotas: true,
      off: false,
    },
    {
      id: "k_carol",
      name: "Carol",
      secret: "sk-magpie-key-carol-444444",
      masked: "sk-magpie-key-…444444",
      group: "受限账号组",
      models: ["codex/*"],
      accounts: ["!@grp_codex_b"],
      quotas: true,
      off: false,
    },
  ];
  const accountGroups = [
    { id: "grp_codex_b", name: "exclude_b", accounts: ["codex/acc_b"] },
  ];
  const allModels = [
    { id: "codex/gpt-5.4", display_name: "GPT-5.4", owned_by: "codex", context_length: 256000 },
  ];
  const gwAccounts = [
    { provider: "codex", id: "acc_a", pin: "codex/acc_a", kind: "account", label: "codex-a@vendor.test", user: "codex-a@vendor.test", on: true },
    { provider: "codex", id: "acc_b", pin: "codex/acc_b", kind: "account", label: "codex-b@vendor.test", user: "codex-b@vendor.test", on: true },
    { provider: "codex", id: "acc_off", pin: "codex/acc_off", kind: "account", label: "codex-off@vendor.test", user: "codex-off@vendor.test", on: false },
  ];
  const pelicanCalls = [];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const auth = req.headers.authorization || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    const json = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };

    if (url.pathname === "/v1/magpie/admin/gateway-keys" && req.method === "GET") {
      if (token !== adminKey) return json(401, { error: "unauthorized" });
      return json(200, { keys, accountGroups, accountNames: {} });
    }
    if (url.pathname === "/v1/models") {
      return json(200, { data: allModels });
    }
    if (url.pathname === "/v1/magpie/accounts") {
      return json(200, { data: gwAccounts });
    }
    if (url.pathname === "/v1/magpie/quotas/cards") {
      return json(200, { data: [] });
    }
    if (url.pathname === "/v1/responses" && req.method === "POST") {
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const pinned = String(req.headers["x-magpie-account"] || "");
      const ua = String(req.headers["user-agent"] || "");
      pelicanCalls.push({ model: body.model, pinned, ua, session: req.headers["x-magpie-session"] || "" });

      if (failAccounts.has(pinned)) {
        return json(429, { error: { message: `rate limit on ${pinned}` } });
      }
      const tag = pinned.endsWith("acc_a") ? "Account A" : pinned.endsWith("acc_b") ? "Account B" : "Default";
      const html = `<!doctype html><html><head><title>Pelican ${tag}</title></head><body><svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="10"/></svg></body></html>`;
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
      res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: html })}\n\n`);
      res.write(`event: response.completed\ndata: ${JSON.stringify({
        type: "response.completed",
        response: {
          status: "completed",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: html }] }],
          usage: { input_tokens: 50, output_tokens: 200, total_tokens: 250 },
        },
      })}\n\n`);
      res.end();
      return;
    }
    return json(404, { error: "not found" });
  });

  const port = await listen(server);
  return { url: `http://127.0.0.1:${port}`, pelicanCalls, failAccounts, close: () => close(server) };
}

test("v0.5.0 Part A: Multi-account partial/full degradation alerts, member redaction, partial-recovery suppression, and same-poll aggregation", async () => {
  const adminKey = "sk-magpie-key-admin-v050a";
  const mockGw = await createMultiAccountMockGateway(adminKey);
  const mockFp = await createMockFingerprintService();
  const configDir = mkdtempSync(join(tmpdir(), "magpie-portal-v050a-"));
  const fpJobsDir = join(configDir, "fingerprint", "jobs");
  mkdirSync(fpJobsDir, { recursive: true });

  const baseNow = Date.now();
  writeFileSync(
    join(configDir, "providers.json"),
    JSON.stringify({ providers: [{ id: "codex", onlyAgents: ["codex", "magpie"] }], groups: [] }),
  );
  writeFileSync(
    join(configDir, "logins.json"),
    JSON.stringify([
      { id: "acc_a", agent: "codex", user: "codex-a@vendor.test", on: true, paused: false },
      { id: "acc_b", agent: "codex", user: "codex-b@vendor.test", on: true, paused: false },
      { id: "acc_off", agent: "codex", user: "codex-off@vendor.test", on: false, paused: false },
    ]),
  );

  const writeFpBatch = (filename, id, tsMs, entries) => {
    const iso = new Date(tsMs).toISOString();
    writeFileSync(
      join(fpJobsDir, filename),
      JSON.stringify({
        id,
        createdAt: iso,
        finishedAt: iso,
        state: "completed",
        results: entries.map(([account, pred, prob]) => ({
          state: "completed",
          target: { model: "codex/gpt-5.4", account },
          analysis: { decision: "scored", prediction: pred, results: [{ model: pred, probability: prob, score: 3.5 }] },
          samples: [],
        })),
      }),
    );
  };

  // Baseline: both active accounts match
  writeFpBatch("job-0-base.json", "base0001", baseNow - 60_000, [
    ["codex-a@vendor.test", "gpt-5.4", 0.99],
    ["codex-b@vendor.test", "gpt-5.4", 0.98],
  ]);

  const sentEmails = [];
  const runtime = await startDualServers({
    port: 0,
    portalPort: 0,
    portalPrefix: "/_register",
    gatewayUrl: mockGw.url,
    fingerprintUrl: mockFp.url,
    adminKey,
    configDir,
    dataDir: join(configDir, "key-portal"),
    disableMonitorTimer: true,
    sendMail: async (msg) => {
      sentEmails.push(msg);
      return { ok: true };
    },
  });

  try {
    const adminBase = `http://127.0.0.1:${runtime.adminPort}`;
    const adminHtml = await (await fetch(`${adminBase}/`)).text();
    const adminToken = adminHtml.match(/name="portal-admin-token" content="([^"]+)"/)[1];
    const adminHeaders = { "Content-Type": "application/json", "X-Portal-Admin-Token": adminToken };

    await fetch(`${adminBase}/api/config`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        registration: { allowedDomains: ["company.test"] },
        email: {
          enabled: true,
          smtp: { host: "smtp.test", port: 465, security: "smtps", user: "bot@company.test", pass: "secret", fromAddress: "bot@company.test" },
        },
        monitor: {
          enabled: true,
          alertCooldownMin: 120,
          notifyOnRecovery: true,
          adminEmails: ["admin@company.test"],
          allowMemberSubscribe: true,
          fingerprintUrl: mockFp.url,
        },
      }),
    });

    await fetch(`${adminBase}/api/members/bind`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ email: "alice@company.test", displayName: "Alice", keyId: "k_alice" }),
    });
    await fetch(`${adminBase}/api/members/bind`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ email: "carol@company.test", displayName: "Carol", keyId: "k_carol" }),
    });
    const alice = runtime.core.db.getMemberByEmail("alice@company.test");
    const carol = runtime.core.db.getMemberByEmail("carol@company.test");
    runtime.core.db.upsertAlertSubscription({ memberId: alice.id, enabled: true, models: [], notifyFingerprint: true, notifyPelican: true, notifyRecovery: true });
    runtime.core.db.upsertAlertSubscription({ memberId: carol.id, enabled: true, models: [], notifyFingerprint: true, notifyPelican: true, notifyRecovery: true });

    // Seed baseline silently
    assert.equal((await runtime.monitorService.pollOnce({ allowSchedule: false, now: baseNow })).sent, 0);

    // 1. Only codex-b degrades (1/2) -> admin & Alice get partial (1/2), Carol (!@grp_codex_b) gets 0!
    writeFpBatch("job-1-partial.json", "part0001", baseNow + 10_000, [
      ["codex-a@vendor.test", "gpt-5.4", 0.99],
      ["codex-b@vendor.test", "gpt-4o-mini", 0.97],
    ]);
    await runtime.monitorService.pollOnce({ allowSchedule: false, now: baseNow + 12_000 });
    assert.equal(sentEmails.length, 2);
    const adm1 = sentEmails.find((m) => m.to === "admin@company.test");
    const ali1 = sentEmails.find((m) => m.to === "alice@company.test");
    assert.ok(adm1 && ali1);
    assert.match(adm1.subject, /部分账号疑似模型降级 \(1\/2\)/);
    assert.match(adm1.text, /codex-b@vendor\.test/);
    assert.match(adm1.text, /codex-a@vendor\.test/);
    assert.match(ali1.subject, /部分账号疑似模型降级 \(1\/2\)/);
    assert.match(ali1.text, /Account #1/);
    assert.match(ali1.text, /Account #2/);
    assert.doesNotMatch(ali1.text, /codex-a@vendor\.test|codex-b@vendor\.test/);

    // 2. Now codex-a ALSO degrades (2/2) -> admin & Alice get 2/2, Carol gets 1/1 for her scoped account!
    sentEmails.length = 0;
    writeFpBatch("job-2-full.json", "full0002", baseNow + 20_000, [
      ["codex-a@vendor.test", "gpt-4o-mini", 0.96],
      ["codex-b@vendor.test", "gpt-4o-mini", 0.97],
    ]);
    await runtime.monitorService.pollOnce({ allowSchedule: false, now: baseNow + 22_000 });
    assert.equal(sentEmails.length, 3);
    const adm2 = sentEmails.find((m) => m.to === "admin@company.test");
    const ali2 = sentEmails.find((m) => m.to === "alice@company.test");
    const car2 = sentEmails.find((m) => m.to === "carol@company.test");
    assert.match(adm2.subject, /全部账号疑似模型降级 \(2\/2\)/);
    assert.match(ali2.subject, /全部账号疑似模型降级 \(2\/2\)/);
    assert.match(car2.subject, /疑似模型降级：codex\/gpt-5\.4/);
    assert.doesNotMatch(car2.text, /codex-a@vendor\.test|codex-b@vendor\.test/);

    // 3. Partial recovery: codex-a recovers while codex-b is STILL degraded!
    //    - Admin gets partial_recovered (仍有 1/2 异常)
    //    - Alice gets 0 emails (NOT misled into believing full recovery!)
    //    - Carol (whose only permitted account codex-a recovered!) gets full recovery!
    sentEmails.length = 0;
    writeFpBatch("job-3-partrec.json", "prec0003", baseNow + 30_000, [
      ["codex-a@vendor.test", "gpt-5.4", 0.99],
      ["codex-b@vendor.test", "gpt-4o-mini", 0.95],
    ]);
    await runtime.monitorService.pollOnce({ allowSchedule: false, now: baseNow + 32_000 });
    assert.equal(sentEmails.length, 2);
    const adm3 = sentEmails.find((m) => m.to === "admin@company.test");
    const ali3 = sentEmails.find((m) => m.to === "alice@company.test");
    const car3 = sentEmails.find((m) => m.to === "carol@company.test");
    assert.ok(adm3 && car3);
    assert.equal(ali3, undefined);
    assert.match(adm3.subject, /部分账号已恢复（仍有 1\/2 异常）/);
    assert.match(car3.subject, /已恢复正常：codex\/gpt-5\.4/);

    // 4. Full recovery: codex-b recovers too -> admin & Alice get full recovery; Carol gets 0 (codex-b excluded)
    sentEmails.length = 0;
    writeFpBatch("job-4-fullrec.json", "frec0004", baseNow + 40_000, [
      ["codex-a@vendor.test", "gpt-5.4", 0.99],
      ["codex-b@vendor.test", "gpt-5.4", 0.99],
    ]);
    await runtime.monitorService.pollOnce({ allowSchedule: false, now: baseNow + 42_000 });
    assert.equal(sentEmails.length, 2);
    assert.match(sentEmails.find((m) => m.to === "admin@company.test").subject, /已恢复正常/);
    assert.match(sentEmails.find((m) => m.to === "alice@company.test").subject, /已恢复正常/);
    assert.equal(sentEmails.find((m) => m.to === "carol@company.test"), undefined);

    // 5. Same-poll simultaneous 2/2 degradation & simultaneous 2/2 recovery -> 1 consolidated email per recipient!
    sentEmails.length = 0;
    writeFpBatch("job-5-bothdeg.json", "bdeg0005", baseNow + 50_000, [
      ["codex-a@vendor.test", "gpt-4o-mini", 0.99],
      ["codex-b@vendor.test", "gpt-4o-mini", 0.98],
    ]);
    await runtime.monitorService.pollOnce({ allowSchedule: false, now: baseNow + 52_000 });
    assert.equal(sentEmails.filter((m) => m.to === "admin@company.test").length, 1);
    assert.equal(sentEmails.filter((m) => m.to === "alice@company.test").length, 1);
    assert.match(sentEmails.find((m) => m.to === "admin@company.test").subject, /全部账号疑似模型降级 \(2\/2\)/);

    sentEmails.length = 0;
    writeFpBatch("job-6-bothrec.json", "brec0006", baseNow + 60_000, [
      ["codex-a@vendor.test", "gpt-5.4", 0.99],
      ["codex-b@vendor.test", "gpt-5.4", 0.99],
    ]);
    await runtime.monitorService.pollOnce({ allowSchedule: false, now: baseNow + 62_000 });
    assert.equal(sentEmails.filter((m) => m.to === "admin@company.test").length, 1);
    assert.equal(sentEmails.filter((m) => m.to === "alice@company.test").length, 1);
    const admRecAll = sentEmails.find((m) => m.to === "admin@company.test");
    assert.match(admRecAll.text, /codex-a@vendor\.test.*codex-b@vendor\.test/);
  } finally {
    await runtime.close();
    await mockGw.close();
    await mockFp.close();
    rmSync(configDir, { recursive: true, force: true });
  }
});

test("v0.5.0 Part B: Built-in per-account Pelican runner pins X-Magpie-Account, archives per account, enforces member isolation, and alerts per account", async () => {
  const adminKey = "sk-magpie-key-admin-v050b";
  const mockGw = await createMultiAccountMockGateway(adminKey);
  const mockFp = await createMockFingerprintService();
  const configDir = mkdtempSync(join(tmpdir(), "magpie-portal-v050b-"));
  mkdirSync(join(configDir, "key-portal"), { recursive: true });

  writeFileSync(
    join(configDir, "providers.json"),
    JSON.stringify({ providers: [{ id: "codex", onlyAgents: ["codex", "magpie"] }], groups: [] }),
  );
  writeFileSync(
    join(configDir, "logins.json"),
    JSON.stringify([
      { id: "acc_a", agent: "codex", user: "codex-a@vendor.test", on: true, paused: false },
      { id: "acc_b", agent: "codex", user: "codex-b@vendor.test", on: true, paused: false },
      { id: "acc_off", agent: "codex", user: "codex-off@vendor.test", on: false, paused: false },
    ]),
  );

  const sentEmails = [];
  const runtime = await startDualServers({
    port: 0,
    portalPort: 0,
    portalPrefix: "/_register",
    gatewayUrl: mockGw.url,
    fingerprintUrl: mockFp.url,
    adminKey,
    configDir,
    dataDir: join(configDir, "key-portal"),
    disableMonitorTimer: true,
    sendMail: async (msg) => {
      sentEmails.push(msg);
      return { ok: true };
    },
  });

  try {
    const adminBase = `http://127.0.0.1:${runtime.adminPort}`;
    const portalBase = `http://127.0.0.1:${runtime.portalPort}/_register`;
    const adminHtml = await (await fetch(`${adminBase}/`)).text();
    const adminToken = adminHtml.match(/name="portal-admin-token" content="([^"]+)"/)[1];
    const adminHeaders = { "Content-Type": "application/json", "X-Portal-Admin-Token": adminToken };

    await fetch(`${adminBase}/api/config`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        registration: { allowedDomains: ["company.test"] },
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
          pelicanSchedule: {
            enabled: true,
            intervalHours: 2,
            models: ["codex/gpt-5.4"],
            perAccount: true,
            concurrency: 1,
            timeoutSeconds: 120,
            api: "auto",
          },
        },
      }),
    });

    await fetch(`${adminBase}/api/members/bind`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ email: "alice@company.test", displayName: "Alice", keyId: "k_alice" }),
    });
    await fetch(`${adminBase}/api/members/bind`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ email: "carol@company.test", displayName: "Carol", keyId: "k_carol" }),
    });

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
      return extractCookie(vRes.headers.getSetCookie(), "magpie_portal_sid");
    };
    const aliceSid = await loginEmail("alice@company.test");
    const carolSid = await loginEmail("carol@company.test");

    const alice = runtime.core.db.getMemberByEmail("alice@company.test");
    const carol = runtime.core.db.getMemberByEmail("carol@company.test");
    runtime.core.db.upsertAlertSubscription({ memberId: alice.id, enabled: true, models: [], notifyFingerprint: true, notifyPelican: true, notifyRecovery: true });
    runtime.core.db.upsertAlertSubscription({ memberId: carol.id, enabled: true, models: [], notifyFingerprint: true, notifyPelican: true, notifyRecovery: true });
    sentEmails.length = 0;

    // Seed baseline before first run
    await runtime.monitorService.pollOnce({ allowSchedule: false, now: Date.now() - 5000 });

    // 1. Run built-in per-account Pelican batch -> pins BOTH active accounts, skips disabled acc_off, uses User-Agent: magpie!
    const run1 = await runtime.monitorService.triggerPelicanRun({ source: "scheduled", wait: true });
    assert.equal(run1.ok, true);
    assert.equal(run1.targets.length, 2);
    assert.deepEqual(mockGw.pelicanCalls.map((c) => c.pinned).sort(), ["codex/acc_a", "codex/acc_b"]);
    assert.ok(mockGw.pelicanCalls.every((c) => c.ua === "magpie"));
    assert.equal(run1.batchResult.completed, 2);
    assert.equal(run1.batchResult.failed, 0);
    assert.equal(sentEmails.length, 0);

    // 2. Verify member overview & per-account artwork scoping
    const aliceOv = await (await fetch(`${portalBase}/api/hub/overview`, { headers: { Cookie: `magpie_portal_sid=${aliceSid}` } })).json();
    const carolOv = await (await fetch(`${portalBase}/api/hub/overview`, { headers: { Cookie: `magpie_portal_sid=${carolSid}` } })).json();
    assert.equal(aliceOv.quality.pelicans.length, 1);
    assert.equal(aliceOv.quality.pelicans[0].activeAccounts.length, 2);
    assert.equal(aliceOv.quality.pelicans[0].versions.length, 2);
    assert.equal(carolOv.quality.pelicans[0].activeAccounts.length, 1);
    assert.equal(carolOv.quality.pelicans[0].versions.length, 1);

    const accBVersion = aliceOv.quality.pelicans[0].versions.find((v) => v.account === "codex-b@vendor.test");
    assert.ok(accBVersion);
    // Alice can view Account B's Pelican artwork (200); Carol (!@grp_codex_b) is blocked (403)!
    const aliArtRes = await fetch(`${portalBase}/api/hub/pelican-artwork?model=codex/gpt-5.4&version=${encodeURIComponent(accBVersion.id)}`, {
      headers: { Cookie: `magpie_portal_sid=${aliceSid}` },
    });
    assert.equal(aliArtRes.status, 200);
    assert.match((await aliArtRes.json()).code, /Pelican Account B/);

    const carArtRes = await fetch(`${portalBase}/api/hub/pelican-artwork?model=codex/gpt-5.4&version=${encodeURIComponent(accBVersion.id)}`, {
      headers: { Cookie: `magpie_portal_sid=${carolSid}` },
    });
    assert.equal(carArtRes.status, 403);

    // Admin preview API works with full raw account
    const admArtRes = await fetch(`${adminBase}/api/monitor/pelican-artwork?model=codex/gpt-5.4&version=${encodeURIComponent(accBVersion.id)}`, {
      headers: adminHeaders,
    });
    assert.equal(admArtRes.status, 200);
    assert.equal((await admArtRes.json()).account, "codex-b@vendor.test");

    // 3. Account B fails on next Pelican run -> partial failure alert (1/2) to admin & Alice, NOT Carol!
    mockGw.failAccounts.add("codex/acc_b");
    const run2 = await runtime.monitorService.triggerPelicanRun({ source: "manual", wait: true });
    assert.equal(run2.batchResult.completed, 1);
    assert.equal(run2.batchResult.failed, 1);
    assert.equal(sentEmails.length, 2);
    const admFail = sentEmails.find((m) => m.to === "admin@company.test");
    const aliFail = sentEmails.find((m) => m.to === "alice@company.test");
    assert.match(admFail.subject, /部分账号鹈鹕巡检失败 \(1\/2\)/);
    assert.match(admFail.text, /codex-b@vendor\.test/);
    assert.match(aliFail.subject, /部分账号鹈鹕巡检失败 \(1\/2\)/);
    assert.doesNotMatch(aliFail.text, /codex-b@vendor\.test|codex-a@vendor\.test/);
    assert.equal(sentEmails.find((m) => m.to === "carol@company.test"), undefined);

    // 4. Account B recovers on next Pelican run -> full recovery notification to admin & Alice!
    sentEmails.length = 0;
    mockGw.failAccounts.delete("codex/acc_b");
    const run3 = await runtime.monitorService.triggerPelicanRun({ source: "manual", wait: true });
    assert.equal(run3.batchResult.completed, 2);
    assert.equal(run3.batchResult.failed, 0);
    assert.equal(sentEmails.length, 2);
    assert.match(sentEmails.find((m) => m.to === "admin@company.test").subject, /已恢复正常：codex\/gpt-5\.4/);
    assert.match(sentEmails.find((m) => m.to === "alice@company.test").subject, /已恢复正常：codex\/gpt-5\.4/);

    // 5. Admin monitor status exposes pelicanScheduleRuntime & per-account pelican summary
    const monStatus = await (await fetch(`${adminBase}/api/monitor/status`, { headers: adminHeaders })).json();
    assert.equal(monStatus.pelicanScheduleRuntime.enabled, true);
    assert.equal(monStatus.pelicanScheduleRuntime.perAccount, true);
    assert.equal(monStatus.pelicans[0].activeAccounts.length, 2);
    assert.equal(monStatus.pelicans[0].accountsSummary.length, 2);
  } finally {
    await runtime.close();
    await mockGw.close();
    await mockFp.close();
    rmSync(configDir, { recursive: true, force: true });
  }
});
