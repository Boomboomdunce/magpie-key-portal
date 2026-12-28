import { timingSafeEqual } from "node:crypto";
import http from "node:http";
import { join } from "node:path";
import { mergeConfig, sanitizeConfigForAdmin } from "./config.mjs";
import { fetchFeishuTenantToken } from "./feishu.mjs";
import { isLoopbackHostHeader, readJsonBody, sendError, sendFile, sendJson, sendText } from "./http-utils.mjs";
import { MagpieAdminClient } from "./magpie-api.mjs";
import { PortalError } from "./portal-core.mjs";

const ADMIN_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self'";

function safeTokenMatch(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function isAllowedAdminOrigin(req) {
  const origin = req.headers.origin;
  if (!origin || origin === "null") return true; // Magpie Web proxies page services in sandbox with Origin: null
  try {
    const u = new URL(origin);
    const h = u.hostname.toLowerCase();
    return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
  } catch {
    return false;
  }
}

export function createAdminServer({
  core,
  uiDir,
  adminPort,
  portalPort,
  portalPrefix,
  controlToken,
  onRetire,
}) {
  return http.createServer(async (req, res) => {
    try {
      if (!isLoopbackHostHeader(req.headers.host)) {
        return sendJson(res, 403, { error: "Admin service refuses non-loopback Host header" });
      }
      if (!isAllowedAdminOrigin(req)) {
        return sendJson(res, 403, { error: "Admin service refuses cross-origin request" });
      }

      const url = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = url.pathname;
      const method = (req.method || "GET").toUpperCase();

      // Internal graceful retirement hook for plugin hot-reload
      if (method === "POST" && pathname === "/_internal/retire") {
        const tok = String(req.headers["x-portal-control"] || "");
        if (!controlToken || !safeTokenMatch(tok, controlToken)) {
          return sendJson(res, 403, { error: "Forbidden" });
        }
        sendJson(res, 200, { ok: true });
        setTimeout(() => onRetire?.(), 20);
        return;
      }

      if (method === "GET" && pathname === "/healthz") {
        return sendJson(res, 200, { ok: true, role: "admin", adminPort, portalPort, portalPrefix });
      }

      // Static Admin UI assets
      if (method === "GET" && (pathname === "/" || pathname === "/index.html" || pathname === "/admin.html")) {
        return sendFile(res, join(uiDir, "admin.html"), { "Content-Security-Policy": ADMIN_CSP });
      }
      if (method === "GET" && pathname === "/admin.js") {
        return sendFile(res, join(uiDir, "admin.js"));
      }
      if (method === "GET" && pathname === "/styles.css") {
        return sendFile(res, join(uiDir, "styles.css"));
      }
      if (method === "GET" && pathname === "/icon.svg") {
        return sendFile(res, join(uiDir, "icon.svg"));
      }

      // --- Admin API ---
      if (method === "GET" && pathname === "/api/overview") {
        const cfg = core.cfg();
        const members = core.db.listMembers();
        const counts = { total: members.length, active: 0, pendingApproval: 0, disabled: 0, resigned: 0 };
        for (const m of members) {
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

        return sendJson(res, 200, {
          config: sanitizeConfigForAdmin(cfg),
          runtime: {
            adminPort,
            portalPort,
            portalPrefix,
            suggestedRedirectUri,
            caddySnippet: `redir ${portalPrefix} ${portalPrefix}/ 302\nhandle ${portalPrefix}/* {\n\treverse_proxy 127.0.0.1:${portalPort}\n}`,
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
          },
        });
      }

      if (method === "GET" && pathname === "/api/config") {
        return sendJson(res, 200, { config: sanitizeConfigForAdmin(core.cfg()) });
      }

      if (method === "POST" && pathname === "/api/config") {
        const patch = await readJsonBody(req);
        const updated = core.configStore.update(patch);
        core.db.addAudit({ actor: "admin", action: "config_updated", ok: true });
        return sendJson(res, 200, { config: sanitizeConfigForAdmin(updated) });
      }

      if (method === "POST" && pathname === "/api/test-magpie") {
        const body = await readJsonBody(req);
        const candidate = mergeConfig(core.cfg(), {
          magpieGatewayUrl: body.magpieGatewayUrl,
          adminKey: body.adminKey,
        });
        const probe = new MagpieAdminClient(candidate);
        const data = await probe.listGatewayKeys();
        const groups = probe.summarizeGroups(data.keys, data.accountGroups);
        return sendJson(res, 200, {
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
        const candidate = mergeConfig(core.cfg(), {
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
        return sendJson(res, 200, { ok: true, response: result.response });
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
        return sendJson(res, 200, { ok: true, expire: tok.expire });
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
        return sendJson(res, 200, {
          keys,
          groups,
          accountGroups: data.accountGroups,
          accountNames: data.accountNames,
          defaultGroup: core.cfg().defaultGroup || "",
        });
      }

      if (method === "GET" && pathname === "/api/magpie/models") {
        const catalog = await core.magpie.listModels();
        return sendJson(res, 200, catalog);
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
        return sendJson(res, 200, {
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
        return sendJson(res, 200, { ok: true, defaultGroup: name });
      }

      if (method === "GET" && pathname === "/api/members") {
        const result = await core.adminListMembers();
        return sendJson(res, 200, result);
      }

      if (method === "POST" && pathname === "/api/members/bind") {
        const body = await readJsonBody(req);
        const result = await core.adminBindExistingKey({
          email: body.email,
          displayName: body.displayName || "",
          keyId: body.keyId,
        });
        return sendJson(res, 200, result);
      }

      const memberMatch = /^\/api\/members\/(\d+)\/(approve|reject|toggle|group|rotate|remove)$/.exec(pathname);
      if (method === "POST" && memberMatch) {
        const memberId = Number(memberMatch[1]);
        const action = memberMatch[2];
        const body = await readJsonBody(req);
        if (action === "approve") {
          const r = await core.adminApproveMember(memberId, {
            group: body.group || "",
            mintNow: Boolean(body.mintNow),
          });
          return sendJson(res, 200, r);
        }
        if (action === "reject") {
          return sendJson(res, 200, await core.adminRejectMember(memberId));
        }
        if (action === "toggle") {
          return sendJson(res, 200, await core.adminToggleMember(memberId, Boolean(body.enabled)));
        }
        if (action === "group") {
          return sendJson(res, 200, await core.adminChangeMemberGroup(memberId, body.group || ""));
        }
        if (action === "rotate") {
          return sendJson(res, 200, await core.adminRotateMemberKey(memberId));
        }
        if (action === "remove") {
          return sendJson(
            res,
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
        return sendJson(res, 200, r);
      }

      if (method === "GET" && pathname === "/api/audits") {
        const limit = Number(url.searchParams.get("limit") || 200);
        return sendJson(res, 200, { audits: core.db.listAudits(limit) });
      }

      return sendText(res, 404, "Not found");
    } catch (err) {
      return sendError(res, err);
    }
  });
}
