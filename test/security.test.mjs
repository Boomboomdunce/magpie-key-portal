import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PortalDB } from "../lib/db.mjs";
import { localFetch } from "../lib/local-fetch.mjs";
import { startDualServers } from "../lib/runtime.mjs";

const ADMIN_KEY = "sk-magpie-key-test-admin-local-0001";

const listen = (srv) => new Promise((r) => srv.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${srv.address().port}`)));
const close = (srv) => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });

/** Magpie's management API as the portal sees it. Like the real one, it answers 400 for a key it doesn't have. */
async function startMagpie() {
  const mg = {
    keys: [{ id: "tpl", name: "[portal-template] std", group: "std", models: ["zai/*"], accounts: [], quotas: true, off: true }],
    accountGroups: [],
    offFails: false,
    onAddKey: null,
    key: (id) => mg.keys.find((k) => k.id === id),
    listHits: 0,
  };
  let seq = 0;
  const srv = http.createServer(async (req, res) => {
    const json = (status, data) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    let raw = "";
    for await (const c of req) raw += c;
    const path = new URL(req.url, "http://x").pathname;
    if (path === "/v1/models") return json(200, { data: [{ id: "zai/glm" }, { id: "claude/opus" }] });
    if (path === "/v1/magpie/quotas/cards") {
      return json(200, { data: [{ provider: "zai", user: "zai@vendor.test" }, { provider: "claude", user: "claude@vendor.test" }] });
    }
    // As internal/gateway/admin.go does, to the management API only
    if (req.headers.origin || req.headers["sec-fetch-site"] || req.headers["sec-fetch-mode"]) {
      return json(403, { error: { message: "the management API answers no web page", code: "admin_browser_refused" } });
    }
    if (req.headers.authorization !== `Bearer ${ADMIN_KEY}`) return json(401, { error: "unauthorized" });
    if (req.method === "GET") {
      mg.listHits++;
      return json(200, { keys: mg.keys, accountGroups: mg.accountGroups });
    }

    const action = path.split("/").pop();
    const body = JSON.parse(raw);
    let secret = "";
    if (action === "add-key") {
      await mg.onAddKey?.();
      seq++;
      secret = `sk-magpie-key-${seq}`;
      mg.keys.push({ id: `k${seq}`, name: body.name, group: body.group, models: ["zai/*"], accounts: [], quotas: true, off: false });
    } else {
      const key = mg.keys.find((k) => k.id === body.key);
      if (!key) return json(400, { error: "Key not found" });
      if (action === "off-key" && mg.offFails) return json(400, { error: "caller-keys.json is read-only" });
      if (action === "off-key") key.off = true;
      if (action === "on-key") key.off = false;
      if (action === "remove-key") mg.keys = mg.keys.filter((k) => k !== key);
      if (action === "rotate-key") secret = `sk-magpie-key-rotated-${++seq}`;
    }
    return json(200, { keys: mg.keys, secret });
  });
  mg.url = await listen(srv);
  mg.close = () => close(srv);
  return mg;
}

/** A portal of its own with @corp.test let in, run by fn, then taken down. */
async function withPortal(fn, { config = {}, sendMail } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "magpie-portal-sec-"));
  const mg = await startMagpie();
  const mails = [];
  let feishuUser = null;
  const feishuResigned = new Set();
  const fetchImpl = async (url, opts) => {
    const u = new URL(url);
    if (u.hostname !== "feishu.invalid") return fetch(url, opts);
    if (u.pathname === "/user") return Response.json({ code: 0, data: feishuUser });
    if (u.pathname.startsWith("/contact/")) {
      return Response.json({ code: 0, data: { user: { status: { is_resigned: feishuResigned.has(u.pathname.split("/").pop()) } } } });
    }
    return Response.json({ code: 0, access_token: "t", tenant_access_token: "t" });
  };
  const start = () =>
    startDualServers({
      port: 0,
      portalPort: 0,
      gatewayUrl: mg.url,
      adminKey: ADMIN_KEY,
      configDir: dir,
      dataDir: join(dir, "key-portal"),
      disableMonitorTimer: true,
      fetchImpl,
      feishuEndpoints: {
        authorizeUrl: "https://feishu.invalid/authorize",
        tokenUrl: "https://feishu.invalid/token",
        userInfoUrl: "https://feishu.invalid/user",
        tenantTokenUrl: "https://feishu.invalid/tenant",
        contactUserBaseUrl: "https://feishu.invalid/contact",
      },
      sendMail: async (mail) => {
        await sendMail?.(mail);
        mails.push(mail);
        return { ok: true, response: "250 ok" };
      },
    });

  const p = { dir, mg, mails, feishuResigned, rt: await start() };
  p.rt.configStore.update({
    defaultGroup: "std",
    registration: { allowedDomains: ["corp.test"] },
    email: { enabled: true, smtp: { host: "smtp.corp.test", user: "portal@corp.test", pass: "smtp-pass" } },
    feishu: { enabled: true, appId: "app", appSecret: "secret", allowedTenantKeys: ["corp"] },
  });
  p.rt.configStore.update(config);
  p.restart = async () => {
    await p.rt.close();
    p.rt = await start();
  };
  p.admin = () => `http://127.0.0.1:${p.rt.adminPort}`;
  p.post = async (path, body = {}, { cookie = "", xff = "" } = {}) => {
    const res = await fetch(`http://127.0.0.1:${p.rt.portalPort}/_register${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Portal-Action": "1",
        ...(cookie && { Cookie: cookie }),
        ...(xff && { "X-Forwarded-For": xff }),
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json(), cookie: (res.headers.get("set-cookie") || "").split(";")[0] };
  };
  p.get = async (path, cookie = "") => {
    const res = await fetch(`http://127.0.0.1:${p.rt.portalPort}/_register${path}`, { headers: { Cookie: cookie } });
    const text = await res.text();
    const json = res.headers.get("content-type").startsWith("application/json");
    return { status: res.status, headers: res.headers, body: json ? JSON.parse(text) : text };
  };
  p.overview = (cookie) => p.get("/api/hub/overview", cookie);
  p.member = (email) => p.rt.db.getMemberByEmail(email);
  p.emailLogin = async (email) => {
    assert.equal((await p.post("/api/email/send-code", { email })).status, 200);
    const code = mails.findLast((m) => m.to === email).text.match(/(\d{6})/)[1];
    const res = await p.post("/api/email/verify", { email, code });
    assert.equal(res.status, 200);
    return res.cookie;
  };
  p.feishuLogin = async (user) => {
    feishuUser = { tenant_key: "corp", name: "Staff", ...user };
    const { state } = p.rt.core.startFeishuOAuth({ redirectUri: "http://x" });
    const { session } = await p.rt.core.handleFeishuCallback({ code: "c", state, cookieState: state, redirectUri: "http://x" });
    return `magpie_portal_sid=${session.token}`;
  };
  try {
    await fn(p);
  } finally {
    await p.rt.close();
    await mg.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const adminTokenOf = async (p) => (await (await fetch(`${p.admin()}/`)).text()).match(/portal-admin-token" content="([^"]+)"/)[1];

test("The admin page's token can't be read from another origin", async () => {
  await withPortal(async (p) => {
    const token = await adminTokenOf(p);
    for (const path of ["/", "/index.html", "/admin.html"]) {
      for (const origin of ["null", "https://evil.example", "http://127.0.0.1:1", p.admin()]) {
        const res = await fetch(p.admin() + path, { headers: { Origin: origin } });
        assert.equal(res.status, 403, `${path} from ${origin}`);
        assert.equal(res.headers.get("access-control-allow-origin"), null);
        assert.ok(!(await res.text()).includes(token));
      }
    }
    // The page opened by navigation carries no CORS headers either
    assert.equal((await fetch(`${p.admin()}/`)).headers.get("access-control-allow-origin"), null);

    const overviewFrom = async (origin) =>
      (await fetch(`${p.admin()}/api/overview`, { headers: { Origin: origin, "X-Portal-Admin-Token": token } })).status;
    assert.equal(await overviewFrom("http://127.0.0.1:1"), 403, "another local port is another origin");
    assert.equal(await overviewFrom(p.admin()), 200);
    assert.equal(await overviewFrom("null"), 200, "Magpie shows the page in a sandboxed frame");
  });
});

test("A saved secret is never sent to a server it wasn't entered for", async () => {
  await withPortal(async (p) => {
    const headers = { "Content-Type": "application/json", "X-Portal-Admin-Token": await adminTokenOf(p) };
    const adminPost = async (path, body) => {
      const res = await fetch(p.admin() + path, { method: "POST", headers, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    };
    const seen = [];
    const other = http.createServer((req, res) => {
      seen.push(req.headers.authorization);
      res.setHeader("Content-Type", "application/json");
      res.end('{"keys":[]}');
    });
    const otherUrl = await listen(other);
    try {
      for (const [path, body] of [
        ["/api/test-magpie", { magpieGatewayUrl: otherUrl }],
        ["/api/test-magpie", { magpieGatewayUrl: otherUrl, adminKey: " " }],
        ["/api/config", { magpieGatewayUrl: otherUrl }],
        ["/api/config", { email: { smtp: { host: "smtp.evil.example" } } }],
        ["/api/test-smtp", { to: "a@evil.example", smtp: { host: "smtp.evil.example" } }],
        ["/api/test-smtp", { to: "a@evil.example", smtp: { host: "smtp.evil.example", pass: 1 } }],
      ]) {
        const res = await adminPost(path, body);
        assert.equal(res.status, 400, `${path} ${JSON.stringify(body)}`);
        assert.equal(res.body.code, "secret_reentry_required");
      }
      assert.deepEqual(seen, []);
      assert.equal(p.mails.length, 0);
      assert.equal(p.rt.configStore.get().magpieGatewayUrl, p.mg.url);
      assert.equal(p.rt.configStore.get().email.smtp.host, "smtp.corp.test");

      // Entered again, or left where it was, it goes through
      assert.equal((await adminPost("/api/test-magpie", { magpieGatewayUrl: otherUrl, adminKey: "sk-other" })).status, 200);
      assert.deepEqual(seen, ["Bearer sk-other"]);
      assert.equal((await adminPost("/api/test-magpie", { magpieGatewayUrl: `${p.mg.url}/` })).status, 200);
      assert.equal((await adminPost("/api/config", { email: { smtp: { host: "smtp.corp.test", port: 587, security: "starttls" } } })).status, 200);
      assert.equal((await adminPost("/api/config", { email: { smtp: { host: "smtp.new.test", pass: "new-pass" } } })).status, 200);
    } finally {
      await close(other);
    }
  });
});

test("A removed member's open session can't claim a key without approval", async () => {
  await withPortal(
    async (p) => {
      const cookie = await p.emailLogin("mallory@outside.test");
      assert.equal((await p.post("/api/key/claim", {}, { cookie })).body.pendingApproval, true);
      const { id } = p.member("mallory@outside.test");
      await p.rt.core.adminRejectMember(id);
      assert.equal((await p.post("/api/key/claim", {}, { cookie })).status, 403);

      await p.rt.core.adminRemoveMember(id);
      assert.equal((await p.post("/api/key/claim", {}, { cookie })).status, 401);
      assert.equal(p.member("mallory@outside.test"), null, "the session must not bring the member back");
      assert.equal(p.mg.keys.length, 1);
    },
    { config: { registration: { externalEmailMode: "approval" } } },
  );
});

test("An open session is held to the current sign-in policy", async () => {
  await withPortal(async (p) => {
    const bob = await p.emailLogin("bob@corp.test");
    const carol = await p.emailLogin("carol@corp.test");
    const dave = await p.feishuLogin({ open_id: "ou_dave", enterprise_email: "dave@corp.test" });
    for (const cookie of [bob, dave]) assert.equal((await p.post("/api/key/claim", {}, { cookie })).status, 200);

    p.rt.configStore.update({ registration: { blockedEmails: ["bob@corp.test"] }, feishu: { allowedTenantKeys: ["other"] } });
    for (const cookie of [bob, dave]) {
      assert.equal((await p.post("/api/key/rotate", {}, { cookie })).status, 403);
      assert.equal((await p.post("/api/key/claim", {}, { cookie })).status, 403);
      assert.equal((await p.overview(cookie)).status, 403);
    }

    // Carol's domain is external now: she waits for approval, as she would signing in again
    p.rt.configStore.update({ registration: { allowedDomains: ["new.test"], externalEmailMode: "approval" } });
    const claim = await p.post("/api/key/claim", {}, { cookie: carol });
    assert.equal(claim.body.pendingApproval, true);
    assert.equal(claim.body.secret, "");
  });
});

test("Codes asked for at once are held to the cooldown and the per-IP cap", async () => {
  await withPortal(
    async (p) => {
      const burst = (emails, xff) => Promise.all(emails.map((email) => p.post("/api/email/send-code", { email }, { xff })));
      const okOf = (rs) => rs.filter((r) => r.status === 200).length;

      const sameEmail = await burst(Array(30).fill("victim@corp.test"), "203.0.113.1");
      assert.equal(okOf(sameEmail), 1);
      assert.equal(p.mails.length, 1);
      assert.ok(sameEmail.every((r) => r.status === 200 || r.status === 429));

      const sameIp = await burst(Array.from({ length: 30 }, (_, i) => `user${i}@corp.test`), "203.0.113.2");
      assert.equal(okOf(sameIp), 20);
    },
    { sendMail: () => new Promise((r) => setTimeout(r, 30)) },
  );
});

test("A failed send counts toward the cooldown", async () => {
  await withPortal(
    async (p) => {
      assert.equal((await p.post("/api/email/send-code", { email: "bob@corp.test" })).status, 502);
      assert.equal((await p.post("/api/email/send-code", { email: "bob@corp.test" })).status, 429);
    },
    { sendMail: () => Promise.reject(new Error("mailbox full")) },
  );
});

test("Per-IP limits follow the address the proxy saw, not one the caller made up", async () => {
  await withPortal(async (p) => {
    const limitedAfter = async (xffOf) => {
      for (let i = 0; i < 30; i++) {
        const res = await p.post("/api/email/verify", { email: "bob@corp.test", code: "000000" }, { xff: xffOf(i) });
        if (res.status === 429) return i;
      }
      return Infinity;
    };
    assert.equal(await limitedAfter((i) => `10.0.0.${i}, 203.0.113.1`), 15);
    assert.equal(await limitedAfter((i) => `203.0.113.${100 + i}`), Infinity, "each visitor has a limit of their own");

    // Behind a CDN and a proxy, the visitor is the second from the right
    p.rt.configStore.update({ trustedProxyHops: 2 });
    assert.equal(await limitedAfter((i) => `10.0.0.${i}, 198.51.100.7, 192.0.2.${i}`), 15);
  });
});

test("A Feishu account can't take over the member of another one with the same email", async () => {
  await withPortal(async (p) => {
    const alice = { open_id: "ou_alice", union_id: "on_alice", enterprise_email: "alice@corp.test" };
    const cookie = await p.feishuLogin(alice);
    assert.equal((await p.post("/api/key/claim", {}, { cookie })).status, 200);

    for (const union_id of ["on_eve", ""]) {
      await assert.rejects(p.feishuLogin({ open_id: "ou_eve", union_id, email: "alice@corp.test" }), { code: "feishu_identity_conflict", status: 409 });
    }
    assert.equal(p.member("alice@corp.test").feishu_open_id, "ou_alice");
    assert.equal(p.rt.db.listAudits(1)[0].action, "feishu_login_denied");
    assert.equal((await p.post("/api/key/rotate", {}, { cookie })).status, 200);

    // The company moved to a new Feishu app: a new open_id, the same person
    await p.feishuLogin({ ...alice, open_id: "ou_alice_new_app" });
    assert.equal(p.member("alice@corp.test").feishu_open_id, "ou_alice_new_app");
    assert.equal(p.rt.db.listMembers().length, 1);
  });
});

test("A Feishu account whose email belongs to a second member record is refused, not a server error", async () => {
  await withPortal(
    async (p) => {
      await p.feishuLogin({ open_id: "ou_alice" });
      await p.emailLogin("alice@corp.test");
      await assert.rejects(p.feishuLogin({ open_id: "ou_alice", enterprise_email: "alice@corp.test" }), { code: "feishu_identity_conflict" });
    },
    { config: { feishu: { requireEmailDomain: false } } },
  );
});

test("Feishu sign-in needs an allowed tenant; an install from before that keeps its only one", async () => {
  await withPortal(async (p) => {
    const alice = { open_id: "ou_alice", enterprise_email: "alice@corp.test" };
    const allowed = () => p.rt.configStore.get().feishu.allowedTenantKeys;

    p.rt.configStore.update({ feishu: { allowedTenantKeys: [] } });
    await assert.rejects(p.feishuLogin(alice), { code: "feishu_tenant_unconfigured", status: 403 });
    const [denied] = p.rt.db.listAudits(1);
    assert.deepEqual([denied.action, denied.target], ["feishu_login_denied", "corp"], "the audit log tells the admin the tenant_key");
    await p.restart();
    assert.deepEqual(allowed(), [], "nobody has signed in: there is no tenant to keep");

    p.rt.configStore.update({ feishu: { allowedTenantKeys: ["corp"] } });
    await p.feishuLogin(alice);
    p.rt.configStore.update({ feishu: { allowedTenantKeys: [] } });
    await p.restart();
    assert.deepEqual(allowed(), ["corp"]);

    p.rt.configStore.update({ feishu: { allowedTenantKeys: ["other"] } });
    await p.feishuLogin({ open_id: "ou_bob", tenant_key: "other", enterprise_email: "bob@corp.test" });
    p.rt.configStore.update({ feishu: { allowedTenantKeys: [] } });
    await p.restart();
    assert.deepEqual(allowed(), [], "two tenants: the admin says which");
  });
});

test("Blocking a member while they claim a key leaves them blocked and the key off", async () => {
  for (const block of [
    (core, id) => core.adminToggleMember(id, false),
    (core) => core.adminSyncFeishuOffboarding({ disableResigned: true }),
  ]) {
    await withPortal(async (p) => {
      const cookie = await p.feishuLogin({ open_id: "ou_bob", enterprise_email: "bob@corp.test" });
      p.feishuResigned.add("ou_bob");
      const { id } = p.member("bob@corp.test");
      let release;
      const minting = new Promise((started) => {
        p.mg.onAddKey = () => {
          started();
          return new Promise((r) => { release = r; });
        };
      });
      const claim = p.post("/api/key/claim", {}, { cookie });
      await minting;
      const blocked = block(p.rt.core, id);
      release();
      await Promise.all([claim, blocked]);

      assert.match(p.member("bob@corp.test").status, /^(disabled|resigned)$/);
      assert.equal(p.mg.keys.length, 2);
      assert.ok(p.mg.keys.every((k) => k.off));
      assert.equal((await p.post("/api/key/claim", {}, { cookie })).status, 403);
    });
  }
});

test("A key already gone from Magpie doesn't keep its member from being blocked or removed", async () => {
  await withPortal(
    async (p) => {
      const cookie = await p.emailLogin("bob@corp.test");
      const gone = (await p.post("/api/key/claim", {}, { cookie })).body.key.id;
      const kept = (await p.post("/api/key/claim", { label: "ci" }, { cookie })).body.key.id;
      p.mg.keys = p.mg.keys.filter((k) => k.id !== gone);
      const { id } = p.member("bob@corp.test");

      assert.equal((await p.rt.core.adminToggleMember(id, false)).member.status, "disabled");
      assert.equal(p.mg.key(kept).off, true);
      await p.rt.core.adminRemoveMember(id, { deleteMagpieKey: true });
      assert.equal(p.member("bob@corp.test"), null);
      assert.equal(p.mg.key(kept), undefined);
    },
    { config: { defaultMaxKeysPerMember: 2 } },
  );
});

test("A blocked member's key that fails to turn off is reported and tried again until it is off", async () => {
  await withPortal(async (p) => {
    const { core, db } = p.rt;
    const cookie = await p.feishuLogin({ open_id: "ou_bob", enterprise_email: "bob@corp.test" });
    const keyId = (await p.post("/api/key/claim", {}, { cookie })).body.key.id;
    const { id } = p.member("bob@corp.test");
    p.feishuResigned.add("ou_bob");
    p.mg.offFails = true;

    await assert.rejects(core.adminToggleMember(id, false), { code: "member_keys_update_failed" });
    assert.equal(p.member("bob@corp.test").status, "disabled");
    assert.equal(db.listAudits(1)[0].ok, 0);

    const [result] = (await core.adminSyncFeishuOffboarding({ disableResigned: true })).results;
    assert.deepEqual([result.disabledKeyIds, result.failedKeyIds], [[], [keyId]]);
    assert.deepEqual([db.listAudits(1)[0].action, db.listAudits(1)[0].ok], ["feishu_resign_disable_failed", 0]);

    await core.retryPendingKeyDisables();
    assert.equal(p.mg.key(keyId).off, false);
    p.mg.offFails = false;
    await p.restart(); // the retry outlives the process that owed it
    await p.rt.core.retryPendingKeyDisables();
    assert.equal(p.mg.key(keyId).off, true);

    // Let back in, the member's key isn't turned off behind the admin's back
    await p.rt.core.adminToggleMember(id, true);
    await p.rt.core.retryPendingKeyDisables();
    assert.equal(p.mg.key(keyId).off, false);
  });
});

test("A key held to an account group that is gone or empty sees nothing in the overview", async () => {
  await withPortal(async (p) => {
    const cookie = await p.emailLogin("bob@corp.test");
    const key = p.mg.key((await p.post("/api/key/claim", {}, { cookie })).body.key.id);
    const seen = async (accounts, accountGroups) => {
      Object.assign(key, { models: [], accounts });
      p.mg.accountGroups = accountGroups;
      const { body } = await p.overview(cookie);
      return [body.models.map((m) => m.id), body.quotas.cards.map((c) => c.user)];
    };
    const group = (accounts) => [{ id: "g1", name: "team", accounts }];

    assert.deepEqual(await seen(["@g1"], group([])), [[], []]);
    assert.deepEqual(await seen(["@g1"], []), [[], []]);
    assert.deepEqual(await seen(["!@g1"], []), [[], []]);
    assert.deepEqual(await seen(["@G1"], group(["zai/zai@vendor.test"])), [["zai/glm"], ["zai@vendor.test"]]);
    // Keeping out a group with no account keeps nothing out
    assert.deepEqual(await seen(["!@g1"], group([])), [["zai/glm", "claude/opus"], ["zai@vendor.test", "claude@vendor.test"]]);
  });
});

test("A rejected member who holds a key can't rotate it", async () => {
  await withPortal(async (p) => {
    const cookie = await p.emailLogin("bob@corp.test");
    assert.equal((await p.post("/api/key/claim", {}, { cookie })).status, 200);
    await p.rt.core.adminRejectMember(p.member("bob@corp.test").id);
    assert.equal((await p.post("/api/key/rotate", {}, { cookie })).status, 403);
    assert.equal((await p.overview(cookie)).status, 403);
  });
});

test("A hub turned off serves no overview, and members can still pick models to be told about", async () => {
  await withPortal(
    async (p) => {
      const cookie = await p.emailLogin("bob@corp.test");
      assert.equal((await p.post("/api/key/claim", {}, { cookie })).status, 200);
      for (const path of ["/api/hub/overview", "/api/hub/pelican-artwork?model=zai/glm"]) {
        const res = await p.get(path, cookie);
        assert.deepEqual([res.status, res.body.code], [503, "hub_disabled"], path);
      }
      assert.deepEqual((await p.get("/api/subscriptions", cookie)).body.availableModels, ["zai/glm"]);
      const saved = await p.post("/api/subscriptions", { enabled: true, models: ["zai/glm", "claude/opus"] }, { cookie });
      assert.equal(saved.status, 200);
      assert.deepEqual([saved.body.models, saved.body.availableModels], [["zai/glm"], ["zai/glm"]]);
    },
    { config: { hub: { enabled: false } } },
  );
});

test("An artwork title naming no character doesn't break the overview or the monitor", async () => {
  await withPortal(async (p) => {
    const cookie = await p.emailLogin("bob@corp.test");
    assert.equal((await p.post("/api/key/claim", {}, { cookie })).status, 200);
    mkdirSync(join(p.dir, "pelican-bench"));
    const code = "<html><title>&#x110000;&#99999999999;&#x41;</title></html>";
    writeFileSync(
      join(p.dir, "pelican-bench", "monitor.json"),
      JSON.stringify({ health: [{ model: { id: "zai/glm" }, status: "completed", checkedAt: Date.now(), lastArtwork: { kind: "html", code } }] }),
    );
    const res = await p.overview(cookie);
    assert.equal(res.status, 200);
    assert.equal(res.body.quality.pelicans[0].artworkTitle, "&#x110000;&#99999999999;A");
    await p.rt.monitorService.pollOnce();
  });
});

test("Only a signed-in colleague is told about the template group, and nobody about the servers behind the portal", async () => {
  await withPortal(
    async (p) => {
      const anonymous = (await p.get("/api/public-config")).body;
      assert.equal(anonymous.groupReady, true);
      assert.ok(!("templateSummary" in anonymous) && !("defaultGroupName" in anonymous));

      const bob = await p.emailLogin("bob@corp.test");
      assert.deepEqual((await p.get("/api/session", bob)).body.templateSummary.models, ["zai/*"]);
      const outsider = await p.emailLogin("eve@outside.test");
      assert.equal((await p.get("/api/session", outsider)).body.templateSummary, null);
      assert.equal((await p.post("/api/key/claim", {}, { cookie: bob })).status, 200);

      const address = new URL(p.mg.url).host;
      await p.mg.close();
      p.rt.configStore.update({ portalTitle: "after the change" }); // drops what was cached
      const down = (await p.get("/api/public-config")).body;
      assert.equal(down.groupReady, false);
      const carol = await p.emailLogin("carol@corp.test");
      const claim = await p.post("/api/key/claim", {}, { cookie: carol });
      assert.deepEqual([claim.status, claim.body.code], [502, "magpie_unavailable"]);
      const state = (await p.get("/api/session", bob)).body;
      assert.ok(state.magpieError);
      for (const told of [down, claim.body, state]) assert.ok(!JSON.stringify(told).includes(address), JSON.stringify(told));
    },
    { config: { registration: { externalEmailMode: "approval" } } },
  );
});

test("A failed send doesn't tell the visitor about the mail server", async () => {
  await withPortal(
    async (p) => {
      const res = await p.post("/api/email/send-code", { email: "bob@corp.test" });
      assert.equal(res.status, 502);
      assert.ok(!res.body.error.includes("mail.internal"), res.body.error);
      assert.match(p.rt.db.listAudits(1)[0].detail, /mail\.internal/, "the admin is still told why");
    },
    { sendMail: () => Promise.reject(new Error("SMTP connect to mail.internal:465 timed out")) },
  );
});

test("Strangers loading the portal or starting sign-ins don't pile up work", async () => {
  await withPortal(async (p) => {
    await Promise.all(Array.from({ length: 30 }, () => p.get("/api/public-config")));
    assert.equal(p.mg.listHits, 1);
    p.rt.configStore.update({ portalTitle: "after the change" });
    await p.get("/api/public-config");
    assert.equal(p.mg.listHits, 2, "a saved config is read anew");

    const start = (clientIp) => p.rt.core.startFeishuOAuth({ redirectUri: "http://x", clientIp });
    for (let i = 0; i < 300; i++) start("203.0.113.1");
    assert.throws(() => start("203.0.113.1"), { code: "feishu_start_rate_limit", status: 429 });
    start("203.0.113.2");
  });
});

test("Pelican artwork runs sandboxed in a page of its own, so the portal's page runs no inline script", async () => {
  await withPortal(async (p) => {
    assert.match((await p.get("/")).headers.get("content-security-policy"), /script-src 'self';/);
    const frame = await p.get("/artwork-frame");
    assert.equal(frame.status, 200);
    assert.match(frame.headers.get("content-security-policy"), /^sandbox allow-scripts; default-src 'none';/);
  });
});

test("Local services get requests with no browser marks, which stop when told and follow no redirect", async () => {
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push(req.headers);
    if (req.url === "/never") return;
    if (req.url === "/stream") return res.write("one");
    if (req.url === "/moved") res.writeHead(302, { Location: "/elsewhere" });
    res.end("ok");
  });
  const url = await listen(srv);
  try {
    assert.equal(await (await localFetch(url)).text(), "ok");
    assert.ok(!Object.keys(seen[0]).some((name) => name === "origin" || name.startsWith("sec-fetch-")));
    assert.equal((await localFetch(`${url}/moved`, { headers: { Authorization: "Bearer k" } })).status, 302);
    assert.equal(seen.length, 2);

    const tooSlow = new Error("too slow");
    const beforeAnswer = new AbortController();
    const pending = localFetch(`${url}/never`, { signal: beforeAnswer.signal });
    setTimeout(() => beforeAnswer.abort(tooSlow), 20);
    await assert.rejects(pending, (err) => err === tooSlow);

    const midBody = new AbortController();
    const reader = (await localFetch(`${url}/stream`, { signal: midBody.signal })).body.getReader();
    await reader.read();
    const rest = reader.read();
    midBody.abort(tooSlow);
    await assert.rejects(rest, (err) => err === tooSlow);
  } finally {
    await close(srv);
  }
  await assert.rejects(localFetch(url), { name: "TypeError", message: "fetch failed" });
});

test("Upgrading from v0.5.0 keeps members and keys, and signs everyone out once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "magpie-portal-mig-"));
  const dbPath = join(dir, "portal.db");
  try {
    const old = await PortalDB.open(dbPath);
    const member = old.upsertMember({ identityKey: "bob@corp.test", email: "bob@corp.test", authMethod: "email" });
    old.addMemberKey({ memberId: member.id, keyId: "k1" });
    // sessions and member_keys as v0.5.0 made them
    old.db.exec(`
      ALTER TABLE member_keys DROP COLUMN off_pending;
      DROP TABLE sessions;
      CREATE TABLE sessions (
        token_hash TEXT PRIMARY KEY, identity_key TEXT NOT NULL, email TEXT NOT NULL DEFAULT '', display_name TEXT NOT NULL DEFAULT '',
        channel TEXT NOT NULL, feishu_open_id TEXT NOT NULL DEFAULT '', feishu_union_id TEXT NOT NULL DEFAULT '',
        feishu_tenant_key TEXT NOT NULL DEFAULT '', feishu_avatar TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
      );
      INSERT INTO sessions (token_hash, identity_key, email, channel, created_at, expires_at)
      VALUES ('old', 'bob@corp.test', 'bob@corp.test', 'email', 1, 99999999999999);
    `);
    old.close();

    const db = await PortalDB.open(dbPath);
    assert.equal(db.getSession("old"), null);
    assert.deepEqual(db.listMemberKeys(member.id).map((k) => [k.key_id, k.off_pending]), [["k1", 0]]);
    const session = { memberId: member.id, identityKey: "bob@corp.test", channel: "email", createdAt: 1, expiresAt: 99999999999999 };
    db.createSession({ ...session, tokenHash: "new" });
    db.close();

    const again = await PortalDB.open(dbPath);
    assert.equal(again.getSession("new").member_id, member.id, "only the first start after the upgrade signs anyone out");
    again.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
