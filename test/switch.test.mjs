import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PortalDB } from "../lib/db.mjs";
import { startDualServers } from "../lib/runtime.mjs";

const ADMIN_KEY = "sk-magpie-key-test-admin-local-0001";
const MIN = 60_000;

/** A Magpie with providers to switch: the gateway's lists and providers.json always agree, as the real one's do. */
async function startMagpie(dir) {
  const mg = {
    providers: {
      codex: { name: "ChatGPT", models: ["codex/gpt-5.4", "codex/gpt-5.4-mini"], accounts: { a: true, b: true } },
      zai: { name: "Z.ai", models: ["zai/glm"], accounts: { k: true } },
    },
    groups: [
      { id: "solo", members: ["codex/gpt-5.4"] },
      { id: "mixed", members: ["codex/gpt-5.4", "zai/glm"] },
    ],
    keys: [],
    accountGroups: [{ id: "only_b", name: "b", accounts: ["codex/b"] }],
    down: "", // a path that answers 503
  };
  const isOn = (pid) => {
    const p = mg.providers[pid];
    return p && !(p.off && !(Date.parse(p.offUntil) <= Date.now()));
  };
  mg.save = () =>
    writeFileSync(
      join(dir, "providers.json"),
      JSON.stringify({
        providers: Object.entries(mg.providers).map(([id, p]) => ({ id, name: p.name, off: p.off, offUntil: p.offUntil })),
        groups: mg.groups,
      }),
    );
  mg.set = (pid, patch) => {
    Object.assign(mg.providers[pid], patch);
    mg.save();
  };
  mg.save();
  const srv = http.createServer((req, res) => {
    const path = new URL(req.url, "http://x").pathname;
    const json = (status, data) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (mg.down && path.startsWith(mg.down)) return json(503, { error: "restarting" });
    if (path === "/v1/models") {
      const direct = Object.keys(mg.providers).filter(isOn).flatMap((pid) => mg.providers[pid].models);
      const groups = mg.groups.filter((g) => g.members.some((m) => isOn(m.split("/")[0]))).map((g) => `group/${g.id}`);
      return json(200, { data: [...groups, ...direct].map((id) => ({ id })) });
    }
    if (path === "/v1/magpie/accounts") {
      return json(200, {
        data: Object.entries(mg.providers).flatMap(([pid, p]) =>
          Object.entries(p.accounts).map(([id, on]) => ({
            provider: pid, providerName: p.name, id, kind: "account", user: `${id}@vendor.test`, on: on && isOn(pid),
          })),
        ),
      });
    }
    if (req.headers.authorization !== `Bearer ${ADMIN_KEY}`) return json(401, { error: "unauthorized" });
    return json(200, { keys: mg.keys, accountGroups: mg.accountGroups });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  mg.url = `http://127.0.0.1:${srv.address().port}`;
  mg.close = () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); });
  return mg;
}

/** A portal watching that Magpie, with the state it is in at first already seen. */
async function withPortal(fn, { config = {}, before } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "magpie-portal-switch-"));
  const mg = await startMagpie(dir);
  const mails = [];
  const fpStarted = [];
  const start = () =>
    startDualServers({
      port: 0,
      portalPort: 0,
      gatewayUrl: mg.url,
      adminKey: ADMIN_KEY,
      configDir: dir,
      dataDir: join(dir, "key-portal"),
      disableMonitorTimer: true,
      fingerprintClient: {
        checkHealth: async () => ({ reachable: false }),
        listJobs: async () => [],
        startJob: async ({ models }) => {
          fpStarted.push(models);
          return { job: { id: "job" }, targets: models.map((model) => ({ model })), skipped: [] };
        },
      },
      sendMail: async (mail) => {
        mails.push(mail);
        return { ok: true };
      },
    });
  const p = { mg, mails, fpStarted, now: Date.now(), rt: await start() };
  p.rt.configStore.update({
    portalTitle: "Portal",
    registration: { allowedDomains: ["corp.test"] },
    email: { enabled: true, smtp: { host: "smtp.corp.test", user: "portal@corp.test", pass: "x" } },
    monitor: { adminEmails: ["admin@corp.test"] },
  });
  p.rt.configStore.update(config);
  p.restart = async () => {
    await p.rt.close();
    p.rt = await start();
  };
  p.join = (name, key = {}, sub = {}) => {
    const email = `${name}@corp.test`;
    const member = p.rt.db.upsertMember({ identityKey: email, email, authMethod: "email" });
    p.rt.db.updateMember(member.id, { status: "active" });
    p.rt.db.addMemberKey({ memberId: member.id, keyId: `k_${name}` });
    p.rt.db.upsertAlertSubscription({ memberId: member.id, enabled: true, ...sub });
    mg.keys.push({ id: `k_${name}`, name, models: [], accounts: [], quotas: true, off: false, ...key });
    return member;
  };
  p.poll = (opts = {}) => p.rt.monitorService.pollOnce({ now: (p.now += MIN), ...opts });
  /** The emails sent once what was just switched has settled, by who got them. */
  p.told = async () => {
    mails.length = 0;
    await p.poll();
    assert.equal(mails.length, 0, "nothing is told before the switch has settled");
    await p.poll();
    const got = Object.fromEntries(mails.map((m) => [m.to.split("@")[0], m]));
    assert.equal(Object.keys(got).length, mails.length, "one email each");
    await p.poll();
    assert.equal(mails.length, Object.keys(got).length, "nothing is told twice");
    return got;
  };
  try {
    before?.(p);
    await p.poll();
    assert.equal(mails.length, 0, "the state found at first is not a change");
    await fn(p);
  } finally {
    await p.rt.close();
    await mg.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("Turning a provider off and on tells the subscribers whose models it serves", async () => {
  await withPortal(async (p) => {
    p.join("alice");
    p.join("zoe", { models: ["zai/*"] });
    p.join("mia", { models: ["group/mixed"] });

    p.mg.set("codex", { off: true });
    const off = await p.told();
    assert.deepEqual(Object.keys(off), ["alice"], "not one without its models, one whose group goes on, or the admin");
    assert.equal(off.alice.subject, "[Portal] ChatGPT：已暂停使用");
    assert.match(off.alice.text, /暂不可用的模型：group\/solo、codex\/gpt-5\.4、codex\/gpt-5\.4-mini\n/);
    assert.match(off.alice.text, /不受影响的模型：group\/mixed/);
    assert.match(off.alice.html, /codex\/gpt-5\.4-mini/);
    assert.ok(!/vendor\.test/.test(off.alice.text + off.alice.html));

    p.mg.set("codex", { off: false });
    const on = await p.told();
    assert.deepEqual(Object.keys(on).sort(), ["alice", "mia"]);
    assert.equal(on.alice.subject, "[Portal] ChatGPT：已恢复使用");
    assert.match(on.alice.text, /启用中的账号：2 \/ 2/);

    const [log] = p.rt.db.listAlertLogs(1);
    assert.deepEqual([log.source, log.event_type, log.model_id, log.ok], ["switch", "resumed", "codex/*", 1]);
  });
});

test("Turning an account off tells each member by the accounts their keys may use", async () => {
  await withPortal(async (p) => {
    p.join("alice");
    p.join("carol", { accounts: ["!@only_b"] });

    p.mg.set("codex", { accounts: { a: true, b: false } });
    const offB = await p.told();
    assert.deepEqual(Object.keys(offB), ["alice"], "carol never could use b");
    assert.equal(offB.alice.subject, "[Portal] ChatGPT：已停用 1 个账号，仍可正常使用");
    assert.match(offB.alice.text, /启用中的账号：1 \/ 2/);
    assert.ok(!/vendor\.test/.test(offB.alice.text + offB.alice.html));

    p.mg.set("codex", { accounts: { a: false, b: true } });
    const swapped = await p.told();
    assert.equal(swapped.alice.subject, "[Portal] ChatGPT：已停用 1 个、重新启用 1 个账号，仍可正常使用");
    assert.equal(swapped.carol.subject, "[Portal] ChatGPT：已暂停使用", "a was all carol had");

    p.mg.set("codex", { accounts: { a: true, b: true } });
    const back = await p.told();
    assert.equal(back.alice.subject, "[Portal] ChatGPT：已重新启用 1 个账号");
    assert.equal(back.carol.subject, "[Portal] ChatGPT：已恢复使用");
  });
});

test("Switches flipped in a row make one email, and one flipped back makes none", async () => {
  await withPortal(async (p) => {
    p.join("alice");
    p.mg.set("codex", { off: true });
    await p.poll();
    p.mg.set("codex", { off: false });
    await p.poll();
    await p.poll();
    assert.equal(p.mails.length, 0);

    // Off, the bad account taken out, and on again before the first is told
    p.mg.set("codex", { off: true });
    await p.poll();
    p.mg.set("codex", { off: false, accounts: { a: true, b: false } });
    assert.equal((await p.told()).alice.subject, "[Portal] ChatGPT：已停用 1 个账号，仍可正常使用");

    // Accounts switched while the provider is off are told of once it is back
    p.mg.set("codex", { off: true });
    await p.told();
    p.mg.set("codex", { accounts: { a: true, b: true } });
    assert.deepEqual(await p.told(), {});
    p.mg.set("codex", { off: false });
    assert.match((await p.told()).alice.text, /启用中的账号：2 \/ 2/);
  });
});

test("Who isn't told: members who opted out, watch other models, or are blocked; nobody once the admin turns it off", async () => {
  await withPortal(async (p) => {
    p.join("alice");
    p.join("optout", {}, { notifySwitch: false });
    p.join("other", {}, { models: ["zai/glm"] });
    p.join("unsubscribed", {}, { enabled: false });
    p.join("keyoff", { off: true });
    p.rt.db.updateMember(p.join("blocked").id, { status: "disabled" });
    p.mg.set("codex", { off: true });
    assert.deepEqual(Object.keys(await p.told()), ["alice"]);

    p.rt.configStore.update({ monitor: { notifyOnSwitch: false } });
    p.mg.set("codex", { off: false });
    assert.deepEqual(await p.told(), {});
    p.rt.configStore.update({ monitor: { notifyOnSwitch: true } });
    assert.deepEqual(await p.told(), {}, "what happened meanwhile isn't told late");
  });
});

test("Magpie not answering is never taken for a provider turned off, and loses no change", async () => {
  await withPortal(async (p) => {
    p.join("alice");
    for (const path of ["/v1/magpie/accounts", "/v1/models"]) {
      p.mg.down = path;
      await p.poll();
      await p.poll();
      p.mg.down = "";
      assert.deepEqual(await p.told(), {}, path);
    }
    // A plugin's provider is gone from the lists while its host restarts
    const { codex } = p.mg.providers;
    delete p.mg.providers.codex;
    p.mg.save();
    await p.poll();
    await p.poll();
    p.mg.providers.codex = codex;
    p.mg.save();
    assert.deepEqual(await p.told(), {});

    // The keys can't be read just as the change is due: it is told once they can, by another process if need be
    p.mg.set("codex", { off: true });
    await p.poll();
    p.mg.down = "/v1/magpie/admin";
    await p.poll();
    assert.equal(p.mails.length, 0);
    p.mg.down = "";
    await p.restart();
    await p.poll();
    assert.deepEqual(p.mails.map((m) => m.subject), ["[Portal] ChatGPT：已暂停使用"]);
  });
});

test("A provider found off at first is told of when it comes back, by itself too", async () => {
  await withPortal(
    async (p) => {
      p.join("alice");
      p.mg.set("codex", { offUntil: new Date(Date.now() - 1000).toISOString() });
      const { alice } = await p.told();
      assert.equal(alice.subject, "[Portal] ChatGPT：已恢复使用");
      assert.match(alice.text, /已恢复的模型：group\/solo、group\/mixed、codex\/gpt-5\.4/);

      const until = new Date(p.now + 24 * 60 * MIN);
      p.mg.set("codex", { offUntil: until.toISOString() });
      assert.ok((await p.told()).alice.text.includes(`预计恢复：${until.toISOString().slice(0, 19).replace("T", " ")} UTC`));
    },
    { before: (p) => p.mg.set("codex", { off: true }) },
  );
});

test("The email says which of what was turned off had failed its last check", async () => {
  await withPortal(async (p) => {
    p.join("alice");
    const alert = (account, active) =>
      p.rt.db.upsertAlertState({
        stateKey: `fp:codex/gpt-5.4:${account}`, source: "fingerprint", modelId: "codex/gpt-5.4", accountLabel: account,
        lastStatus: "suspect", alertActive: active,
      });
    alert("b@vendor.test", 1);
    p.mg.set("codex", { accounts: { a: true, b: false } });
    assert.match((await p.told()).alice.text, /检测情况：停用的账号中有 1 个最近检测异常\n/);

    alert("a@vendor.test", 1);
    p.mg.set("codex", { accounts: { a: true, b: true } });
    assert.match((await p.told()).alice.text, /检测情况：启用中的账号仍有 2 个最近检测异常\n/);
    p.mg.set("codex", { off: true });
    assert.match((await p.told()).alice.text, /检测情况：停用前检测异常：codex\/gpt-5\.4\n/);
  });
});

test("Scheduled checks wait for a provider that is off, and run once it is back", async () => {
  await withPortal(
    async (p) => {
      p.mg.set("codex", { off: true });
      for (let i = 0; i < 3; i++) await p.poll({ allowSchedule: true });
      assert.deepEqual([p.fpStarted, p.rt.db.listAlertLogs()], [[], []]);
      assert.equal((await p.rt.monitorService.getAdminStatus()).scheduleRuntime.providersOff, true);

      p.mg.set("codex", { off: false });
      await p.poll({ allowSchedule: true });
      assert.deepEqual(p.fpStarted, [["codex/gpt-5.4"]]);
    },
    { config: { monitor: { schedule: { enabled: true, models: ["codex/gpt-5.4"] }, pelicanSchedule: { enabled: false } } } },
  );
});

test("Saving a subscription while a provider is off keeps its models picked", async () => {
  await withPortal(async (p) => {
    const member = p.join("alice", {}, { models: ["codex/gpt-5.4"] });
    const session = { member_id: member.id, channel: "email", email: "alice@corp.test" };
    p.mg.set("codex", { off: true });
    const { core } = p.rt;
    assert.ok((await core.getMemberSubscription(session)).availableModels.includes("codex/gpt-5.4"));
    const saved = await core.saveMemberSubscription(session, { enabled: true, models: ["codex/gpt-5.4", "nope/x"], notifySwitch: false });
    assert.deepEqual([saved.models, saved.notifySwitch], [["codex/gpt-5.4"], false]);
  });
});

test("Subscriptions made before this version are told of switches", async () => {
  const dir = mkdtempSync(join(tmpdir(), "magpie-portal-mig-"));
  try {
    const old = await PortalDB.open(join(dir, "portal.db"));
    const { id } = old.upsertMember({ identityKey: "bob@corp.test", email: "bob@corp.test" });
    old.upsertAlertSubscription({ memberId: id, enabled: true, models: ["zai/glm"] });
    old.db.exec("ALTER TABLE alert_subscriptions DROP COLUMN notify_switch");
    old.close();
    const db = await PortalDB.open(join(dir, "portal.db"));
    const sub = db.getAlertSubscription(id);
    assert.deepEqual([sub.enabled, sub.models_json, sub.notify_switch], [1, '["zai/glm"]', 1]);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
