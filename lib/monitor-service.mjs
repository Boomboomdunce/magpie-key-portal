import { FingerprintClient } from "./fingerprint-client.mjs";
import { isoToMs, keyAllowsAccountCard, keyAllowsModel } from "./hub-service.mjs";
import { sendSmtpMail } from "./smtp.mjs";

function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[c]);
}

function fmtIso(ms) {
  if (!ms) return "—";
  try {
    return new Date(Number(ms)).toISOString().replace("T", " ").slice(0, 19) + " UTC";
  } catch {
    return "—";
  }
}

export function buildDegradationAlertEmail({
  portalTitle,
  portalUrl,
  source,
  eventType,
  modelId,
  expected,
  prediction,
  probability,
  accountLabel,
  checkedAtMs,
  errorText,
  includeAccountDetails = false,
}) {
  const isRecovered = eventType === "recovered";
  const isPelican = source === "pelican";
  const tag = isRecovered
    ? "已恢复正常"
    : isPelican
      ? "鹈鹕巡检失败"
      : eventType === "error"
        ? "指纹检测异常"
        : "疑似模型降级";

  const subject = `[${portalTitle}] ${tag}：${modelId}`;
  const accent = isRecovered ? "#16a34a" : "#dc2626";
  const probStr = typeof probability === "number" ? `${(probability * 100).toFixed(1)}%` : "";

  const lines = [
    `${portalTitle} — 模型健康监控通知`,
    `状态：${tag}`,
    `来源：${isPelican ? "鹈鹕动画巡检 (Pelican Lab)" : "模型指纹检测 (Fingerprint)"}`,
    `模型：${modelId}`,
  ];
  if (!isPelican && expected) lines.push(`预期模型：${expected}`);
  if (!isPelican && prediction) lines.push(`指纹预测：${prediction}${probStr ? ` (${probStr})` : ""}`);
  if (includeAccountDetails && accountLabel) lines.push(`涉及活跃账号：${accountLabel}`);
  if (errorText) lines.push(`异常信息：${errorText}`);
  lines.push(`检测时间：${fmtIso(checkedAtMs)}`);
  if (portalUrl) lines.push(`查看详情：${portalUrl}`);

  const rows = [
    ["监控状态", `<strong style="color:${accent}">${escapeHtml(tag)}</strong>`],
    ["检测来源", escapeHtml(isPelican ? "鹈鹕动画巡检 (Pelican Lab)" : "模型指纹检测 (Fingerprint)")],
    ["目标模型", `<code>${escapeHtml(modelId)}</code>`],
  ];
  if (!isPelican && expected) rows.push(["预期模型", `<code>${escapeHtml(expected)}</code>`]);
  if (!isPelican && prediction) {
    rows.push(["指纹预测", `<code>${escapeHtml(prediction)}</code>${probStr ? ` (${escapeHtml(probStr)})` : ""}`]);
  }
  if (includeAccountDetails && accountLabel) {
    rows.push(["涉及活跃账号", `<code>${escapeHtml(accountLabel)}</code>`]);
  }
  if (errorText) rows.push(["异常信息", escapeHtml(errorText)]);
  rows.push(["检测时间", escapeHtml(fmtIso(checkedAtMs))]);

  const tableRows = rows
    .map(
      ([k, v]) =>
        `<tr><td style="padding:8px 12px;color:#64748b;border-bottom:1px solid #e2e8f0;white-space:nowrap;">${k}</td><td style="padding:8px 12px;color:#0f172a;border-bottom:1px solid #e2e8f0;">${v}</td></tr>`,
    )
    .join("");

  const html = `<!doctype html>
<html>
<body style="margin:0;padding:24px;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'PingFang SC',sans-serif;color:#0f172a;">
  <div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:24px;">
    <div style="font-size:12px;color:#64748b;margin-bottom:6px;">${escapeHtml(portalTitle)}</div>
    <h2 style="margin:0 0 14px;font-size:18px;color:${accent};">${escapeHtml(tag)}：${escapeHtml(modelId)}</h2>
    <table style="width:100%;border-collapse:collapse;font-size:13.5px;margin-bottom:16px;">
      ${tableRows}
    </table>
    ${
      portalUrl
        ? `<p style="margin:0 0 12px;"><a href="${escapeHtml(portalUrl)}" style="display:inline-block;padding:8px 16px;border-radius:8px;background:#2563eb;color:#ffffff;text-decoration:none;font-size:13px;font-weight:500;">打开团队门户查看详情</a></p>`
        : ""
    }
    <p style="margin:0;font-size:12px;color:#94a3b8;">如需退订或调整关注模型，可随时登录团队门户在「降级邮件订阅」中修改。</p>
  </div>
</body>
</html>`;

  return { subject, text: lines.join("\n"), html };
}

export class MonitorService {
  constructor({ core, hubService, sendMail = sendSmtpMail, fetchImpl = fetch, fingerprintClient = null }) {
    this.core = core;
    this.hub = hubService;
    this.sendMail = sendMail;
    this.startedAt = Date.now();
    this._polling = false;
    this._scheduling = false;
    this._timer = null;
    this.fpClient =
      fingerprintClient ||
      new FingerprintClient({
        getUrl: () => this.core.cfg().monitor?.fingerprintUrl || "http://127.0.0.1:3488",
        fetchImpl,
      });
  }

  start() {
    if (this._timer) return;
    // Seed initial baseline quickly on startup without spamming old alerts
    const initTimer = setTimeout(() => {
      this.pollOnce({ allowSchedule: false }).catch(() => {});
    }, 1500);
    initTimer.unref?.();

    const tick = async () => {
      try {
        const cfg = this.core.cfg();
        if (cfg.monitor?.enabled !== false) {
          await this.pollOnce({ allowSchedule: true });
        }
      } catch { /* keep timer alive */ }
      const nextMs = Math.max(15, Number(this.core.cfg().monitor?.pollIntervalSec || 60)) * 1000;
      this._timer = setTimeout(tick, nextMs);
      this._timer.unref?.();
    };
    const firstMs = Math.max(15, Number(this.core.cfg().monitor?.pollIntervalSec || 60)) * 1000;
    this._timer = setTimeout(tick, firstMs);
    this._timer.unref?.();
  }

  stop() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  }

  _smtpReady(cfg) {
    return Boolean(cfg.email?.enabled && cfg.email?.smtp?.host && (cfg.email?.smtp?.fromAddress || cfg.email?.smtp?.user));
  }

  _portalLink(cfg) {
    if (cfg.portalPublicUrl) return cfg.portalPublicUrl;
    if (cfg.gatewayPublicUrl) return `${cfg.gatewayPublicUrl.replace(/\/+$/, "")}/_register/`;
    return "";
  }

  async _sendAndLog({ cfg, to, role, source, eventType, modelId, accountLabel, message }) {
    const now = Date.now();
    try {
      await this.sendMail({
        smtp: cfg.email.smtp,
        to,
        subject: message.subject,
        text: message.text,
        html: message.html,
      });
      this.core.db.addAlertLog({
        createdAt: now,
        source,
        eventType,
        modelId,
        accountLabel: role === "admin" ? accountLabel : "",
        recipient: to,
        recipientRole: role,
        ok: true,
        detail: message.subject,
      });
      return true;
    } catch (err) {
      this.core.db.addAlertLog({
        createdAt: now,
        source,
        eventType,
        modelId,
        accountLabel: role === "admin" ? accountLabel : "",
        recipient: to,
        recipientRole: role,
        ok: false,
        detail: String(err?.message || err).slice(0, 300),
      });
      return false;
    }
  }

  async _dispatchEvent(event) {
    const cfg = this.core.cfg();
    if (!this._smtpReady(cfg)) {
      return { sent: 0, skippedReason: "smtp_unconfigured" };
    }
    const mon = cfg.monitor || {};
    const adminEmails = [...new Set((mon.adminEmails || []).map((e) => String(e || "").trim().toLowerCase()).filter(Boolean))];
    const adminSet = new Set(adminEmails);
    const portalUrl = this._portalLink(cfg);
    let sent = 0;

    // 1. Admin full-scope alerts (includes raw active account label)
    if (adminEmails.length) {
      const adminMsg = buildDegradationAlertEmail({
        portalTitle: cfg.portalTitle || "Magpie 团队管理",
        portalUrl,
        source: event.source,
        eventType: event.eventType,
        modelId: event.modelId,
        expected: event.expected,
        prediction: event.prediction,
        probability: event.probability,
        accountLabel: event.accountLabel,
        checkedAtMs: event.checkedAtMs,
        errorText: event.errorText,
        includeAccountDetails: true,
      });
      for (const email of adminEmails) {
        if (await this._sendAndLog({
          cfg,
          to: email,
          role: "admin",
          source: event.source,
          eventType: event.eventType,
          modelId: event.modelId,
          accountLabel: event.accountLabel,
          message: adminMsg,
        })) {
          sent++;
        }
      }
    }

    // 2. Member self-service subscriptions (strictly scoped to member's permitted models, zero vendor account leakage)
    if (mon.allowMemberSubscribe !== false) {
      const subs = this.core.db.listEnabledAlertSubscriptions();
      if (subs.length) {
        let liveKeyMap = new Map();
        let accountGroups = [];
        const { active: activeAccounts, aliases: loginAliases } = this.hub.loadLoginsState();
        const { providers } = this.hub.loadProvidersState();
        const modelCtx = { activeAccounts, loginAliases, providers };
        try {
          const data = await this.core.magpie.listGatewayKeys();
          liveKeyMap = new Map(data.keys.map((k) => [k.id, k]));
          accountGroups = data.accountGroups || [];
        } catch {
          return { sent };
        }

        const memberMsg = buildDegradationAlertEmail({
          portalTitle: cfg.portalTitle || "Magpie 团队管理",
          portalUrl,
          source: event.source,
          eventType: event.eventType,
          modelId: event.modelId,
          expected: event.expected,
          prediction: event.prediction,
          probability: event.probability,
          accountLabel: "",
          checkedAtMs: event.checkedAtMs,
          errorText: event.errorText,
          includeAccountDetails: false,
        });

        for (const sub of subs) {
          const email = String(sub.email || "").trim().toLowerCase();
          if (!email || adminSet.has(email)) continue;
          if (["disabled", "resigned", "rejected", "pending_approval"].includes(sub.member_status)) continue;

          if (event.source === "fingerprint" && !sub.notify_fingerprint) continue;
          if (event.source === "pelican" && !sub.notify_pelican) continue;
          if (event.eventType === "recovered" && !sub.notify_recovery) continue;

          let watchedModels = [];
          try { watchedModels = JSON.parse(sub.models_json || "[]"); } catch { watchedModels = []; }
          if (Array.isArray(watchedModels) && watchedModels.length > 0 && !watchedModels.includes(event.modelId)) {
            continue;
          }

          const dbKeys = this.core.db.listMemberKeys(sub.member_id);
          const liveKeys = dbKeys.map((mk) => liveKeyMap.get(mk.key_id)).filter((k) => k && !k.off);
          const permitted = liveKeys.some((k) => {
            if (!keyAllowsModel(k, event.modelId, accountGroups, modelCtx)) return false;
            if (event.accountLabel && event.source === "fingerprint") {
              const pid = event.modelId.includes("/") ? event.modelId.split("/", 1)[0] : "";
              if (!keyAllowsAccountCard({ ...k, quotas: true }, { provider: pid, user: event.accountLabel }, accountGroups, loginAliases)) {
                return false;
              }
            }
            return true;
          });
          if (!permitted) continue;

          if (await this._sendAndLog({
            cfg,
            to: email,
            role: "member",
            source: event.source,
            eventType: event.eventType,
            modelId: event.modelId,
            accountLabel: "",
            message: memberMsg,
          })) {
            sent++;
          }
        }
      }
    }

    return { sent };
  }

  /**
   * Scans current fingerprint & pelican states, persists edge transitions, and dispatches alerts.
   * Baseline runs (never seen before and older than monitor startup) are seeded silently without spamming.
   */
  async pollOnce({ allowSchedule = false, now = Date.now() } = {}) {
    if (this._polling) return { busy: true, events: [], sent: 0 };
    this._polling = true;
    try {
      const cfg = this.core.cfg();
      const mon = cfg.monitor || {};
      const cooldownMs = Math.max(5, Number(mon.alertCooldownMin || 120)) * 60_000;
      const baselineSeededAt = Number(this.core.db.getMonitorMeta("baseline_seeded_at") || 0);
      const baselineSeeded = baselineSeededAt > 0;

      const snapshot = this.hub.getAdminHealthSnapshot();
      const pendingEvents = [];

      // A. Evaluate active fingerprint runs per active account AND newer default-routed (__default__) runs
      for (const fp of snapshot.fingerprints || []) {
        const activeTrackMap = new Map();
        for (const r of fp.activeAccounts || []) {
          if (r && r.accountActive !== false && r._rawAccount) {
            activeTrackMap.set(r._rawAccount, r);
          }
        }
        if (mon.notifyOnError) {
          for (const r of fp.history || []) {
            if (!r || !r._rawAccount || r.accountActive !== true) continue;
            const cur = activeTrackMap.get(r._rawAccount);
            const rTs = Number(r.checkedAtMs || isoToMs(r.checkedAt) || 0);
            const curTs = cur ? Number(cur.checkedAtMs || isoToMs(cur.checkedAt) || 0) : 0;
            if (!cur || rTs > curTs) {
              activeTrackMap.set(r._rawAccount, r);
            }
          }
        }
        const activeTracks = [...activeTrackMap.values()];
        const defaultRun =
          fp.latestDefault ||
          (fp.latest && !fp.latest._rawAccount && !fp.latest.account ? fp.latest : null);
        const defaultTs = defaultRun ? Number(defaultRun.checkedAtMs || isoToMs(defaultRun.checkedAt) || 0) : 0;
        const activeExpected = Math.max(activeTracks.length, Number(fp.activeAccountCount || 0));
        const allActiveNewerThanDefault = Boolean(
          defaultRun &&
            activeTracks.length > 0 &&
            activeTracks.length >= activeExpected &&
            activeTracks.every((r) => {
              const rTs = Number(r.checkedAtMs || isoToMs(r.checkedAt) || 0);
              return r.verdict === "match" && rTs > defaultTs;
            }),
        );

        const tracks = [...activeTracks];
        if (defaultRun && !allActiveNewerThanDefault) {
          tracks.push(defaultRun);
        } else if (tracks.length === 0 && fp.latest && fp.latest.accountActive !== false) {
          tracks.push(fp.latest);
        }

        let modelRecoveredThisPoll = false;
        let defaultMatchedRun = null;

        for (const run of tracks) {
          // Ignore inactive/paused account runs
          if (run.accountActive === false) continue;
          const accKey = run._rawAccount || run.account || "__default__";
          const accLabel = run._rawAccount || run.account || "";
          const stateKey = `fp:${fp.model}:${accKey}`;
          const prev = this.core.db.getAlertState(stateKey);
          const checkedAtMs = Number(run.checkedAtMs || isoToMs(run.checkedAt) || 0);
          const runId = String(run.runId || "");
          const verdict = String(run.verdict || "uncertain");

          const isBad = verdict === "suspect" || (Boolean(mon.notifyOnError) && verdict === "error");
          const isGood = verdict === "match";

          // Suppress duplicate alerts within cooldown between __default__ and named active accounts of the same model
          const findRecentSiblingAlert = () => {
            const siblings = this.core.db.listAlertStatesByModel("fingerprint", fp.model);
            return (
              siblings.find((st) => {
                if (st.state_key === stateKey) return false;
                if (!st.alert_active || !st.last_alert_at) return false;
                if (now - Number(st.last_alert_at) >= cooldownMs) return false;
                return accKey === "__default__" || st.state_key === `fp:${fp.model}:__default__`;
              }) || null
            );
          };

          if (!prev) {
            // Seed silently on first baseline scan OR if the run predates persisted baseline_seeded_at
            const shouldSeedSilently = !baselineSeeded || (checkedAtMs > 0 && checkedAtMs < baselineSeededAt);
            if (shouldSeedSilently) {
              this.core.db.upsertAlertState({
                stateKey,
                source: "fingerprint",
                modelId: fp.model,
                accountLabel: accLabel,
                lastStatus: verdict,
                lastRunId: runId,
                lastPrediction: run.prediction || "",
                lastCheckedAt: checkedAtMs,
                alertActive: isBad ? 1 : 0,
                lastAlertAt: isBad ? now : 0,
                updatedAt: now,
              });
              continue;
            }
            if (isBad) {
              const recentSibling = findRecentSiblingAlert();
              const shouldAlert = !recentSibling;
              this.core.db.upsertAlertState({
                stateKey,
                source: "fingerprint",
                modelId: fp.model,
                accountLabel: accLabel,
                lastStatus: verdict,
                lastRunId: runId,
                lastPrediction: run.prediction || "",
                lastCheckedAt: checkedAtMs,
                alertActive: 1,
                lastAlertAt: shouldAlert ? now : Number(recentSibling.last_alert_at),
                updatedAt: now,
              });
              if (shouldAlert) {
                pendingEvents.push({
                  source: "fingerprint",
                  eventType: verdict === "error" ? "error" : "degraded",
                  modelId: fp.model,
                  expected: run.expected || "",
                  prediction: run.prediction || "",
                  probability: run.probability,
                  accountLabel: accLabel,
                  checkedAtMs,
                  errorText: run.error || "",
                });
              }
            } else {
              this.core.db.upsertAlertState({
                stateKey,
                source: "fingerprint",
                modelId: fp.model,
                accountLabel: accLabel,
                lastStatus: verdict,
                lastRunId: runId,
                lastPrediction: run.prediction || "",
                lastCheckedAt: checkedAtMs,
                alertActive: 0,
                lastAlertAt: 0,
                updatedAt: now,
              });
              if (isGood && accKey === "__default__") {
                defaultMatchedRun = { run, checkedAtMs };
              }
            }
            continue;
          }

          // Ignore already-processed run
          if (runId && runId === prev.last_run_id) continue;
          if (checkedAtMs && prev.last_checked_at && checkedAtMs < prev.last_checked_at) continue;

          if (isBad) {
            const recentSibling = findRecentSiblingAlert();
            const shouldAlert = !recentSibling && (!prev.alert_active || now - Number(prev.last_alert_at || 0) >= cooldownMs);
            const effectiveLastAlertAt = shouldAlert
              ? now
              : (recentSibling ? Number(recentSibling.last_alert_at) : Number(prev.last_alert_at || 0));
            this.core.db.upsertAlertState({
              stateKey,
              source: "fingerprint",
              modelId: fp.model,
              accountLabel: accLabel,
              lastStatus: verdict,
              lastRunId: runId,
              lastPrediction: run.prediction || "",
              lastCheckedAt: checkedAtMs,
              alertActive: 1,
              lastAlertAt: effectiveLastAlertAt,
              updatedAt: now,
            });
            if (shouldAlert) {
              pendingEvents.push({
                source: "fingerprint",
                eventType: verdict === "error" ? "error" : "degraded",
                modelId: fp.model,
                expected: run.expected || "",
                prediction: run.prediction || "",
                probability: run.probability,
                accountLabel: accLabel,
                checkedAtMs,
                errorText: run.error || "",
              });
            }
          } else if (isGood) {
            const wasActive = Boolean(prev.alert_active);
            this.core.db.upsertAlertState({
              stateKey,
              source: "fingerprint",
              modelId: fp.model,
              accountLabel: accLabel,
              lastStatus: verdict,
              lastRunId: runId,
              lastPrediction: run.prediction || "",
              lastCheckedAt: checkedAtMs,
              alertActive: 0,
              lastAlertAt: Number(prev.last_alert_at || 0),
              updatedAt: now,
            });
            if (accKey === "__default__") {
              defaultMatchedRun = { run, checkedAtMs };
            }
            if (wasActive && mon.notifyOnRecovery !== false && !modelRecoveredThisPoll) {
              modelRecoveredThisPoll = true;
              pendingEvents.push({
                source: "fingerprint",
                eventType: "recovered",
                modelId: fp.model,
                expected: run.expected || "",
                prediction: run.prediction || "",
                probability: run.probability,
                accountLabel: accLabel,
                checkedAtMs,
                errorText: "",
              });
            }
          } else {
            this.core.db.upsertAlertState({
              stateKey,
              source: "fingerprint",
              modelId: fp.model,
              accountLabel: accLabel,
              lastStatus: verdict,
              lastRunId: runId,
              lastPrediction: run.prediction || "",
              lastCheckedAt: checkedAtMs,
              alertActive: Number(prev.alert_active || 0),
              lastAlertAt: Number(prev.last_alert_at || 0),
              updatedAt: now,
            });
          }
        }

        // Cross-track recovery A: all active accounts passed match newer than an active __default__ alert
        const defKey = `fp:${fp.model}:__default__`;
        const defState = this.core.db.getAlertState(defKey);
        if (
          defState &&
          defState.alert_active &&
          activeTracks.length > 0 &&
          activeTracks.length >= activeExpected &&
          activeTracks.every((r) => {
            const rTs = Number(r.checkedAtMs || isoToMs(r.checkedAt) || 0);
            return r.verdict === "match" && rTs > Math.max(defaultTs, Number(defState.last_checked_at || 0));
          })
        ) {
          const newestMatch = activeTracks.reduce((best, r) => {
            const bTs = Number(best.checkedAtMs || isoToMs(best.checkedAt) || 0);
            const rTs = Number(r.checkedAtMs || isoToMs(r.checkedAt) || 0);
            return rTs > bTs ? r : best;
          }, activeTracks[0]);
          const recTs = Number(newestMatch.checkedAtMs || isoToMs(newestMatch.checkedAt) || now);
          this.core.db.upsertAlertState({
            stateKey: defKey,
            source: "fingerprint",
            modelId: fp.model,
            accountLabel: "",
            lastStatus: "match",
            lastRunId: String(newestMatch.runId || defState.last_run_id || ""),
            lastPrediction: newestMatch.prediction || "",
            lastCheckedAt: recTs,
            alertActive: 0,
            lastAlertAt: Number(defState.last_alert_at || 0),
            updatedAt: now,
          });
          if (mon.notifyOnRecovery !== false && !modelRecoveredThisPoll) {
            modelRecoveredThisPoll = true;
            pendingEvents.push({
              source: "fingerprint",
              eventType: "recovered",
              modelId: fp.model,
              expected: newestMatch.expected || "",
              prediction: newestMatch.prediction || "",
              probability: newestMatch.probability,
              accountLabel: activeTracks.length === 1 ? (newestMatch._rawAccount || newestMatch.account || "") : "",
              checkedAtMs: recTs,
              errorText: "",
            });
          }
        }

        // Cross-track recovery B: single active account had an active alert, then a newer __default__ run matched
        if (defaultMatchedRun && activeExpected === 1) {
          const siblings = this.core.db.listAlertStatesByModel("fingerprint", fp.model);
          for (const st of siblings) {
            if (st.state_key === defKey || !st.alert_active) continue;
            if (defaultMatchedRun.checkedAtMs > Number(st.last_checked_at || 0)) {
              this.core.db.upsertAlertState({
                stateKey: st.state_key,
                source: "fingerprint",
                modelId: fp.model,
                accountLabel: st.account_label || "",
                lastStatus: "match",
                lastRunId: String(defaultMatchedRun.run.runId || st.last_run_id || ""),
                lastPrediction: defaultMatchedRun.run.prediction || "",
                lastCheckedAt: defaultMatchedRun.checkedAtMs,
                alertActive: 0,
                lastAlertAt: Number(st.last_alert_at || 0),
                updatedAt: now,
              });
              if (mon.notifyOnRecovery !== false && !modelRecoveredThisPoll) {
                modelRecoveredThisPoll = true;
                pendingEvents.push({
                  source: "fingerprint",
                  eventType: "recovered",
                  modelId: fp.model,
                  expected: defaultMatchedRun.run.expected || "",
                  prediction: defaultMatchedRun.run.prediction || "",
                  probability: defaultMatchedRun.run.probability,
                  accountLabel: st.account_label || "",
                  checkedAtMs: defaultMatchedRun.checkedAtMs,
                  errorText: "",
                });
              }
            }
          }
        }
      }

      // B. Evaluate Pelican monitor failures
      if (mon.pelicanAlertsEnabled !== false) {
        for (const pel of snapshot.pelicans || []) {
          const mid = pel.model?.id;
          if (!mid) continue;
          const stateKey = `pelican:${mid}`;
          const prev = this.core.db.getAlertState(stateKey);
          const status = String(pel.status || "");
          const checkedAtMs = isoToMs(pel.checkedAt);
          const runId = String(pel.history?.[0]?.runId || checkedAtMs || "");
          const isBad = Boolean(status && status !== "completed" && status !== "idle" && status !== "running");
          const isGood = status === "completed";

          if (!prev) {
            const shouldSeedSilently = !baselineSeeded || (checkedAtMs > 0 && checkedAtMs < baselineSeededAt);
            this.core.db.upsertAlertState({
              stateKey,
              source: "pelican",
              modelId: mid,
              accountLabel: "",
              lastStatus: status,
              lastRunId: runId,
              lastPrediction: "",
              lastCheckedAt: checkedAtMs,
              alertActive: isBad ? 1 : 0,
              lastAlertAt: isBad ? now : 0,
              updatedAt: now,
            });
            if (!shouldSeedSilently && isBad) {
              pendingEvents.push({
                source: "pelican",
                eventType: "degraded",
                modelId: mid,
                expected: "",
                prediction: "",
                probability: null,
                accountLabel: "",
                checkedAtMs,
                errorText: pel.error || `状态异常: ${status}`,
              });
            }
            continue;
          }

          if (runId && runId === prev.last_run_id) continue;
          if (checkedAtMs && prev.last_checked_at && checkedAtMs < prev.last_checked_at) continue;

          if (isBad) {
            const shouldAlert = !prev.alert_active || now - Number(prev.last_alert_at || 0) >= cooldownMs;
            this.core.db.upsertAlertState({
              stateKey,
              source: "pelican",
              modelId: mid,
              accountLabel: "",
              lastStatus: status,
              lastRunId: runId,
              lastPrediction: "",
              lastCheckedAt: checkedAtMs,
              alertActive: 1,
              lastAlertAt: shouldAlert ? now : Number(prev.last_alert_at || 0),
              updatedAt: now,
            });
            if (shouldAlert) {
              pendingEvents.push({
                source: "pelican",
                eventType: "degraded",
                modelId: mid,
                expected: "",
                prediction: "",
                probability: null,
                accountLabel: "",
                checkedAtMs,
                errorText: pel.error || `状态异常: ${status}`,
              });
            }
          } else if (isGood) {
            const wasActive = Boolean(prev.alert_active);
            this.core.db.upsertAlertState({
              stateKey,
              source: "pelican",
              modelId: mid,
              accountLabel: "",
              lastStatus: status,
              lastRunId: runId,
              lastPrediction: "",
              lastCheckedAt: checkedAtMs,
              alertActive: 0,
              lastAlertAt: Number(prev.last_alert_at || 0),
              updatedAt: now,
            });
            if (wasActive && mon.notifyOnRecovery !== false) {
              pendingEvents.push({
                source: "pelican",
                eventType: "recovered",
                modelId: mid,
                expected: "",
                prediction: "",
                probability: null,
                accountLabel: "",
                checkedAtMs,
                errorText: "",
              });
            }
          }
        }
      }

      if (!baselineSeeded) {
        this.core.db.setMonitorMeta("baseline_seeded_at", String(now), now);
      }

      let totalSent = 0;
      for (const ev of pendingEvents) {
        const res = await this._dispatchEvent(ev);
        totalSent += res.sent || 0;
      }

      let scheduled = null;
      if (allowSchedule) {
        scheduled = await this.maybeRunScheduledFingerprint(now);
      }

      return { events: pendingEvents, sent: totalSent, scheduled };
    } finally {
      this._polling = false;
    }
  }

  async maybeRunScheduledFingerprint(now = Date.now()) {
    const cfg = this.core.cfg();
    const sched = cfg.monitor?.schedule;
    if (!cfg.monitor?.enabled || !sched?.enabled || !Array.isArray(sched.models) || sched.models.length === 0) {
      return null;
    }
    const intervalMs = Math.max(1, Number(sched.intervalHours || 6)) * 3600_000;
    const lastRun = Number(this.core.db.getMonitorMeta("last_scheduled_fp_at") || 0);
    if (lastRun > 0 && now - lastRun < intervalMs) {
      return null;
    }
    try {
      return await this.triggerFingerprintRun({ source: "schedule", now });
    } catch (err) {
      this.core.db.setMonitorMeta("last_scheduled_fp_error", String(err?.message || err).slice(0, 300), now);
      this.core.db.addAlertLog({
        createdAt: now,
        source: "schedule",
        eventType: "schedule_run",
        modelId: (sched.models || []).join(", ").slice(0, 120),
        accountLabel: "",
        recipient: "",
        recipientRole: "system",
        ok: false,
        detail: String(err?.message || err).slice(0, 300),
      });
      return { ok: false, error: err?.message || String(err) };
    }
  }

  async triggerFingerprintRun({ models = null, perAccount = null, source = "manual", now = Date.now() } = {}) {
    if (this._scheduling) {
      throw new Error("已有指纹检测触发正在进行中，请稍候");
    }
    this._scheduling = true;
    try {
      const cfg = this.core.cfg();
      const sched = cfg.monitor?.schedule || {};
      const targetModels = Array.isArray(models) && models.length ? models : (sched.models || []);
      const usePerAccount = typeof perAccount === "boolean" ? perAccount : Boolean(sched.perAccount);

      // Avoid 409 conflict if page-fingerprint already has an active batch
      const jobs = await this.fpClient.listJobs();
      const running = jobs.find((j) => j.state === "running" || j.state === "queued");
      if (running) {
        throw new Error(`模型指纹插件当前已有正在执行的批次 (${String(running.id || "").slice(0, 8)})`);
      }

      const { active: activeAccounts } = this.hub.loadLoginsState();
      const result = await this.fpClient.startJob({
        models: targetModels,
        perAccount: usePerAccount,
        activeAccountsByProvider: activeAccounts,
        targetParallel: sched.targetParallel || 1,
        sampleParallel: sched.sampleParallel || 3,
        deadlineSeconds: sched.deadlineSeconds || 180,
        effort: sched.effort || "default",
        api: sched.api || "auto",
      });

      const jobId = String(result.job?.id || "");
      this.core.db.setMonitorMeta("last_scheduled_fp_at", String(now), now);
      this.core.db.setMonitorMeta("last_scheduled_fp_job_id", jobId, now);
      this.core.db.setMonitorMeta("last_scheduled_fp_error", "", now);
      this.core.db.addAlertLog({
        createdAt: now,
        source,
        eventType: "schedule_run",
        modelId: result.targets.map((t) => (t.account ? `${t.model}[${t.account}]` : t.model)).join(", ").slice(0, 180),
        accountLabel: "",
        recipient: "",
        recipientRole: source === "schedule" ? "system" : "admin",
        ok: true,
        detail: `jobId=${jobId.slice(0, 12)} targets=${result.targets.length}`,
      });
      this.core.db.addAudit({
        actor: source === "schedule" ? "scheduler" : "admin",
        action: "fingerprint_triggered",
        target: jobId.slice(0, 12),
        ok: true,
        detail: `targets=${result.targets.length} perAccount=${usePerAccount}`,
      });

      return { ok: true, jobId, targets: result.targets, skipped: result.skipped };
    } finally {
      this._scheduling = false;
    }
  }

  async sendTestAlertEmail({ to = "" } = {}) {
    const cfg = this.core.cfg();
    if (!this._smtpReady(cfg)) {
      throw new Error("请先在「邮箱 SMTP 与飞书」配置并启用 SMTP 发信通道");
    }
    const target = String(to || (cfg.monitor?.adminEmails || [])[0] || "").trim();
    if (!target || !target.includes("@")) {
      throw new Error("请填写测试收件人邮箱，或先保存管理员告警邮箱");
    }
    const msg = buildDegradationAlertEmail({
      portalTitle: cfg.portalTitle || "Magpie 团队管理",
      portalUrl: this._portalLink(cfg),
      source: "fingerprint",
      eventType: "degraded",
      modelId: "example/test-model",
      expected: "test-model",
      prediction: "test-model-lite (演练测试)",
      probability: 0.94,
      accountLabel: "demo-account",
      checkedAtMs: Date.now(),
      errorText: "这是一封告警通路测试邮件，并非真实模型降级。",
      includeAccountDetails: true,
    });
    const ok = await this._sendAndLog({
      cfg,
      to: target,
      role: "admin",
      source: "test",
      eventType: "test",
      modelId: "example/test-model",
      accountLabel: "demo-account",
      message: msg,
    });
    if (!ok) {
      const latest = this.core.db.listAlertLogs(1)[0];
      throw new Error(latest?.detail || "测试告警邮件发送失败");
    }
    return { ok: true, to: target };
  }

  async getAdminStatus() {
    const cfg = this.core.cfg();
    const mon = cfg.monitor || {};
    const sched = mon.schedule || {};
    const snapshot = this.hub.getAdminHealthSnapshot();
    const fpHealth = await this.fpClient.checkHealth();
    let fpCatalog = { models: [], accounts: [] };
    if (fpHealth.reachable) {
      try {
        fpCatalog = await this.fpClient.listModels();
      } catch { /* ignore */ }
    }
    const lastRunAt = Number(this.core.db.getMonitorMeta("last_scheduled_fp_at") || 0);
    const intervalMs = Math.max(1, Number(sched.intervalHours || 6)) * 3600_000;
    const nextRunAt = sched.enabled && (sched.models || []).length > 0
      ? (lastRunAt ? lastRunAt + intervalMs : Date.now() + 60_000)
      : null;

    const suspectCount = (snapshot.fingerprints || []).filter((f) => f.verdict === "suspect").length;
    const pelicanFailedCount = (snapshot.pelicans || []).filter((p) => p.status && p.status !== "completed" && p.status !== "idle").length;
    const subscribers = this.core.db.listAlertSubscriptionsWithMember();
    const enabledSubscribers = subscribers.filter((s) => s.enabled).length;
    const recentAlerts = this.core.db.listAlertLogs(80);

    return {
      generatedAt: snapshot.generatedAt,
      suspectCount,
      pelicanFailedCount,
      enabledSubscribers,
      smtpReady: this._smtpReady(cfg),
      fingerprintService: {
        ...fpHealth,
        models: fpCatalog.models,
        accountsCount: fpCatalog.accounts.length,
      },
      scheduleRuntime: {
        enabled: Boolean(sched.enabled),
        lastRunAt: lastRunAt || null,
        lastJobId: this.core.db.getMonitorMeta("last_scheduled_fp_job_id") || "",
        lastError: this.core.db.getMonitorMeta("last_scheduled_fp_error") || "",
        nextRunAt,
      },
      fingerprints: snapshot.fingerprints.map((f) => ({
        model: f.model,
        provider: f.provider,
        verdict: f.verdict,
        activeAccountCount: f.activeAccountCount,
        totalRuns: f.totalRuns,
        latest: {
          runId: f.latest?.runId,
          checkedAt: f.latest?.checkedAt,
          account: f.latest?._rawAccount || f.latest?.account || null,
          expected: f.latest?.expected,
          prediction: f.latest?.prediction,
          probability: f.latest?.probability,
          verdict: f.latest?.verdict,
          error: f.latest?.error,
        },
        activeAccounts: (f.activeAccounts || []).map((r) => ({
          account: r._rawAccount || r.account || null,
          verdict: r.verdict,
          prediction: r.prediction,
          probability: r.probability,
          checkedAt: r.checkedAt,
        })),
        accountsSummary: f.accountsSummary || [],
        history: (f.history || []).slice(0, 40).map((r) => ({
          runId: r.runId,
          jobId: r.jobId,
          checkedAt: r.checkedAt,
          durationMs: r.durationMs,
          api: r.api,
          effort: r.effort,
          state: r.state,
          account: r._rawAccount || r.account || null,
          accountActive: r.accountActive,
          expected: r.expected,
          prediction: r.prediction,
          verdict: r.verdict,
          probability: r.probability,
          score: r.score,
          sampleCount: r.sampleCount,
          samples: r.samples || [],
          candidates: r.candidates || [],
          error: r.error || null,
        })),
      })),
      pelicans: snapshot.pelicans.map((p) => ({
        model: p.model,
        status: p.status,
        error: p.error,
        checkedAt: p.checkedAt,
        schedule: p.schedule,
        artworkTitle: p.artworkTitle,
        versionCount: (p.versions || []).length,
        totalHistory: p.totalHistory || (p.history || []).length,
        history: (p.history || []).slice(0, 30),
      })),
      subscribers: subscribers.map((s) => {
        let models = [];
        try { models = JSON.parse(s.models_json || "[]"); } catch { models = []; }
        return {
          memberId: s.member_id,
          displayName: s.display_name,
          email: s.email,
          memberStatus: s.member_status,
          enabled: Boolean(s.enabled),
          models,
          notifyFingerprint: Boolean(s.notify_fingerprint),
          notifyPelican: Boolean(s.notify_pelican),
          notifyRecovery: Boolean(s.notify_recovery),
          updatedAt: s.updated_at,
        };
      }),
      recentAlerts,
    };
  }
}
