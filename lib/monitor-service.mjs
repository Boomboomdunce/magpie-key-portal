import { escapeHtml, fmtIso, mayBeAlerted, renderAlertEmail } from "./alert-email.mjs";
import { FingerprintClient } from "./fingerprint-client.mjs";
import { isoToMs, keyAllowsAccountCard, keyAllowsModel, switchedOff } from "./hub-service.mjs";
import { PelicanRunner } from "./pelican-runner.mjs";
import { sendSmtpMail } from "./smtp.mjs";
import { buildSwitchEmail, SWITCH_SETTLE_MS, switchEffect, SwitchWatcher } from "./switch-watch.mjs";

function scrubAccountFromError(text, rawAccounts) {
  let out = String(text || "");
  if (!out || !Array.isArray(rawAccounts)) return out;
  for (const acc of rawAccounts) {
    if (acc && out.includes(acc)) {
      out = out.replaceAll(acc, "[account]");
    }
  }
  return out;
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
  triggeredAccounts = [],
  accountPool = [],
  poolBadCount = 0,
  poolTotalCount = 0,
  checkedAtMs,
  errorText,
  includeAccountDetails = false,
}) {
  const isRecovered = eventType === "recovered";
  const isPartialRecovered = eventType === "partial_recovered";
  const isPelican = source === "pelican";
  const total = Number(poolTotalCount || accountPool.length || 0);
  const bad = Number(
    poolBadCount || (accountPool.length ? accountPool.filter((a) => a.isBad).length : 0),
  );

  let tag;
  let accent;
  if (isRecovered) {
    tag = "已恢复正常";
    accent = "#16a34a";
  } else if (isPartialRecovered) {
    tag = total > 1 ? `部分账号已恢复（仍有 ${bad}/${total} 异常）` : "部分账号已恢复";
    accent = "#d97706";
  } else {
    const baseTag = isPelican
      ? "鹈鹕巡检失败"
      : eventType === "error"
        ? "指纹检测异常"
        : "疑似模型降级";
    if (total > 1 && bad > 0 && bad < total) {
      tag = `部分账号${baseTag} (${bad}/${total})`;
    } else if (total > 1 && bad >= total) {
      tag = `全部账号${baseTag} (${bad}/${total})`;
    } else {
      tag = baseTag;
    }
    accent = "#dc2626";
  }

  const subject = `[${portalTitle}] ${tag}：${modelId}`;
  const probStr = typeof probability === "number" ? `${(probability * 100).toFixed(1)}%` : "";

  let scopeSummary = "";
  if (total > 1) {
    if (isRecovered) {
      scopeSummary = `全部 ${total} 个启用账号均已恢复正常`;
    } else if (bad > 0 && bad < total) {
      scopeSummary = `${bad} / ${total} 个启用账号异常（另有 ${total - bad} 个账号正常）`;
    } else if (bad >= total) {
      scopeSummary = `全部 ${total} / ${total} 个启用账号异常`;
    }
  }

  const triggeredList = (triggeredAccounts || []).filter(Boolean);
  const shownTriggered = triggeredList.length ? triggeredList.join(", ") : (accountLabel || "");

  const lines = [
    `${portalTitle} — 模型健康监控通知`,
    `状态：${tag}`,
    `来源：${isPelican ? "鹈鹕动画巡检 (Pelican Lab)" : "模型指纹检测 (Fingerprint)"}`,
    `模型：${modelId}`,
  ];
  if (scopeSummary) lines.push(`影响范围：${scopeSummary}`);
  if (!isPelican && expected) lines.push(`预期模型：${expected}`);
  if (!isPelican && prediction) lines.push(`指纹预测：${prediction}${probStr ? ` (${probStr})` : ""}`);
  if (includeAccountDetails && shownTriggered) {
    lines.push(`${isRecovered || isPartialRecovered ? "本次恢复账号" : "涉及活跃账号"}：${shownTriggered}`);
  }
  if (errorText) lines.push(`异常信息：${errorText}`);
  lines.push(`检测时间：${fmtIso(checkedAtMs)}`);

  const showPoolTable = accountPool.length > 1 || (includeAccountDetails && accountPool.length > 0);
  if (showPoolTable) {
    lines.push("", "启用账号健康明细：");
    for (const item of accountPool) {
      const stText = item.isBad
        ? (isPelican ? "巡检失败" : item.status === "error" ? "检测异常" : "疑似降级")
        : "正常";
      const itemProb = typeof item.probability === "number" ? ` (${(item.probability * 100).toFixed(1)}%)` : "";
      const detail = isPelican
        ? (item.isBad ? (item.error || "执行失败") : (item.artworkTitle || "生成正常"))
        : (item.prediction ? `${item.prediction}${itemProb}` : (item.error || "—"));
      lines.push(`- ${item.account || "默认路由"}：${stText} · ${detail} · ${fmtIso(item.checkedAtMs)}`);
    }
  }

  if (portalUrl) lines.push("", `查看详情：${portalUrl}`);

  const rows = [
    ["监控状态", `<strong style="color:${accent}">${escapeHtml(tag)}</strong>`],
    ["检测来源", escapeHtml(isPelican ? "鹈鹕动画巡检 (Pelican Lab)" : "模型指纹检测 (Fingerprint)")],
    ["目标模型", `<code>${escapeHtml(modelId)}</code>`],
  ];
  if (scopeSummary) {
    rows.push(["影响范围", `<strong>${escapeHtml(scopeSummary)}</strong>`]);
  }
  if (!isPelican && expected) rows.push(["预期模型", `<code>${escapeHtml(expected)}</code>`]);
  if (!isPelican && prediction) {
    rows.push(["指纹预测", `<code>${escapeHtml(prediction)}</code>${probStr ? ` (${escapeHtml(probStr)})` : ""}`]);
  }
  if (includeAccountDetails && shownTriggered) {
    rows.push([
      isRecovered || isPartialRecovered ? "本次恢复账号" : "涉及活跃账号",
      `<code>${escapeHtml(shownTriggered)}</code>`,
    ]);
  }
  if (errorText) rows.push(["异常信息", escapeHtml(errorText)]);
  rows.push(["检测时间", escapeHtml(fmtIso(checkedAtMs))]);

  let poolHtml = "";
  if (showPoolTable) {
    const poolRows = accountPool
      .map((item) => {
        const stColor = item.isBad ? "#dc2626" : "#16a34a";
        const stText = item.isBad
          ? (isPelican ? "巡检失败" : item.status === "error" ? "检测异常" : "疑似降级")
          : "正常";
        const itemProb = typeof item.probability === "number" ? ` (${(item.probability * 100).toFixed(1)}%)` : "";
        const detail = isPelican
          ? (item.isBad ? (item.error || "执行失败") : (item.artworkTitle || "生成正常"))
          : (item.prediction ? `${item.prediction}${itemProb}` : (item.error || "—"));
        return `<tr>
          <td style="padding:6px 10px;border-bottom:1px solid #e2e8f0;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;">${escapeHtml(item.account || "默认路由")}</td>
          <td style="padding:6px 10px;border-bottom:1px solid #e2e8f0;white-space:nowrap;"><strong style="color:${stColor};">${escapeHtml(stText)}</strong></td>
          <td style="padding:6px 10px;border-bottom:1px solid #e2e8f0;font-size:12px;">${escapeHtml(detail)}</td>
          <td style="padding:6px 10px;border-bottom:1px solid #e2e8f0;color:#64748b;font-size:11.5px;white-space:nowrap;">${escapeHtml(fmtIso(item.checkedAtMs))}</td>
        </tr>`;
      })
      .join("");
    poolHtml = `
    <div style="margin:14px 0 16px;">
      <div style="font-size:12.5px;font-weight:600;color:#334155;margin-bottom:6px;">启用账号健康明细</div>
      <table style="width:100%;border-collapse:collapse;font-size:12.5px;border:1px solid #e2e8f0;border-radius:8px;">
        <thead>
          <tr style="background:#f8fafc;">
            <th style="text-align:left;padding:6px 10px;color:#64748b;border-bottom:1px solid #e2e8f0;">账号</th>
            <th style="text-align:left;padding:6px 10px;color:#64748b;border-bottom:1px solid #e2e8f0;">状态</th>
            <th style="text-align:left;padding:6px 10px;color:#64748b;border-bottom:1px solid #e2e8f0;">${isPelican ? "作品 / 异常" : "预测 / 异常"}</th>
            <th style="text-align:left;padding:6px 10px;color:#64748b;border-bottom:1px solid #e2e8f0;">时间</th>
          </tr>
        </thead>
        <tbody>${poolRows}</tbody>
      </table>
    </div>`;
  }

  const html = renderAlertEmail({ portalTitle, portalUrl, accent, heading: `${tag}：${modelId}`, rows, extraHtml: poolHtml });

  return { subject, text: lines.join("\n"), html };
}

export class MonitorService {
  constructor({ core, hubService, sendMail = sendSmtpMail, fetchImpl, fingerprintClient = null, pelicanRunner = null }) {
    this.core = core;
    this.hub = hubService;
    this.sendMail = sendMail;
    this.startedAt = Date.now();
    this._polling = false;
    this._scheduling = false;
    this._pelicanTriggering = false;
    this._activePelicanPromise = null;
    this._timer = null;
    this.fpClient =
      fingerprintClient ||
      new FingerprintClient({
        getUrl: () => this.core.cfg().monitor?.fingerprintUrl || "http://127.0.0.1:3488",
        fetchImpl,
      });
    this.pelicanRunner =
      pelicanRunner ||
      new PelicanRunner({
        configDir: hubService.configDir,
        dataDir: hubService.dataDir || core.configStore.dataDir,
        hubService,
        getConfig: () => this.core.cfg(),
        fetchImpl,
      });
    this.switches = new SwitchWatcher({ db: core.db, hub: hubService });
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
      const intervalMs = Math.max(15, Number(this.core.cfg().monitor?.pollIntervalSec || 60)) * 1000;
      this._timer = setTimeout(tick, this.switches.settling ? Math.min(intervalMs, SWITCH_SETTLE_MS) : intervalMs);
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
    const triggeredAccounts = Array.isArray(event.triggeredAccounts) && event.triggeredAccounts.length
      ? event.triggeredAccounts
      : (event.accountLabel ? [event.accountLabel] : []);
    const accountPool = Array.isArray(event.accountPool) ? event.accountPool : [];
    const poolTotalCount = Number(event.poolTotalCount || accountPool.length || 0);
    const poolBadCount = Number(
      event.poolBadCount ?? (accountPool.length ? accountPool.filter((a) => a.isBad).length : 0),
    );
    const rawAccountsForScrub = [...new Set([
      ...triggeredAccounts,
      ...accountPool.map((a) => a.account).filter(Boolean),
    ])];

    let sent = 0;

    // 1. Admin full-scope alerts (includes raw active account labels + full active pool table)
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
        accountLabel: triggeredAccounts.join(", "),
        triggeredAccounts,
        accountPool,
        poolBadCount,
        poolTotalCount,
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
          accountLabel: triggeredAccounts.join(", "),
          message: adminMsg,
        })) {
          sent++;
        }
      }
    }

    // 2. Member self-service subscriptions (strictly scoped to member's permitted models & accounts, zero vendor account leakage)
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

        const pid = event.modelId.includes("/") ? event.modelId.split("/", 1)[0] : "";

        for (const sub of subs) {
          const email = String(sub.email || "").trim().toLowerCase();
          if (!mayBeAlerted(sub) || adminSet.has(email)) continue;

          if (event.source === "fingerprint" && !sub.notify_fingerprint) continue;
          if (event.source === "pelican" && !sub.notify_pelican) continue;
          if ((event.eventType === "recovered" || event.eventType === "partial_recovered") && !sub.notify_recovery) continue;

          let watchedModels = [];
          try { watchedModels = JSON.parse(sub.models_json || "[]"); } catch { watchedModels = []; }
          if (Array.isArray(watchedModels) && watchedModels.length > 0 && !watchedModels.includes(event.modelId)) {
            continue;
          }

          const dbKeys = this.core.db.listMemberKeys(sub.member_id);
          const liveKeys = dbKeys.map((mk) => liveKeyMap.get(mk.key_id)).filter((k) => k && !k.off);
          const modelAllowedKeys = liveKeys.filter((k) => keyAllowsModel(k, event.modelId, accountGroups, modelCtx));
          if (!modelAllowedKeys.length) continue;

          const allowsAccount = (rawAcc) => {
            if (!rawAcc) return true;
            return modelAllowedKeys.some((k) =>
              keyAllowsAccountCard({ ...k, quotas: true }, { provider: pid, user: rawAcc }, accountGroups, loginAliases),
            );
          };

          // If specific account(s) triggered this event, require at least one triggered account to be permitted by this member
          if (triggeredAccounts.length > 0 && !triggeredAccounts.some(allowsAccount)) {
            continue;
          }

          // Compute this member's scoped pool (sorted stably -> deterministic Account #1, Account #2 redaction)
          const scopedRawPool = accountPool
            .filter((item) => !item.account || allowsAccount(item.account))
            .sort((a, b) => String(a.account || "").localeCompare(String(b.account || "")));

          const scopedBadCount = scopedRawPool.filter((item) => item.isBad).length;
          const scopedTotalCount = scopedRawPool.length;

          let effectiveEventType = event.eventType;
          if (event.eventType === "partial_recovered") {
            // Do NOT send misleading "recovered" notice to a member while one of their own permitted accounts is still degraded!
            if (scopedBadCount > 0) continue;
            effectiveEventType = "recovered";
          } else if (event.eventType === "recovered" && scopedBadCount > 0) {
            continue;
          }

          const redactedPool = scopedRawPool.map((item, idx) => ({
            ...item,
            account: item.account ? `Account #${idx + 1}` : "默认路由",
            error: scrubAccountFromError(item.error, rawAccountsForScrub),
          }));

          const memberMsg = buildDegradationAlertEmail({
            portalTitle: cfg.portalTitle || "Magpie 团队管理",
            portalUrl,
            source: event.source,
            eventType: effectiveEventType,
            modelId: event.modelId,
            expected: event.expected,
            prediction: event.prediction,
            probability: event.probability,
            accountLabel: "",
            triggeredAccounts: [],
            accountPool: redactedPool,
            poolBadCount: scopedBadCount,
            poolTotalCount: scopedTotalCount,
            checkedAtMs: event.checkedAtMs,
            errorText: scrubAccountFromError(event.errorText, rawAccountsForScrub),
            includeAccountDetails: false,
          });

          if (await this._sendAndLog({
            cfg,
            to: email,
            role: "member",
            source: event.source,
            eventType: effectiveEventType,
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

  /** Emails subscribers whose models a provider or account turned off or on in Magpie touches. Returns how many went out. */
  async _pollSwitches(now) {
    const { changes, commit } = await this.switches.detect(now);
    // Magpie not telling the keys throws here, before the changes are marked told: the next poll takes them up again
    const mails = changes.length > 0 ? await this._switchMails(changes) : [];
    commit();
    let sent = 0;
    for (const mail of mails) {
      if (await this._sendAndLog(mail)) sent++;
    }
    return sent;
  }

  async _switchMails(changes) {
    const cfg = this.core.cfg();
    const mon = cfg.monitor || {};
    if (mon.notifyOnSwitch === false || mon.allowMemberSubscribe === false || !this._smtpReady(cfg)) return [];
    const subs = this.core.db.listEnabledAlertSubscriptions().filter((s) => s.notify_switch && mayBeAlerted(s));
    if (subs.length === 0) return [];

    const { keys, accountGroups } = await this.core.magpie.listGatewayKeys();
    const keyById = new Map(keys.map((k) => [k.id, k]));
    const { aliases } = this.hub.loadLoginsState();
    const alerting = this.core.db.listActiveAlertStates();
    const mails = [];
    for (const sub of subs) {
      const memberKeys = this.core.db.listMemberKeys(sub.member_id).map((mk) => keyById.get(mk.key_id)).filter((k) => k && !k.off);
      const watched = JSON.parse(sub.models_json);
      for (const change of changes) {
        const effect = switchEffect(change, { keys: memberKeys, accountGroups, aliases, watched, alerting });
        if (!effect) continue;
        mails.push({
          cfg,
          to: sub.email.trim().toLowerCase(),
          role: "member",
          source: "switch",
          eventType: effect.kind,
          modelId: `${change.provider.id}/*`,
          accountLabel: "",
          message: buildSwitchEmail({
            portalTitle: cfg.portalTitle || "Magpie 团队管理",
            portalUrl: this._portalLink(cfg),
            change,
            effect,
          }),
        });
      }
    }
    return mails;
  }

  /**
   * Evaluates a single model across all active per-account tracks + optional default-routed track.
   * Aggregates same-poll transitions into clean per-model events with full active pool context.
   */
  _evaluateModelTracks({
    source,
    modelId,
    activeTracks,
    activeExpected,
    activeAccountNames,
    defaultRun,
    fallbackRun,
    defaultStateKey,
    trackStateKey,
    mon,
    cooldownMs,
    baselineSeeded,
    baselineSeededAt,
    now,
    pendingEvents,
  }) {
    const defaultTs = defaultRun ? Number(defaultRun.checkedAtMs || 0) : 0;
    const allActiveNewerThanDefault = Boolean(
      defaultRun &&
        activeTracks.length > 0 &&
        activeTracks.length >= activeExpected &&
        activeTracks.every((r) => r.isGood && Number(r.checkedAtMs || 0) > defaultTs),
    );

    const tracks = [...activeTracks];
    if (defaultRun && !allActiveNewerThanDefault) {
      tracks.push(defaultRun);
    } else if (tracks.length === 0 && fallbackRun && fallbackRun.accountActive !== false) {
      tracks.push(fallbackRun);
    }

    const newlyBadRuns = [];
    const newlyRecoveredRuns = [];
    let defaultMatchedRun = null;

    const findRecentSiblingAlert = (stateKey, isDefault) => {
      const siblings = this.core.db.listAlertStatesByModel(source, modelId);
      return (
        siblings.find((st) => {
          if (st.state_key === stateKey) return false;
          if (!st.alert_active || !st.last_alert_at) return false;
          if (now - Number(st.last_alert_at) >= cooldownMs) return false;
          return isDefault || st.state_key === defaultStateKey;
        }) || null
      );
    };

    for (const run of tracks) {
      if (run.accountActive === false) continue;
      const rawAcc = run._rawAccount || "";
      const isDefault = !rawAcc;
      const stateKey = isDefault ? defaultStateKey : trackStateKey(rawAcc);
      const prev = this.core.db.getAlertState(stateKey);
      const checkedAtMs = Number(run.checkedAtMs || 0);
      const runId = String(run.runId || "");
      const status = String(run.status || "");

      if (!prev) {
        const shouldSeedSilently = !baselineSeeded || (checkedAtMs > 0 && checkedAtMs < baselineSeededAt);
        if (shouldSeedSilently) {
          this.core.db.upsertAlertState({
            stateKey,
            source,
            modelId,
            accountLabel: rawAcc,
            lastStatus: status,
            lastRunId: runId,
            lastPrediction: run.prediction || "",
            lastCheckedAt: checkedAtMs,
            alertActive: run.isBad ? 1 : 0,
            lastAlertAt: run.isBad ? now : 0,
            updatedAt: now,
          });
          continue;
        }
        if (run.isBad) {
          const recentSibling = findRecentSiblingAlert(stateKey, isDefault);
          const shouldAlert = !recentSibling;
          this.core.db.upsertAlertState({
            stateKey,
            source,
            modelId,
            accountLabel: rawAcc,
            lastStatus: status,
            lastRunId: runId,
            lastPrediction: run.prediction || "",
            lastCheckedAt: checkedAtMs,
            alertActive: 1,
            lastAlertAt: shouldAlert ? now : Number(recentSibling.last_alert_at),
            updatedAt: now,
          });
          if (shouldAlert) newlyBadRuns.push(run);
        } else {
          this.core.db.upsertAlertState({
            stateKey,
            source,
            modelId,
            accountLabel: rawAcc,
            lastStatus: status,
            lastRunId: runId,
            lastPrediction: run.prediction || "",
            lastCheckedAt: checkedAtMs,
            alertActive: 0,
            lastAlertAt: 0,
            updatedAt: now,
          });
          if (run.isGood && isDefault) {
            defaultMatchedRun = { run, checkedAtMs };
          }
        }
        continue;
      }

      if (runId && runId === prev.last_run_id) continue;
      if (checkedAtMs && prev.last_checked_at && checkedAtMs < prev.last_checked_at) continue;

      if (run.isBad) {
        const recentSibling = findRecentSiblingAlert(stateKey, isDefault);
        const shouldAlert = !recentSibling && (!prev.alert_active || now - Number(prev.last_alert_at || 0) >= cooldownMs);
        const effectiveLastAlertAt = shouldAlert
          ? now
          : (recentSibling ? Number(recentSibling.last_alert_at) : Number(prev.last_alert_at || 0));
        this.core.db.upsertAlertState({
          stateKey,
          source,
          modelId,
          accountLabel: rawAcc,
          lastStatus: status,
          lastRunId: runId,
          lastPrediction: run.prediction || "",
          lastCheckedAt: checkedAtMs,
          alertActive: 1,
          lastAlertAt: effectiveLastAlertAt,
          updatedAt: now,
        });
        if (shouldAlert) newlyBadRuns.push(run);
      } else if (run.isGood) {
        const wasActive = Boolean(prev.alert_active);
        this.core.db.upsertAlertState({
          stateKey,
          source,
          modelId,
          accountLabel: rawAcc,
          lastStatus: status,
          lastRunId: runId,
          lastPrediction: run.prediction || "",
          lastCheckedAt: checkedAtMs,
          alertActive: 0,
          lastAlertAt: Number(prev.last_alert_at || 0),
          updatedAt: now,
        });
        if (isDefault) defaultMatchedRun = { run, checkedAtMs };
        if (wasActive) newlyRecoveredRuns.push(run);
      } else {
        this.core.db.upsertAlertState({
          stateKey,
          source,
          modelId,
          accountLabel: rawAcc,
          lastStatus: status,
          lastRunId: runId,
          lastPrediction: run.prediction || "",
          lastCheckedAt: checkedAtMs,
          alertActive: Number(prev.alert_active || 0),
          lastAlertAt: Number(prev.last_alert_at || 0),
          updatedAt: now,
        });
      }
    }

    // Cross-track recovery A: all active accounts passed newer than an active __default__ alert
    const defState = this.core.db.getAlertState(defaultStateKey);
    if (
      defState &&
      defState.alert_active &&
      activeTracks.length > 0 &&
      activeTracks.length >= activeExpected &&
      activeTracks.every((r) => r.isGood && Number(r.checkedAtMs || 0) > Math.max(defaultTs, Number(defState.last_checked_at || 0)))
    ) {
      const newestMatch = activeTracks.reduce(
        (best, r) => (Number(r.checkedAtMs || 0) > Number(best.checkedAtMs || 0) ? r : best),
        activeTracks[0],
      );
      const recTs = Number(newestMatch.checkedAtMs || now);
      this.core.db.upsertAlertState({
        stateKey: defaultStateKey,
        source,
        modelId,
        accountLabel: "",
        lastStatus: newestMatch.status,
        lastRunId: String(newestMatch.runId || defState.last_run_id || ""),
        lastPrediction: newestMatch.prediction || "",
        lastCheckedAt: recTs,
        alertActive: 0,
        lastAlertAt: Number(defState.last_alert_at || 0),
        updatedAt: now,
      });
      if (!newlyRecoveredRuns.length) {
        newlyRecoveredRuns.push(...activeTracks);
      }
    }

    // Cross-track recovery B: single active account had an active alert, then a newer default-routed run matched
    if (defaultMatchedRun && activeExpected === 1) {
      const siblings = this.core.db.listAlertStatesByModel(source, modelId);
      for (const st of siblings) {
        if (st.state_key === defaultStateKey || !st.alert_active) continue;
        if (defaultMatchedRun.checkedAtMs > Number(st.last_checked_at || 0)) {
          this.core.db.upsertAlertState({
            stateKey: st.state_key,
            source,
            modelId,
            accountLabel: st.account_label || "",
            lastStatus: defaultMatchedRun.run.status,
            lastRunId: String(defaultMatchedRun.run.runId || st.last_run_id || ""),
            lastPrediction: defaultMatchedRun.run.prediction || "",
            lastCheckedAt: defaultMatchedRun.checkedAtMs,
            alertActive: 0,
            lastAlertAt: Number(st.last_alert_at || 0),
            updatedAt: now,
          });
          if (!newlyRecoveredRuns.some((r) => r._rawAccount === st.account_label)) {
            newlyRecoveredRuns.push({
              ...defaultMatchedRun.run,
              _rawAccount: st.account_label || "",
            });
          }
        }
      }
    }

    // Build authoritative active account pool snapshot (sorted stably by account name)
    const poolMap = new Map();
    for (const r of activeTracks) {
      if (!r._rawAccount || r.accountActive === false) continue;
      const st = this.core.db.getAlertState(trackStateKey(r._rawAccount));
      const rTs = Number(r.checkedAtMs || 0);
      const stSuperseded = Boolean(st && Number(st.last_checked_at || 0) > rTs);
      poolMap.set(r._rawAccount, {
        account: r._rawAccount,
        isBad: stSuperseded ? Boolean(st.alert_active) : Boolean(r.isBad || st?.alert_active),
        status: stSuperseded ? (st.last_status || r.status) : r.status,
        expected: r.expected || "",
        prediction: stSuperseded ? (st.last_prediction || r.prediction || "") : (r.prediction || ""),
        probability: stSuperseded ? null : (r.probability ?? null),
        error: stSuperseded && !st.alert_active ? "" : (r.error || ""),
        artworkTitle: r.artworkTitle || "",
        checkedAtMs: stSuperseded ? Number(st.last_checked_at || rTs) : rTs,
      });
    }
    // Include any currently-active account that still has alert_active=1 in DB even if not in activeTracks
    for (const st of this.core.db.listAlertStatesByModel(source, modelId)) {
      if (st.state_key === defaultStateKey || !st.account_label || !st.alert_active) continue;
      if (activeAccountNames && activeAccountNames.size > 0 && !activeAccountNames.has(st.account_label)) continue;
      if (!poolMap.has(st.account_label)) {
        poolMap.set(st.account_label, {
          account: st.account_label,
          isBad: true,
          status: st.last_status || "suspect",
          expected: "",
          prediction: st.last_prediction || "",
          probability: null,
          error: "",
          artworkTitle: "",
          checkedAtMs: Number(st.last_checked_at || 0),
        });
      }
    }
    const accountPool = [...poolMap.values()].sort((a, b) => a.account.localeCompare(b.account));
    const poolBadCount = accountPool.filter((a) => a.isBad).length;
    const poolTotalCount = accountPool.length;

    // Emit consolidated degradation / error event
    if (newlyBadRuns.length > 0) {
      const primary = newlyBadRuns.find((r) => r.eventType === "degraded") || newlyBadRuns[0];
      const triggeredAccounts = [...new Set(newlyBadRuns.map((r) => r._rawAccount).filter(Boolean))].sort();
      const allDefaultOnly = triggeredAccounts.length === 0 && poolBadCount === 0;
      const effectivePool = allDefaultOnly ? [] : accountPool;
      pendingEvents.push({
        source,
        eventType: primary.eventType,
        modelId,
        expected: primary.expected || "",
        prediction: primary.prediction || "",
        probability: primary.probability ?? null,
        accountLabel: triggeredAccounts.join(", "),
        triggeredAccounts,
        accountPool: effectivePool,
        poolBadCount: effectivePool.filter((a) => a.isBad).length,
        poolTotalCount: effectivePool.length,
        checkedAtMs: Math.max(...newlyBadRuns.map((r) => Number(r.checkedAtMs || 0))),
        errorText: primary.error || "",
      });
    }

    // Emit consolidated recovery (or partial recovery) event
    if (newlyRecoveredRuns.length > 0 && mon.notifyOnRecovery !== false) {
      const primary = newlyRecoveredRuns[0];
      const triggeredAccounts = [...new Set(newlyRecoveredRuns.map((r) => r._rawAccount).filter(Boolean))].sort();
      const isPartial = poolBadCount > 0;
      pendingEvents.push({
        source,
        eventType: isPartial ? "partial_recovered" : "recovered",
        modelId,
        expected: primary.expected || "",
        prediction: primary.prediction || "",
        probability: primary.probability ?? null,
        accountLabel: triggeredAccounts.join(", "),
        triggeredAccounts,
        accountPool,
        poolBadCount,
        poolTotalCount,
        checkedAtMs: Math.max(...newlyRecoveredRuns.map((r) => Number(r.checkedAtMs || 0))),
        errorText: "",
      });
    }
  }

  /**
   * Scans current fingerprint & pelican states, persists edge transitions, and dispatches alerts.
   * Baseline runs (never seen before and older than baseline_seeded_at) are seeded silently without spamming.
   */
  async pollOnce({ allowSchedule = false, awaitPelican = false, now = Date.now() } = {}) {
    if (this._polling) return { busy: true, events: [], sent: 0 };
    this._polling = true;
    try {
      const cfg = this.core.cfg();
      const mon = cfg.monitor || {};
      const cooldownMs = Math.max(5, Number(mon.alertCooldownMin || 120)) * 60_000;
      const baselineSeededAt = Number(this.core.db.getMonitorMeta("baseline_seeded_at") || 0);
      const baselineSeeded = baselineSeededAt > 0;

      const { active: activeLogins } = this.hub.loadLoginsState();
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

        const normalizeFpRun = (r) => {
          if (!r) return null;
          const verdict = String(r.verdict || "uncertain");
          const isBad = verdict === "suspect" || (Boolean(mon.notifyOnError) && verdict === "error");
          return {
            runId: String(r.runId || ""),
            _rawAccount: r._rawAccount || r.account || "",
            accountActive: r.accountActive,
            checkedAtMs: Number(r.checkedAtMs || isoToMs(r.checkedAt) || 0),
            status: verdict,
            isBad,
            isGood: verdict === "match",
            eventType: verdict === "error" ? "error" : "degraded",
            expected: r.expected || "",
            prediction: r.prediction || "",
            probability: r.probability ?? null,
            error: r.error || "",
            artworkTitle: "",
          };
        };

        const activeTracks = [...activeTrackMap.values()].map(normalizeFpRun).filter(Boolean);
        const rawDefault =
          fp.latestDefault ||
          (fp.latest && !fp.latest._rawAccount && !fp.latest.account ? fp.latest : null);
        const defaultRun = normalizeFpRun(rawDefault);
        const fallbackRun = normalizeFpRun(fp.latest);
        const activeExpected = Math.max(activeTracks.length, Number(fp.activeAccountCount || 0));

        this._evaluateModelTracks({
          source: "fingerprint",
          modelId: fp.model,
          activeTracks,
          activeExpected,
          activeAccountNames: activeLogins.get(fp.provider) || new Set(),
          defaultRun,
          fallbackRun,
          defaultStateKey: `fp:${fp.model}:__default__`,
          trackStateKey: (acc) => `fp:${fp.model}:${acc}`,
          mon,
          cooldownMs,
          baselineSeeded,
          baselineSeededAt,
          now,
          pendingEvents,
        });
      }

      // B. Evaluate Pelican runs per active account AND companion default-routed runs
      if (mon.pelicanAlertsEnabled !== false) {
        for (const pel of snapshot.pelicans || []) {
          const mid = pel.model?.id;
          if (!mid) continue;
          const pid = pel.model?.provider || (mid.includes("/") ? mid.split("/", 1)[0] : "");

          const normalizePelRun = (r) => {
            if (!r) return null;
            const st = String(r.status || "");
            const isBad = Boolean(st && st !== "completed" && st !== "idle" && st !== "running");
            const checkedAtMs = Number(r.checkedAtMs || isoToMs(r.endedAt || r.startedAt || r.checkedAt) || 0);
            return {
              runId: String(r.runId || checkedAtMs || ""),
              _rawAccount: r._rawAccount || r.account || "",
              accountActive: r.accountActive,
              checkedAtMs,
              status: st,
              isBad,
              isGood: st === "completed",
              eventType: "degraded",
              expected: "",
              prediction: "",
              probability: null,
              error: r.error || (isBad ? `状态异常: ${st}` : ""),
              artworkTitle: r.artworkTitle || "",
            };
          };

          const activeTracks = (pel.activeAccounts || [])
            .filter((r) => r && r.accountActive !== false && r._rawAccount)
            .map(normalizePelRun)
            .filter(Boolean);

          const rawDefault = pel.latestDefault || null;
          let defaultRun = normalizePelRun(rawDefault);
          // Backward compatibility when monitor.json only has health[] without history[]
          if (!defaultRun && activeTracks.length === 0 && pel.status) {
            defaultRun = normalizePelRun({
              runId: pel.history?.[0]?.runId || isoToMs(pel.checkedAt) || "",
              _rawAccount: "",
              accountActive: null,
              checkedAtMs: isoToMs(pel.checkedAt),
              status: pel.status,
              error: pel.error,
              artworkTitle: pel.artworkTitle,
            });
          }

          const activeExpected = Math.max(activeTracks.length, Number(pel.activeAccountCount || 0));

          this._evaluateModelTracks({
            source: "pelican",
            modelId: mid,
            activeTracks,
            activeExpected,
            activeAccountNames: activeLogins.get(pid) || new Set(),
            defaultRun,
            fallbackRun: defaultRun,
            defaultStateKey: `pelican:${mid}`,
            trackStateKey: (acc) => `pelican:${mid}:${acc}`,
            mon,
            cooldownMs,
            baselineSeeded,
            baselineSeededAt,
            now,
            pendingEvents,
          });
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

      try {
        totalSent += await this._pollSwitches(now);
      } catch (err) {
        console.error("[magpie-key-portal] checking provider and account switches failed:", err?.message || err);
      }

      let scheduled = null;
      let pelicanScheduled = null;
      if (allowSchedule) {
        scheduled = await this.maybeRunScheduledFingerprint(now);
        pelicanScheduled = await this.maybeRunScheduledPelican(now, { wait: awaitPelican });
      }

      return { events: pendingEvents, sent: totalSent, scheduled, pelicanScheduled };
    } finally {
      this._polling = false;
    }
  }

  /**
   * The scheduled models whose provider is on. One turned off lists none, so a run for them fails, and is due again
   * at the next poll: it waits for the provider instead, and runs once it is back.
   */
  _checkableModels(models, now = Date.now()) {
    const { providers } = this.hub.loadProvidersState();
    return (models || []).filter((id) => !switchedOff(providers.get(id.split("/", 1)[0]), now));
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
    const models = this._checkableModels(sched.models, now);
    if (models.length === 0) return null;
    try {
      return await this.triggerFingerprintRun({ source: "schedule", now, models });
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

  async maybeRunScheduledPelican(now = Date.now(), { wait = false } = {}) {
    const cfg = this.core.cfg();
    const sched = cfg.monitor?.pelicanSchedule;
    if (!cfg.monitor?.enabled || !sched?.enabled || !Array.isArray(sched.models) || sched.models.length === 0) {
      return null;
    }
    if (this.pelicanRunner.isRunning) return null;
    const intervalMs = Math.max(1, Number(sched.intervalHours || 6)) * 3600_000;
    const lastRun = Number(this.core.db.getMonitorMeta("last_scheduled_pelican_at") || 0);
    if (lastRun > 0 && now - lastRun < intervalMs) {
      return null;
    }
    const models = this._checkableModels(sched.models, now);
    if (models.length === 0) return null;
    try {
      return await this.triggerPelicanRun({ source: "scheduled", now, wait, models });
    } catch (err) {
      this.core.db.setMonitorMeta("last_scheduled_pelican_error", String(err?.message || err).slice(0, 300), now);
      this.core.db.addAlertLog({
        createdAt: now,
        source: "pelican_schedule",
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

  async triggerPelicanRun({ models = null, perAccount = null, source = "manual", now = Date.now(), wait = false } = {}) {
    if (this._pelicanTriggering || this.pelicanRunner.isRunning) {
      throw new Error("当前已有鹈鹕按账号巡检任务正在执行，请稍候");
    }
    this._pelicanTriggering = true;
    try {
      const cfg = this.core.cfg();
      const sched = cfg.monitor?.pelicanSchedule || {};
      const targetModels = Array.isArray(models) && models.length ? models : (sched.models || []);
      const usePerAccount = typeof perAccount === "boolean" ? perAccount : sched.perAccount !== false;

      const { targets, skipped } = await this.pelicanRunner.resolveTargets({
        models: targetModels,
        perAccount: usePerAccount,
      });

      const batchId = `pb-${now.toString(36)}-${Math.random().toString(16).slice(2, 6)}`;
      this.core.db.setMonitorMeta("last_scheduled_pelican_at", String(now), now);
      this.core.db.setMonitorMeta("last_scheduled_pelican_batch_id", batchId, now);
      this.core.db.setMonitorMeta("last_scheduled_pelican_error", "", now);
      this.core.db.addAlertLog({
        createdAt: now,
        source: source === "scheduled" ? "pelican_schedule" : "pelican_manual",
        eventType: "schedule_run",
        modelId: targets.map((t) => (t.account ? `${t.model}[${t.account}]` : t.model)).join(", ").slice(0, 180),
        accountLabel: "",
        recipient: "",
        recipientRole: source === "scheduled" ? "system" : "admin",
        ok: true,
        detail: `batchId=${batchId} targets=${targets.length}`,
      });
      this.core.db.addAudit({
        actor: source === "scheduled" ? "scheduler" : "admin",
        action: "pelican_triggered",
        target: batchId,
        ok: true,
        detail: `targets=${targets.length} perAccount=${usePerAccount}`,
      });

      const runPromise = this.pelicanRunner
        .executeBatch({
          targets,
          api: sched.api || "auto",
          prompt: sched.prompt || "",
          concurrency: sched.concurrency || 1,
          timeoutSeconds: sched.timeoutSeconds || 300,
          source: source === "scheduled" ? "scheduled" : "manual",
          batchId,
        })
        .then(async (batchRes) => {
          const failedEntry = batchRes.results.find((r) => r.status !== "completed");
          this.core.db.setMonitorMeta(
            "last_scheduled_pelican_error",
            failedEntry ? `${failedEntry.account ? `[${failedEntry.account}] ` : ""}${failedEntry.error || "巡检失败"}`.slice(0, 300) : "",
            Date.now(),
          );
          // Immediately evaluate alerts when batch finishes instead of waiting for next poll tick
          try {
            await this.pollOnce({ allowSchedule: false, now: Date.now() });
          } catch { /* ignore */ }
          return batchRes;
        })
        .catch((err) => {
          this.core.db.setMonitorMeta("last_scheduled_pelican_error", String(err?.message || err).slice(0, 300), Date.now());
          return { batchId, error: err?.message || String(err), results: [], completed: 0, failed: targets.length };
        })
        .finally(() => {
          this._activePelicanPromise = null;
        });

      this._activePelicanPromise = runPromise;
      if (wait) {
        const batchResult = await runPromise;
        return { ok: true, batchId, targets, skipped, background: false, batchResult };
      }
      return { ok: true, batchId, targets, skipped, background: true };
    } finally {
      this._pelicanTriggering = false;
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
    const now = Date.now();
    const msg = buildDegradationAlertEmail({
      portalTitle: cfg.portalTitle || "Magpie 团队管理",
      portalUrl: this._portalLink(cfg),
      source: "fingerprint",
      eventType: "degraded",
      modelId: "example/test-model",
      expected: "test-model",
      prediction: "test-model-lite (演练测试)",
      probability: 0.94,
      accountLabel: "demo-account-1",
      triggeredAccounts: ["demo-account-1"],
      accountPool: [
        { account: "demo-account-1", isBad: true, status: "suspect", prediction: "test-model-lite", probability: 0.94, checkedAtMs: now },
        { account: "demo-account-2", isBad: false, status: "match", prediction: "test-model", probability: 0.99, checkedAtMs: now },
      ],
      poolBadCount: 1,
      poolTotalCount: 2,
      checkedAtMs: now,
      errorText: "这是一封多账号告警通路测试邮件，并非真实模型降级。",
      includeAccountDetails: true,
    });
    const ok = await this._sendAndLog({
      cfg,
      to: target,
      role: "admin",
      source: "test",
      eventType: "test",
      modelId: "example/test-model",
      accountLabel: "demo-account-1",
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
    const pelSched = mon.pelicanSchedule || {};
    const snapshot = this.hub.getAdminHealthSnapshot();
    const fpHealth = await this.fpClient.checkHealth();
    let fpCatalog = { models: [], accounts: [] };
    if (fpHealth.reachable) {
      try {
        fpCatalog = await this.fpClient.listModels();
      } catch { /* ignore */ }
    }
    let pelicanCatalogModels = [];
    try {
      pelicanCatalogModels = await this.pelicanRunner.listAvailableModels();
    } catch { /* ignore */ }

    const lastRunAt = Number(this.core.db.getMonitorMeta("last_scheduled_fp_at") || 0);
    const intervalMs = Math.max(1, Number(sched.intervalHours || 6)) * 3600_000;
    const nextRunAt = sched.enabled && (sched.models || []).length > 0
      ? (lastRunAt ? lastRunAt + intervalMs : Date.now() + 60_000)
      : null;

    const lastPelRunAt = Number(this.core.db.getMonitorMeta("last_scheduled_pelican_at") || 0);
    const pelIntervalMs = Math.max(1, Number(pelSched.intervalHours || 6)) * 3600_000;
    const nextPelRunAt = pelSched.enabled && (pelSched.models || []).length > 0
      ? (lastPelRunAt ? lastPelRunAt + pelIntervalMs : Date.now() + 60_000)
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
      pelicanCatalogModels,
      scheduleRuntime: {
        enabled: Boolean(sched.enabled),
        lastRunAt: lastRunAt || null,
        lastJobId: this.core.db.getMonitorMeta("last_scheduled_fp_job_id") || "",
        lastError: this.core.db.getMonitorMeta("last_scheduled_fp_error") || "",
        nextRunAt,
        providersOff: (sched.models || []).length > 0 && this._checkableModels(sched.models).length === 0,
      },
      pelicanScheduleRuntime: {
        enabled: Boolean(pelSched.enabled),
        perAccount: pelSched.perAccount !== false,
        running: this.pelicanRunner.isRunning,
        currentBatch: this.pelicanRunner.currentBatch,
        lastRunAt: lastPelRunAt || null,
        lastBatchId: this.core.db.getMonitorMeta("last_scheduled_pelican_batch_id") || "",
        lastError: this.core.db.getMonitorMeta("last_scheduled_pelican_error") || "",
        nextRunAt: nextPelRunAt,
        providersOff: (pelSched.models || []).length > 0 && this._checkableModels(pelSched.models).length === 0,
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
        activeAccountCount: p.activeAccountCount,
        activeAccounts: (p.activeAccounts || []).map((r) => ({
          runId: r.runId,
          account: r._rawAccount || r.account || null,
          status: r.status,
          error: r.error || null,
          durationMs: r.durationMs ?? null,
          checkedAt: r.endedAt || r.startedAt || null,
          versionId: r.versionId || null,
          artworkTitle: r.artworkTitle || null,
        })),
        accountsSummary: p.accountsSummary || [],
        hasArtwork: Boolean(p.hasArtwork),
        artworkTitle: p.artworkTitle,
        latestVersionId: p.latestVersionId || null,
        versions: (p.versions || []).map((v) => ({
          id: v.id,
          account: v._rawAccount || v.account || null,
          accountActive: v.accountActive,
          kind: v.kind,
          title: v.title,
          savedAt: v.savedAt,
          checkedAt: v.checkedAt,
          durationMs: v.durationMs,
          source: v.source,
          size: v.size,
          isLatest: v.isLatest,
        })),
        versionCount: (p.versions || []).length,
        totalHistory: p.totalHistory || (p.history || []).length,
        schedule: pelSched.enabled
          ? { ...(p.schedule || {}), enabled: true, mode: "builtin", perAccount: pelSched.perAccount !== false, nextRunAt: nextPelRunAt }
          : p.schedule,
        history: (p.history || []).slice(0, 40).map((r) => ({
          runId: r.runId,
          batchId: r.batchId || null,
          account: r._rawAccount || r.account || null,
          accountActive: r.accountActive,
          status: r.status,
          error: r.error || null,
          startedAt: r.startedAt,
          endedAt: r.endedAt,
          durationMs: r.durationMs ?? null,
          source: r.source,
          api: r.api || null,
          versionId: r.versionId || null,
          artworkTitle: r.artworkTitle || null,
          artworkKind: r.artworkKind || null,
          artworkSize: r.artworkSize || 0,
          runner: r.runner || null,
        })),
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
          notifySwitch: Boolean(s.notify_switch),
          updatedAt: s.updated_at,
        };
      }),
      recentAlerts,
    };
  }
}
