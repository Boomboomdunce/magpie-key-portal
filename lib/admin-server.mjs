import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { mergeConfig, sanitizeConfigForAdmin } from "./config.mjs";
import { fetchFeishuTenantToken } from "./feishu.mjs";
import { isLoopbackHostHeader, readJsonBody, sendError, sendFile, sendJson, sendText } from "./http-utils.mjs";
import { MagpieAdminClient } from "./magpie-api.mjs";
import { PortalError } from "./portal-core.mjs";

function makeAdminCsp(port) {
  const own = port ? `http://127.0.0.1:${port} http://localhost:${port}` : "";
  return [
    "default-src 'none'",
    `script-src 'self' ${own}`.trim(),
    `style-src 'self' ${own} 'unsafe-inline'`.trim(),
    `img-src 'self' ${own} data: https:`.trim(),
    `connect-src 'self' ${own}`.trim(),
    "frame-src data:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'self' wails: http://wails.localhost https://wails.localhost http://127.0.0.1:* http://localhost:*",
  ].join("; ");
}

function safeTokenMatch(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

// Any page can send Origin: null from a sandboxed iframe of its own, so it opens no door by itself:
// the API behind it still wants the page token, which no cross-origin read can reach (see the HTML route).
function isAllowedAdminOrigin(req, port) {
  const origin = req.headers.origin;
  if (!origin || origin === "null") return true; // Magpie Web / Desktop sandboxed iframe uses Origin: null
  return [`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`].includes(origin.toLowerCase());
}

/**
 * The config with patch applied, refusing one that would send a saved secret to a server it wasn't entered for:
 * pointing the gateway or SMTP host elsewhere takes entering its secret again.
 */
function mergeKeepingSecretsHome(current, patch) {
  const next = mergeConfig(current, patch);
  // Entered as mergeConfig takes them: anything else leaves the saved secret in place
  const entered = (v) => typeof v === "string" && v.trim() !== "";
  if (next.adminKey && !entered(patch.adminKey) && new URL(next.magpieGatewayUrl).origin !== new URL(current.magpieGatewayUrl).origin) {
    throw new PortalError("更改 Magpie 网关地址时，请重新填写管理 Key", 400, "secret_reentry_required");
  }
  const smtp = next.email.smtp;
  if (smtp.pass && !entered(patch.email?.smtp?.pass) && smtp.host.toLowerCase() !== current.email.smtp.host.toLowerCase()) {
    throw new PortalError("更改 SMTP 服务器地址时，请重新填写 SMTP 密码", 400, "secret_reentry_required");
  }
  return next;
}

function corsHeadersFor(req) {
  const origin = req.headers.origin;
  if (!origin) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Accept, X-Portal-Admin-Token",
    Vary: "Origin",
  };
}

export function createAdminServer({
  core,
  hubService = null,
  monitorService = null,
  uiDir,
  ports,
  adminPort,
  portalPort,
  portalPrefix,
  controlToken,
  onRetire,
}) {
  const pageToken = randomBytes(24).toString("hex");
  const currentAdminPort = () => ports?.adminPort || adminPort || 0;
  const currentPortalPort = () => ports?.portalPort || portalPort || 0;

  return http.createServer(async (req, res) => {
    const originAllowed = isAllowedAdminOrigin(req, currentAdminPort());
    const cors = originAllowed ? corsHeadersFor(req) : {};
    const respondJson = (status, data, extra = {}, headOnly = false) =>
      sendJson(res, status, data, { ...cors, ...extra }, headOnly);

    try {
      if (!isLoopbackHostHeader(req.headers.host)) {
        return sendJson(res, 403, { error: "Admin service refuses non-loopback Host header" });
      }
      if (!originAllowed) {
        return sendJson(res, 403, { error: "Admin service refuses cross-origin request" });
      }

      const url = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = url.pathname;
      const method = (req.method || "GET").toUpperCase();
      const isRead = method === "GET" || method === "HEAD";
      const headOnly = method === "HEAD";

      // CORS preflight for sandboxed iframe (Origin: null)
      if (method === "OPTIONS") {
        res.writeHead(204, {
          ...cors,
          "Cache-Control": "no-store",
        });
        res.end();
        return;
      }

      // Internal graceful retirement hook for plugin hot-reload (never callable from browser origins)
      if (method === "POST" && pathname === "/_internal/retire") {
        const tok = String(req.headers["x-portal-control"] || "");
        if (req.headers.origin || !controlToken || !safeTokenMatch(tok, controlToken)) {
          return sendJson(res, 403, { error: "Forbidden" });
        }
        sendJson(res, 200, { ok: true });
        setTimeout(() => onRetire?.(), 20);
        return;
      }

      if (isRead && pathname === "/healthz") {
        return respondJson(
          200,
          { ok: true, role: "admin", adminPort: currentAdminPort(), portalPort: currentPortalPort(), portalPrefix },
          {},
          headOnly,
        );
      }

      // Static Admin UI assets
      if (isRead && (pathname === "/" || pathname === "/index.html" || pathname === "/admin.html")) {
        // This page carries the admin token. Opening it is a navigation, which sends no Origin; a script
        // reading it from another origin does, and gets neither the page nor CORS headers to read it with.
        if (req.headers.origin !== undefined) {
          return sendJson(res, 403, { error: "Admin page can only be opened, not fetched" });
        }
        const htmlRaw = readFileSync(join(uiDir, "admin.html"), "utf8");
        const meta = `<meta name="portal-admin-token" content="${pageToken}">`;
        const html = htmlRaw.includes("<!--ADMIN_META-->")
          ? htmlRaw.replace("<!--ADMIN_META-->", meta)
          : htmlRaw.replace("</head>", `  ${meta}\n</head>`);
        return sendText(
          res,
          200,
          html,
          "text/html; charset=utf-8",
          {
            "Content-Security-Policy": makeAdminCsp(currentAdminPort()),
            "Referrer-Policy": "no-referrer",
          },
          headOnly,
        );
      }
      if (isRead && pathname === "/admin.js") {
        return sendFile(res, join(uiDir, "admin.js"), cors, headOnly);
      }
      if (isRead && pathname === "/styles.css") {
        return sendFile(res, join(uiDir, "styles.css"), cors, headOnly);
      }
      if (isRead && pathname === "/icon.svg") {
        return sendFile(res, join(uiDir, "icon.svg"), cors, headOnly);
      }

      // All /api/* calls MUST carry the per-instance page token injected into admin.html.
      // This prevents any foreign page or sandboxed iframe (Origin: null) from calling loopback admin APIs.
      if (pathname.startsWith("/api/")) {
        const supplied = String(req.headers["x-portal-admin-token"] || "");
        if (!safeTokenMatch(supplied, pageToken)) {
          return respondJson(401, { error: "Missing or invalid admin page token" });
        }
      }

      // --- Admin API ---
      if (method === "GET" && pathname === "/api/overview") {
        const cfg = core.cfg();
        const members = core.db.listMembers();
        const boundKeys = core.db.listAllMemberKeys().length;
        const counts = {
          total: members.length,
          boundKeys,
          active: 0,
          pendingApproval: 0,
          external: 0,
          disabled: 0,
          resigned: 0,
        };
        for (const m of members) {
          if (m.is_external) counts.external++;
          if (m.status === "active") counts.active++;
          else if (m.status === "pending_approval") counts.pendingApproval++;
          else if (m.status === "resigned") counts.resigned++;
          else if (m.status === "disabled") counts.disabled++;
        }

        let magpieOk = false;
        let magpieError = "";
        let totalMagpieKeys = 0;
        let groups = [];
        let accountGroups = [];
        try {
          const data = await core.magpie.listGatewayKeys();
          magpieOk = true;
          totalMagpieKeys = data.keys.length;
          accountGroups = data.accountGroups;
          groups = core.magpie.summarizeGroups(data.keys, data.accountGroups);
        } catch (err) {
          magpieError = err?.message || "无法连接 Magpie";
        }

        const defaultGroupObj = cfg.defaultGroup ? groups.find((g) => g.name === cfg.defaultGroup) || null : null;
        const basePublic = cfg.portalPublicUrl || (cfg.gatewayPublicUrl ? `${cfg.gatewayPublicUrl}${portalPrefix}` : "");
        const suggestedRedirectUri = basePublic
          ? `${basePublic.replace(/\/+$/, "")}/api/feishu/callback`
          : `https://<your-domain>${portalPrefix}/api/feishu/callback`;
        const effAdminPort = currentAdminPort();
        const effPortalPort = currentPortalPort();

        let suspectCount = 0;
        let pelicanFailedCount = 0;
        if (hubService) {
          try {
            const snap = hubService.getAdminHealthSnapshot();
            suspectCount = (snap.fingerprints || []).filter((f) => f.verdict === "suspect").length;
            pelicanFailedCount = (snap.pelicans || []).filter((p) => p.status && p.status !== "completed" && p.status !== "idle").length;
          } catch { /* ignore */ }
        }
        const enabledSubscribers = core.db.listEnabledAlertSubscriptions().length;
        const caddyLines = [
          `redir ${portalPrefix} ${portalPrefix}/ 302`,
          `handle ${portalPrefix}/* {\n\treverse_proxy 127.0.0.1:${effPortalPort}\n}`,
        ];

        return respondJson(200, {
          config: sanitizeConfigForAdmin(cfg),
          runtime: {
            adminPort: effAdminPort,
            portalPort: effPortalPort,
            portalPrefix,
            suggestedRedirectUri,
            caddySnippet: caddyLines.join("\n"),
          },
          status: {
            magpieOk,
            magpieError,
            totalMagpieKeys,
            groupCount: groups.length,
            accountGroupCount: accountGroups.length,
            defaultGroupReady: Boolean(defaultGroupObj),
            defaultGroup: defaultGroupObj,
            emailReady: Boolean(cfg.email.enabled && cfg.email.smtp.host && (cfg.email.smtp.fromAddress || cfg.email.smtp.user)),
            feishuReady: Boolean(cfg.feishu.enabled && cfg.feishu.appId && cfg.feishu.appSecret),
            members: counts,
            monitor: {
              suspectCount,
              pelicanFailedCount,
              enabledSubscribers,
              scheduleEnabled: Boolean(cfg.monitor?.schedule?.enabled),
              pelicanScheduleEnabled: Boolean(cfg.monitor?.pelicanSchedule?.enabled),
            },
          },
        });
      }

      if (method === "GET" && pathname === "/api/config") {
        return respondJson(200, { config: sanitizeConfigForAdmin(core.cfg()) });
      }

      if (method === "POST" && pathname === "/api/config") {
        const patch = await readJsonBody(req);
        mergeKeepingSecretsHome(core.cfg(), patch);
        const updated = core.configStore.update(patch);
        core.db.addAudit({ actor: "admin", action: "config_updated", ok: true });
        return respondJson(200, { config: sanitizeConfigForAdmin(updated) });
      }

      if (method === "POST" && pathname === "/api/test-magpie") {
        const body = await readJsonBody(req);
        const candidate = mergeKeepingSecretsHome(core.cfg(), {
          magpieGatewayUrl: body.magpieGatewayUrl,
          adminKey: body.adminKey,
        });
        const probe = new MagpieAdminClient(candidate);
        const data = await probe.listGatewayKeys();
        const groups = probe.summarizeGroups(data.keys, data.accountGroups);
        return respondJson(200, {
          ok: true,
          keyCount: data.keys.length,
          groupCount: groups.length,
          accountGroupCount: data.accountGroups.length,
        });
      }

      if (method === "POST" && pathname === "/api/test-smtp") {
        const body = await readJsonBody(req);
        const to = String(body.to || "").trim();
        if (!to || !to.includes("@")) {
          throw new PortalError("请输入测试收件人邮箱", 400, "invalid_test_recipient");
        }
        const candidate = mergeKeepingSecretsHome(core.cfg(), {
          email: { smtp: body.smtp || {} },
        });
        const result = await core.sendMail({
          smtp: candidate.email.smtp,
          to,
          subject: `[${candidate.portalTitle}] SMTP 发信测试成功`,
          text: `这是一封来自 ${candidate.portalTitle} 的 SMTP 连通性测试邮件。\nSMTP 服务器：${candidate.email.smtp.host}:${candidate.email.smtp.port} (${candidate.email.smtp.security})`,
          html: `<p>这是一封来自 <strong>${candidate.portalTitle.replace(/[<>&"]/g, "")}</strong> 的 SMTP 连通性测试邮件。</p><p>服务器：<code>${candidate.email.smtp.host}:${candidate.email.smtp.port} (${candidate.email.smtp.security})</code></p>`,
        });
        core.db.addAudit({ actor: "admin", action: "smtp_test", target: to, ok: true });
        return respondJson(200, { ok: true, response: result.response });
      }

      if (method === "POST" && pathname === "/api/test-feishu") {
        const body = await readJsonBody(req);
        const candidate = mergeConfig(core.cfg(), {
          feishu: body.feishu || {},
        });
        const tok = await fetchFeishuTenantToken({
          feishu: candidate.feishu,
          endpoints: core.feishuEndpoints,
          fetchImpl: core.fetchImpl,
        });
        core.db.addAudit({ actor: "admin", action: "feishu_test", ok: true });
        return respondJson(200, { ok: true, expire: tok.expire });
      }

      if (method === "GET" && pathname === "/api/magpie/keys") {
        const data = await core.magpie.listGatewayKeys();
        const groups = core.magpie.summarizeGroups(data.keys, data.accountGroups);
        const keys = data.keys.map((k) => ({
          id: k.id,
          name: k.name,
          masked: k.masked || "",
          group: k.group || "",
          off: Boolean(k.off),
          lan: Boolean(k.lan),
          admin: k.admin || "",
          readOnly: Boolean(k.readOnly),
          browser: Boolean(k.browser),
          issuer: k.issuer || "",
          models: k.models || [],
          accounts: k.accounts || [],
          quotas: Boolean(k.quotas),
          kinds: Boolean(k.kinds),
          limit: k.limit || null,
          moreLimits: k.moreLimits || [],
          maxConcurrency: Number(k.maxConcurrency || 0),
          noQueue: Boolean(k.noQueue),
          maxSessions: Number(k.maxSessions || 0),
          spend: k.spend || null,
        }));
        return respondJson(200, {
          keys,
          groups,
          accountGroups: data.accountGroups,
          accountNames: data.accountNames,
          defaultGroup: core.cfg().defaultGroup || "",
        });
      }

      if (method === "GET" && pathname === "/api/magpie/models") {
        const catalog = await core.magpie.listModels();
        return respondJson(200, catalog);
      }

      if (method === "POST" && pathname === "/api/groups/upsert") {
        const body = await readJsonBody(req);
        const result = await core.magpie.upsertTemplateGroup({
          name: body.name,
          models: Array.isArray(body.models) ? body.models : [],
          accounts: Array.isArray(body.accounts) ? body.accounts : [],
          quotas: body.quotas !== false,
          kinds: Boolean(body.kinds),
          maxConcurrency: body.maxConcurrency ?? 0,
          noQueue: Boolean(body.noQueue),
          maxSessions: body.maxSessions ?? 0,
          limit: body.limit === undefined ? null : body.limit,
          ensureAnchor: body.ensureAnchor !== false,
        });
        if (body.setAsDefault && result.group?.name) {
          core.configStore.update({ defaultGroup: result.group.name });
        }
        core.db.addAudit({
          actor: "admin",
          action: "admin_group_saved",
          target: String(body.name || ""),
          ok: true,
          detail: `setAsDefault=${Boolean(body.setAsDefault)} models=${(body.models || []).length}`,
        });
        return respondJson(200, {
          ...result,
          defaultGroup: core.cfg().defaultGroup,
        });
      }

      if (method === "POST" && pathname === "/api/groups/select-default") {
        const body = await readJsonBody(req);
        const name = String(body.name || "").trim();
        if (name) {
          const { keys, accountGroups } = await core.magpie.listGatewayKeys();
          const groups = core.magpie.summarizeGroups(keys, accountGroups);
          if (!groups.find((g) => g.name === name)) {
            throw new PortalError(`分组「${name}」不存在于 Magpie 中`, 404, "group_not_found");
          }
        }
        core.configStore.update({ defaultGroup: name });
        core.db.addAudit({ actor: "admin", action: "default_group_changed", target: name || "(none)", ok: true });
        return respondJson(200, { ok: true, defaultGroup: name });
      }

      if (method === "GET" && pathname === "/api/members") {
        const result = await core.adminListMembers();
        return respondJson(200, result);
      }

      if (method === "POST" && pathname === "/api/members/bind") {
        const body = await readJsonBody(req);
        const result = await core.adminBindExistingKey({
          memberId: body.memberId || null,
          email: body.email || "",
          displayName: body.displayName || "",
          keyId: body.keyId,
          label: body.label || "",
          feishuOpenId: body.feishuOpenId || "",
          feishuTenantKey: body.feishuTenantKey || "",
        });
        return respondJson(200, result);
      }

      const removeKeyMatch = /^\/api\/members\/(\d+)\/keys\/remove$/.exec(pathname);
      if (method === "POST" && removeKeyMatch) {
        const memberId = Number(removeKeyMatch[1]);
        const body = await readJsonBody(req);
        const r = await core.adminRemoveMemberKey(memberId, String(body.keyId || ""), {
          deleteMagpieKey: Boolean(body.deleteMagpieKey),
        });
        return respondJson(200, r);
      }

      const memberMatch = /^\/api\/members\/(\d+)\/(approve|reject|quota|toggle|group|rotate|remove)$/.exec(pathname);
      if (method === "POST" && memberMatch) {
        const memberId = Number(memberMatch[1]);
        const action = memberMatch[2];
        const body = await readJsonBody(req);
        if (action === "approve") {
          const r = await core.adminApproveMember(memberId, {
            group: body.group || "",
            maxKeys: body.maxKeys,
            mintNow: Boolean(body.mintNow),
          });
          return respondJson(200, r);
        }
        if (action === "quota") {
          return respondJson(
            200,
            await core.adminUpdateMemberQuota(memberId, {
              maxKeys: body.maxKeys,
              approvedGroup: body.approvedGroup,
            }),
          );
        }
        if (action === "reject") {
          return respondJson(200, await core.adminRejectMember(memberId));
        }
        if (action === "toggle") {
          return respondJson(
            200,
            await core.adminToggleMember(memberId, Boolean(body.enabled), { keyId: body.keyId || "" }),
          );
        }
        if (action === "group") {
          return respondJson(
            200,
            await core.adminChangeMemberGroup(memberId, body.group || "", { keyId: body.keyId || "" }),
          );
        }
        if (action === "rotate") {
          return respondJson(200, await core.adminRotateMemberKey(memberId, { keyId: body.keyId || "" }));
        }
        if (action === "remove") {
          return respondJson(
            200,
            await core.adminRemoveMember(memberId, { deleteMagpieKey: Boolean(body.deleteMagpieKey) }),
          );
        }
      }

      if (method === "POST" && pathname === "/api/feishu/sync-offboarding") {
        const body = await readJsonBody(req);
        const r = await core.adminSyncFeishuOffboarding({
          disableResigned: body.disableResigned,
        });
        return respondJson(200, r);
      }

      if (method === "GET" && pathname === "/api/monitor/status") {
        if (!monitorService) return respondJson(503, { error: "监控服务未初始化" });
        const status = await monitorService.getAdminStatus();
        return respondJson(200, status);
      }

      if (method === "POST" && pathname === "/api/monitor/check-now") {
        if (!monitorService) return respondJson(503, { error: "监控服务未初始化" });
        const res = await monitorService.pollOnce({ allowSchedule: false });
        return respondJson(200, { ok: true, ...res });
      }

      if (method === "POST" && pathname === "/api/monitor/fingerprint/run") {
        if (!monitorService) return respondJson(503, { error: "监控服务未初始化" });
        const body = await readJsonBody(req);
        const res = await monitorService.triggerFingerprintRun({
          models: Array.isArray(body.models) ? body.models : null,
          perAccount: typeof body.perAccount === "boolean" ? body.perAccount : null,
          source: "manual",
        });
        return respondJson(200, res);
      }

      if (method === "POST" && pathname === "/api/monitor/pelican/run") {
        if (!monitorService) return respondJson(503, { error: "监控服务未初始化" });
        const body = await readJsonBody(req);
        const res = await monitorService.triggerPelicanRun({
          models: Array.isArray(body.models) ? body.models : null,
          perAccount: typeof body.perAccount === "boolean" ? body.perAccount : null,
          source: "manual",
        });
        return respondJson(200, res);
      }

      if (method === "GET" && pathname === "/api/monitor/pelican-artwork") {
        if (!hubService) return respondJson(503, { error: "远端总览服务未初始化" });
        const modelId = url.searchParams.get("model") || "";
        const versionId = url.searchParams.get("version") || "";
        const r = hubService.getPelicanArtworkForAdmin(modelId, versionId);
        return respondJson(r.status, r.data);
      }

      if (method === "POST" && pathname === "/api/monitor/test-alert") {
        if (!monitorService) return respondJson(503, { error: "监控服务未初始化" });
        const body = await readJsonBody(req);
        const res = await monitorService.sendTestAlertEmail({ to: body.to || "" });
        return respondJson(200, res);
      }

      if (method === "GET" && pathname === "/api/monitor/alerts") {
        const limit = Number(url.searchParams.get("limit") || 100);
        return respondJson(200, { alerts: core.db.listAlertLogs(limit) });
      }

      if (method === "GET" && pathname === "/api/audits") {
        const limit = Number(url.searchParams.get("limit") || 200);
        return respondJson(200, { audits: core.db.listAudits(limit) });
      }

      return sendText(res, 404, "Not found", "text/plain; charset=utf-8", cors, headOnly);
    } catch (err) {
      return sendError(res, err, cors);
    }
  });
}
