import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import test from "node:test";
import {
  buildFeishuAuthorizeUrl,
  createPkcePair,
  exchangeFeishuCode,
  feishuEndpoints,
  fetchFeishuContactStatus,
  fetchFeishuTenantToken,
  fetchFeishuUserInfo,
} from "../lib/feishu.mjs";

function startMockFeishu() {
  let expectedChallenge = "";
  const contactMap = new Map([
    ["ou_active", { code: 0, data: { user: { name: "Alice", email: "alice@company.test", status: { is_resigned: false, is_frozen: false, is_exited: false, is_activated: true } } } }],
    ["ou_resigned", { code: 0, data: { user: { name: "Bob", email: "bob@company.test", status: { is_resigned: true, is_frozen: false, is_exited: false, is_activated: false } } } }],
    ["ou_noscope", { code: 41050, msg: "no user authority" }],
  ]);

  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};

    if (req.method === "POST" && u.pathname === "/authen/v2/oauth/token") {
      if (body.client_id !== "cli_test" || body.client_secret !== "sec_test") {
        res.writeHead(400, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ code: 20002, error: "invalid_client", error_description: "bad secret" }));
      }
      const computed = createHash("sha256").update(body.code_verifier || "").digest("base64url");
      if (expectedChallenge && computed !== expectedChallenge) {
        res.writeHead(400, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ code: 20049, error: "invalid_grant", error_description: "pkce mismatch" }));
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ code: 0, access_token: `u-tok-${body.code}`, expires_in: 7200, token_type: "Bearer" }));
    }

    if (req.method === "GET" && u.pathname === "/authen/v1/user_info") {
      const auth = req.headers.authorization || "";
      if (auth === "Bearer u-tok-resigned_code") {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ code: 20021, msg: "user resigned" }));
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          code: 0,
          msg: "success",
          data: {
            name: "张敏",
            en_name: "Alice Zhang",
            open_id: "ou_active",
            union_id: "on_active",
            tenant_key: "tenant_corp_1",
            email: "personal@other.test",
            enterprise_email: "alice@company.test",
            avatar_url: "https://example.test/a.png",
          },
        }),
      );
    }

    if (req.method === "POST" && u.pathname === "/auth/v3/tenant_access_token/internal") {
      if (body.app_id === "cli_test" && body.app_secret === "sec_test") {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ code: 0, tenant_access_token: "t-mock-token", expire: 7200 }));
      }
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ code: 10003, msg: "invalid secret" }));
    }

    if (req.method === "GET" && u.pathname.startsWith("/contact/v3/users/")) {
      const openId = decodeURIComponent(u.pathname.split("/").pop());
      const payload = contactMap.get(openId) || { code: 41012, msg: "not found" };
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify(payload));
    }

    res.writeHead(404);
    res.end();
  });

  return new Promise((resolve) => {
    srv.listen(0, "127.0.0.1", () => {
      const base = `http://127.0.0.1:${srv.address().port}`;
      resolve({
        setExpectedChallenge: (c) => { expectedChallenge = c; },
        endpoints: {
          authorizeUrl: `${base}/authorize`,
          tokenUrl: `${base}/authen/v2/oauth/token`,
          userInfoUrl: `${base}/authen/v1/user_info`,
          tenantTokenUrl: `${base}/auth/v3/tenant_access_token/internal`,
          contactUserBaseUrl: `${base}/contact/v3/users`,
        },
        close: () => new Promise((r) => srv.close(() => r())),
      });
    });
  });
}

test("Feishu & Lark default endpoints map to OAuth v2 tokens and official hosts", () => {
  const f = feishuEndpoints("feishu");
  assert.equal(f.authorizeUrl, "https://accounts.feishu.cn/open-apis/authen/v1/authorize");
  assert.equal(f.tokenUrl, "https://open.feishu.cn/open-apis/authen/v2/oauth/token");
  assert.equal(f.userInfoUrl, "https://open.feishu.cn/open-apis/authen/v1/user_info");

  const l = feishuEndpoints("lark");
  assert.equal(l.authorizeUrl, "https://accounts.larksuite.com/open-apis/authen/v1/authorize");
  assert.equal(l.tokenUrl, "https://open.larksuite.com/open-apis/authen/v2/oauth/token");
  assert.equal(l.userInfoUrl, "https://open.larksuite.com/open-apis/authen/v1/user_info");
});

test("Feishu OAuth PKCE S256 token exchange, user_info, and Contact v3 offboarding checks", async () => {
  const mock = await startMockFeishu();
  try {
    const feishu = { platform: "feishu", appId: "cli_test", appSecret: "sec_test", oauthScopes: "contact:user.email:readonly" };
    const pkce = createPkcePair();
    mock.setExpectedChallenge(pkce.challenge);

    const authUrl = new URL(
      buildFeishuAuthorizeUrl({
        feishu,
        redirectUri: "https://portal.test/_register/api/feishu/callback",
        state: "state123",
        codeChallenge: pkce.challenge,
        endpoints: mock.endpoints,
      }),
    );
    assert.equal(authUrl.searchParams.get("client_id"), "cli_test");
    assert.equal(authUrl.searchParams.get("code_challenge"), pkce.challenge);
    assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");

    // Wrong verifier rejected
    await assert.rejects(
      () =>
        exchangeFeishuCode({
          feishu,
          code: "good_code",
          redirectUri: "https://portal.test/_register/api/feishu/callback",
          codeVerifier: "wrong-verifier",
          endpoints: mock.endpoints,
        }),
      /20049/,
    );

    // Valid PKCE succeeds
    const tok = await exchangeFeishuCode({
      feishu,
      code: "good_code",
      redirectUri: "https://portal.test/_register/api/feishu/callback",
      codeVerifier: pkce.verifier,
      endpoints: mock.endpoints,
    });
    assert.equal(tok.accessToken, "u-tok-good_code");

    const user = await fetchFeishuUserInfo({ feishu, accessToken: tok.accessToken, endpoints: mock.endpoints });
    assert.equal(user.openId, "ou_active");
    assert.equal(user.enterpriseEmail, "alice@company.test");
    assert.equal(user.tenantKey, "tenant_corp_1");

    // Resigned error 20021 handled cleanly
    await assert.rejects(
      () => fetchFeishuUserInfo({ feishu, accessToken: "u-tok-resigned_code", endpoints: mock.endpoints }),
      /已离职/,
    );

    // Tenant token + contact offboarding check
    const tenant = await fetchFeishuTenantToken({ feishu, endpoints: mock.endpoints });
    assert.equal(tenant.tenantAccessToken, "t-mock-token");

    const activeSt = await fetchFeishuContactStatus({ feishu, tenantAccessToken: tenant.tenantAccessToken, openId: "ou_active", endpoints: mock.endpoints });
    assert.equal(activeSt.ok, true);
    assert.equal(activeSt.resigned, false);

    const resignedSt = await fetchFeishuContactStatus({ feishu, tenantAccessToken: tenant.tenantAccessToken, openId: "ou_resigned", endpoints: mock.endpoints });
    assert.equal(resignedSt.ok, true);
    assert.equal(resignedSt.resigned, true);
    assert.equal(resignedSt.state, "resigned");

    const noScopeSt = await fetchFeishuContactStatus({ feishu, tenantAccessToken: tenant.tenantAccessToken, openId: "ou_noscope", endpoints: mock.endpoints });
    assert.equal(noScopeSt.ok, false);
    assert.equal(noScopeSt.state, "no_scope");
  } finally {
    await mock.close();
  }
});
