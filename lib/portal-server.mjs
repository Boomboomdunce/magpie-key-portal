import { readFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import {
  formatCookie,
  getClientIp,
  getRequestOrigin,
  isHttpsRequest,
  parseCookies,
  readJsonBody,
  sendError,
  sendFile,
  sendJson,
  sendText,
} from "./http-utils.mjs";
import { extractBearerToken, HUB_VERSION, nonLoopbackIp } from "./hub-service.mjs";
import { PortalError } from "./portal-core.mjs";

const SESSION_COOKIE = "magpie_portal_sid";
const OAUTH_COOKIE = "magpie_portal_oauth";

// Allow sandboxed data:text/html Pelican preview iframes while keeping portal scripts/connect strictly same-origin.
const PORTAL_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self'; frame-src data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

const HUB_UI_CSP = [
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-src data:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'self'",
].join("; ");

function stripPortalPrefix(pathname, prefix) {
  if (!prefix) return pathname;
  if (pathname === prefix) return "";
  if (pathname.startsWith(`${prefix}/`)) return pathname.slice(prefix.length);
  return pathname;
}

function checkPortalCsrf(req, trustProxy) {
  if (req.headers["x-portal-action"] !== "1") {
    throw new PortalError("缺少必要的安全请求头", 403, "csrf_header_missing");
  }
  const origin = req.headers.origin;
  if (origin) {
    const expected = getRequestOrigin(req, trustProxy);
    if (expected && origin.toLowerCase() !== expected.toLowerCase()) {
      throw new PortalError("跨站请求已被拒绝", 403, "csrf_origin_mismatch");
    }
  }
}

function escapeHtml(s) {
  return String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function renderOAuthErrorHtml(message, backHref) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>登录未完成 · Magpie Key Portal</title>
  <style>
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0f1217; color: #edf1f7; font: 14px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif; padding: 20px; }
    .card { max-width: 440px; width: 100%; background: #171b22; border: 1px solid #2a313e; border-radius: 14px; padding: 26px; text-align: center; }
    h1 { margin: 0 0 10px; font-size: 18px; color: #f87171; }
    p { margin: 0 0 18px; color: #98a2b3; word-break: break-word; }
    a { display: inline-block; padding: 8px 18px; border-radius: 8px; background: #2563eb; color: #fff; text-decoration: none; font-weight: 500; }
  </style>
</head>
<body>
  <div class="card">
    <h1>飞书登录验证未通过</h1>
    <p>${escapeHtml(message)}</p>
    <a href="${escapeHtml(backHref)}">返回自助注册门户</a>
  </div>
</body>
</html>`;
}

/**
 * Public self-service portal + backward-compatible /_hub/* server.
 * Security invariant: ZERO admin routes are mounted on this server.
 */
export function createPortalServer({ core, hubService = null, uiDir, portalPrefix = "/_register", hubPrefix = "/_hub" }) {
  const cookiePath = portalPrefix ? `${portalPrefix}` : "/";
  const hubUiDir = join(uiDir, "hub");

  return http.createServer(async (req, res) => {
    try {
      const cfg = core.cfg();
      const trustProxy = cfg.trustProxy !== false;
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const rawPath = url.pathname;
      const method = (req.method || "GET").toUpperCase();
      const isRead = method === "GET" || method === "HEAD";
      const headOnly = method === "HEAD";

      // --- Backward-compatible /_hub/* Remote Hub endpoints (Bearer gateway key auth) ---
      if (hubPrefix && hubService && cfg.hub?.enabled !== false && (rawPath === hubPrefix || rawPath.startsWith(`${hubPrefix}/`))) {
        if (isRead && rawPath === hubPrefix) {
          res.writeHead(302, { Location: `${hubPrefix}/`, "Cache-Control": "no-store" });
          res.end();
          return;
        }
        const hubSub = rawPath.slice(hubPrefix.length) || "/";
        if (isRead && hubSub === "/healthz") {
          return sendJson(res, 200, { ok: true, service: "magpie-team-hub", version: HUB_VERSION, prefix: hubPrefix }, {}, headOnly);
        }
        if (isRead && (hubSub === "/" || hubSub === "/index.html")) {
          const rawHtml = readFileSync(join(hubUiDir, "index.html"), "utf8");
          const hubTitle = cfg.hub?.title || cfg.portalTitle || "Magpie 远端总览";
          const meta = `<meta name="hub-title" content="${escapeHtml(hubTitle)}">`;
          const html = rawHtml.includes("<!--HUB_META-->") ? rawHtml.replace("<!--HUB_META-->", meta) : rawHtml;
          return sendText(
            res,
            200,
            html,
            "text/html; charset=utf-8",
            { "Content-Security-Policy": HUB_UI_CSP, "Referrer-Policy": "no-referrer" },
            headOnly,
          );
        }
        if (isRead && (hubSub === "/app.mjs" || hubSub === "/styles.css" || hubSub === "/icon.svg")) {
          return sendFile(res, join(hubUiDir, hubSub.slice(1)), { "Referrer-Policy": "no-referrer" }, headOnly);
        }
        if (method === "GET" && hubSub === "/api/overview") {
          const token = extractBearerToken(req.headers);
          const safeIp = nonLoopbackIp(req.headers["x-forwarded-for"], req.socket?.remoteAddress);
          const r = await hubService.getOverviewByBearer(token, safeIp);
          return sendJson(res, r.status, r.data);
        }
        if (method === "GET" && hubSub === "/api/pelican-artwork") {
          const token = extractBearerToken(req.headers);
          const safeIp = nonLoopbackIp(req.headers["x-forwarded-for"], req.socket?.remoteAddress);
          const modelId = url.searchParams.get("model") || "";
          const versionId = url.searchParams.get("version") || "";
          const r = await hubService.getPelicanArtworkByBearer(token, safeIp, modelId, versionId);
          return sendJson(res, r.status, r.data);
        }
        return sendText(res, 404, "Not found");
      }

      // Redirect bare /_register to /_register/ so relative asset URLs resolve under the prefix
      if (isRead && portalPrefix && rawPath === portalPrefix) {
        res.writeHead(302, { Location: `${portalPrefix}/`, "Cache-Control": "no-store" });
        res.end();
        return;
      }

      const relPath = stripPortalPrefix(rawPath, portalPrefix) || "/";

      if (isRead && relPath === "/healthz") {
        return sendJson(res, 200, { ok: true, role: "portal", portalPrefix }, {}, headOnly);
      }

      // Static Portal UI assets
      if (isRead && (relPath === "/" || relPath === "/index.html" || relPath === "/portal.html")) {
        return sendFile(
          res,
          join(uiDir, "portal.html"),
          {
            "Content-Security-Policy": PORTAL_CSP,
            "Referrer-Policy": "no-referrer",
          },
          headOnly,
        );
      }
      if (isRead && relPath === "/portal.js") {
        return sendFile(res, join(uiDir, "portal.js"), {}, headOnly);
      }
      if (isRead && relPath === "/styles.css") {
        return sendFile(res, join(uiDir, "styles.css"), {}, headOnly);
      }
      if (isRead && relPath === "/icon.svg") {
        return sendFile(res, join(uiDir, "icon.svg"), {}, headOnly);
      }

      const secure = isHttpsRequest(req, trustProxy);
      const clientIp = getClientIp(req, trustProxy);
      const origin = getRequestOrigin(req, trustProxy);

      // --- Public Self-Service API ---
      if (method === "GET" && relPath === "/api/public-config") {
        const data = await core.getPublicConfig(origin, portalPrefix);
        return sendJson(res, 200, data);
      }

      if (method === "POST" && relPath === "/api/email/send-code") {
        checkPortalCsrf(req, trustProxy);
        const body = await readJsonBody(req);
        const result = await core.sendEmailOtp({ email: body.email, clientIp });
        return sendJson(res, 200, result);
      }

      if (method === "POST" && relPath === "/api/email/verify") {
        checkPortalCsrf(req, trustProxy);
        const body = await readJsonBody(req);
        const { session } = core.verifyEmailOtp({
          email: body.email,
          code: body.code,
          clientIp,
        });
        const state = await core.getMemberPortalState(core.getSession(session.token));
        return sendJson(res, 200, state, {
          "Set-Cookie": formatCookie(SESSION_COOKIE, session.token, {
            maxAge: 12 * 3600,
            path: cookiePath,
            httpOnly: true,
            sameSite: "Lax",
            secure,
          }),
        });
      }

      if (method === "GET" && relPath === "/api/feishu/start") {
        const base = cfg.portalPublicUrl || (origin ? `${origin}${portalPrefix}` : "");
        const redirectUri = `${base.replace(/\/+$/, "")}/api/feishu/callback`;
        const { state, authorizeUrl } = core.startFeishuOAuth({ redirectUri, clientIp });
        res.writeHead(302, {
          Location: authorizeUrl,
          "Cache-Control": "no-store",
          "Set-Cookie": formatCookie(OAUTH_COOKIE, state, {
            maxAge: 600,
            path: cookiePath,
            httpOnly: true,
            sameSite: "Lax",
            secure,
          }),
        });
        res.end();
        return;
      }

      if (method === "GET" && relPath === "/api/feishu/callback") {
        const backHref = portalPrefix ? `${portalPrefix}/` : "/";
        const errParam = url.searchParams.get("error");
        if (errParam) {
          return sendText(
            res,
            400,
            renderOAuthErrorHtml(`飞书授权已取消或失败：${errParam}`, backHref),
            "text/html; charset=utf-8",
          );
        }
        const cookies = parseCookies(req);
        const base = cfg.portalPublicUrl || (origin ? `${origin}${portalPrefix}` : "");
        const redirectUri = `${base.replace(/\/+$/, "")}/api/feishu/callback`;
        try {
          const { session } = await core.handleFeishuCallback({
            code: url.searchParams.get("code") || "",
            state: url.searchParams.get("state") || "",
            cookieState: cookies[OAUTH_COOKIE] || "",
            redirectUri,
            clientIp,
          });
          res.writeHead(302, {
            Location: backHref,
            "Cache-Control": "no-store",
            "Set-Cookie": [
              formatCookie(OAUTH_COOKIE, "", { maxAge: 0, path: cookiePath, httpOnly: true, sameSite: "Lax", secure }),
              formatCookie(SESSION_COOKIE, session.token, {
                maxAge: 12 * 3600,
                path: cookiePath,
                httpOnly: true,
                sameSite: "Lax",
                secure,
              }),
            ],
          });
          res.end();
          return;
        } catch (err) {
          return sendText(
            res,
            err?.status || 400,
            renderOAuthErrorHtml(err?.message || "飞书登录失败", backHref),
            "text/html; charset=utf-8",
            {
              "Set-Cookie": formatCookie(OAUTH_COOKIE, "", { maxAge: 0, path: cookiePath, httpOnly: true, sameSite: "Lax", secure }),
            },
          );
        }
      }

      if (method === "GET" && relPath === "/api/session") {
        const cookies = parseCookies(req);
        const session = core.getSession(cookies[SESSION_COOKIE]);
        if (!session) {
          return sendJson(res, 200, { authenticated: false });
        }
        const state = await core.getMemberPortalState(session);
        return sendJson(res, 200, state);
      }

      if (method === "POST" && relPath === "/api/key/claim") {
        checkPortalCsrf(req, trustProxy);
        const cookies = parseCookies(req);
        const session = core.getSession(cookies[SESSION_COOKIE]);
        const body = await readJsonBody(req);
        const result = await core.claimKey(session, { label: body.label || "", clientIp });
        const state = await core.getMemberPortalState(session);
        return sendJson(res, 200, {
          pendingApproval: Boolean(result.pendingApproval),
          secret: result.secret || "",
          key: result.key || null,
          state,
        });
      }

      if (method === "POST" && relPath === "/api/key/rotate") {
        checkPortalCsrf(req, trustProxy);
        const cookies = parseCookies(req);
        const session = core.getSession(cookies[SESSION_COOKIE]);
        const body = await readJsonBody(req);
        const result = await core.rotateOwnKey(session, { keyId: body.keyId || "", clientIp });
        const state = await core.getMemberPortalState(session);
        return sendJson(res, 200, {
          secret: result.secret,
          key: result.key,
          state,
        });
      }

      if (method === "GET" && relPath === "/api/hub/overview") {
        const cookies = parseCookies(req);
        const session = core.getSession(cookies[SESSION_COOKIE]);
        const data = await core.getMemberHubOverview(session);
        return sendJson(res, 200, data);
      }

      if (method === "GET" && relPath === "/api/hub/pelican-artwork") {
        const cookies = parseCookies(req);
        const session = core.getSession(cookies[SESSION_COOKIE]);
        const modelId = url.searchParams.get("model") || "";
        const versionId = url.searchParams.get("version") || "";
        const r = await core.getMemberPelicanArtwork(session, modelId, versionId);
        return sendJson(res, r.status, r.data);
      }

      if (method === "GET" && relPath === "/api/subscriptions") {
        const cookies = parseCookies(req);
        const session = core.getSession(cookies[SESSION_COOKIE]);
        const sub = core.getMemberSubscription(session);
        return sendJson(res, 200, sub);
      }

      if (method === "POST" && relPath === "/api/subscriptions") {
        checkPortalCsrf(req, trustProxy);
        const cookies = parseCookies(req);
        const session = core.getSession(cookies[SESSION_COOKIE]);
        const body = await readJsonBody(req);
        const sub = await core.saveMemberSubscription(session, body, clientIp);
        return sendJson(res, 200, sub);
      }

      if (method === "POST" && relPath === "/api/logout") {
        checkPortalCsrf(req, trustProxy);
        const cookies = parseCookies(req);
        core.logout(cookies[SESSION_COOKIE]);
        return sendJson(
          res,
          200,
          { ok: true },
          {
            "Set-Cookie": formatCookie(SESSION_COOKIE, "", {
              maxAge: 0,
              path: cookiePath,
              httpOnly: true,
              sameSite: "Lax",
              secure,
            }),
          },
        );
      }

      return sendText(res, 404, "Not found");
    } catch (err) {
      return sendError(res, err);
    }
  });
}
