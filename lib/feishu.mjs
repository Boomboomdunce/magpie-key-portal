import { createHash, randomBytes } from "node:crypto";

export function feishuEndpoints(platform = "feishu", overrides = {}) {
  const isLark = platform === "lark";
  return {
    authorizeUrl:
      overrides.authorizeUrl ||
      (isLark
        ? "https://accounts.larksuite.com/open-apis/authen/v1/authorize"
        : "https://accounts.feishu.cn/open-apis/authen/v1/authorize"),
    // v2, although Feishu marks it deprecated: v3 (accounts.…/oauth/v3/token)
    // answers 20049 to a correct S256 verifier (larksuite/oapi-sdk-go#230).
    tokenUrl:
      overrides.tokenUrl ||
      (isLark
        ? "https://open.larksuite.com/open-apis/authen/v2/oauth/token"
        : "https://open.feishu.cn/open-apis/authen/v2/oauth/token"),
    userInfoUrl:
      overrides.userInfoUrl ||
      (isLark
        ? "https://open.larksuite.com/open-apis/authen/v1/user_info"
        : "https://open.feishu.cn/open-apis/authen/v1/user_info"),
    tenantTokenUrl:
      overrides.tenantTokenUrl ||
      (isLark
        ? "https://open.larksuite.com/open-apis/auth/v3/tenant_access_token/internal"
        : "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal"),
    contactUserBaseUrl:
      overrides.contactUserBaseUrl ||
      (isLark
        ? "https://open.larksuite.com/open-apis/contact/v3/users"
        : "https://open.feishu.cn/open-apis/contact/v3/users"),
  };
}

export function createPkcePair() {
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function buildFeishuAuthorizeUrl({ feishu, redirectUri, state, codeChallenge, endpoints }) {
  const ep = feishuEndpoints(feishu.platform, endpoints);
  const u = new URL(ep.authorizeUrl);
  u.searchParams.set("client_id", feishu.appId);
  u.searchParams.set("redirect_uri", redirectUri);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("state", state);
  if (codeChallenge) {
    u.searchParams.set("code_challenge", codeChallenge);
    u.searchParams.set("code_challenge_method", "S256");
  }
  if (feishu.oauthScopes && feishu.oauthScopes.trim()) {
    u.searchParams.set("scope", feishu.oauthScopes.trim());
  }
  return u.href;
}

export async function exchangeFeishuCode({
  feishu,
  code,
  redirectUri,
  codeVerifier,
  endpoints,
  fetchImpl = fetch,
}) {
  const ep = feishuEndpoints(feishu.platform, endpoints);
  const body = {
    grant_type: "authorization_code",
    client_id: feishu.appId,
    client_secret: feishu.appSecret,
    code,
    redirect_uri: redirectUri,
  };
  if (codeVerifier) body.code_verifier = codeVerifier;

  const res = await fetchImpl(ep.tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || (data.code !== undefined && data.code !== 0) || !data.access_token) {
    const desc = data.error_description || data.msg || data.error || `HTTP ${res.status}`;
    throw new Error(`飞书 OAuth 换取 Token 失败 (${data.code ?? res.status}): ${desc}`);
  }
  return {
    accessToken: data.access_token,
    expiresIn: Number(data.expires_in || 0),
    scope: String(data.scope || ""),
  };
}

export async function fetchFeishuUserInfo({ feishu, accessToken, endpoints, fetchImpl = fetch }) {
  const ep = feishuEndpoints(feishu.platform, endpoints);
  const res = await fetchImpl(ep.userInfoUrl, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(15_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.code !== 0 || !data.data) {
    const code = data.code ?? res.status;
    if (code === 20021) throw new Error("该飞书账号已离职，无法登录");
    if (code === 20022) throw new Error("该飞书账号已冻结，无法登录");
    throw new Error(`获取飞书用户信息失败 (${code}): ${data.msg || `HTTP ${res.status}`}`);
  }
  const u = data.data;
  return {
    openId: String(u.open_id || "").trim(),
    unionId: String(u.union_id || "").trim(),
    userId: String(u.user_id || "").trim(),
    tenantKey: String(u.tenant_key || "").trim(),
    name: String(u.name || u.en_name || "").trim(),
    enName: String(u.en_name || "").trim(),
    email: String(u.email || "").trim().toLowerCase(),
    enterpriseEmail: String(u.enterprise_email || "").trim().toLowerCase(),
    avatarUrl: String(u.avatar_middle || u.avatar_url || u.avatar_thumb || "").trim(),
  };
}

export async function fetchFeishuTenantToken({ feishu, endpoints, fetchImpl = fetch }) {
  if (!feishu.appId || !feishu.appSecret) {
    throw new Error("未配置飞书 App ID 或 App Secret");
  }
  const ep = feishuEndpoints(feishu.platform, endpoints);
  const res = await fetchImpl(ep.tenantTokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      app_id: feishu.appId,
      app_secret: feishu.appSecret,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.code !== 0 || !data.tenant_access_token) {
    throw new Error(`获取飞书 tenant_access_token 失败 (${data.code ?? res.status}): ${data.msg || `HTTP ${res.status}`}`);
  }
  return {
    tenantAccessToken: data.tenant_access_token,
    expire: Number(data.expire || 0),
  };
}

export async function fetchFeishuContactStatus({
  feishu,
  tenantAccessToken,
  openId,
  endpoints,
  fetchImpl = fetch,
}) {
  const ep = feishuEndpoints(feishu.platform, endpoints);
  const url = `${ep.contactUserBaseUrl}/${encodeURIComponent(openId)}?user_id_type=open_id`;
  const res = await fetchImpl(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${tenantAccessToken}`,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(15_000),
  });
  const data = await res.json().catch(() => ({}));
  if (data.code === 41050) {
    return { ok: false, state: "no_scope", message: "飞书应用通讯录权限范围未覆盖该成员 (41050)" };
  }
  if (data.code === 41012 || res.status === 404) {
    return { ok: true, state: "not_found", resigned: true, frozen: false, exited: true, message: "通讯录未找到该成员" };
  }
  if (!res.ok || data.code !== 0 || !data.data?.user) {
    return {
      ok: false,
      state: "error",
      message: `查询通讯录失败 (${data.code ?? res.status}): ${data.msg || `HTTP ${res.status}`}`,
    };
  }
  const st = data.data.user.status || {};
  const resigned = Boolean(st.is_resigned);
  const frozen = Boolean(st.is_frozen);
  const exited = Boolean(st.is_exited);
  const activated = st.is_activated !== false;
  let state = "active";
  if (resigned) state = "resigned";
  else if (exited) state = "exited";
  else if (frozen) state = "frozen";
  else if (!activated) state = "inactive";

  return {
    ok: true,
    state,
    resigned: resigned || exited || frozen,
    frozen,
    exited,
    activated,
    email: String(data.data.user.enterprise_email || data.data.user.email || "").trim().toLowerCase(),
    name: String(data.data.user.name || "").trim(),
  };
}
