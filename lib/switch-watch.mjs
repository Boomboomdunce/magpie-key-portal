import { escapeHtml, fmtIso, renderAlertEmail } from "./alert-email.mjs";
import { keyAllowsAccountCard, keyAllowsModel } from "./hub-service.mjs";

const STATE_KEY = "switch_state";

/**
 * How long a switch has to stand before it is told: several flipped in a row make one email, one flipped back makes
 * none. Under a minute, so that at the default poll interval the next poll is past it.
 */
export const SWITCH_SETTLE_MS = 50_000;

const MAX_LISTED_MODELS = 20;

/** Accounts known on only one side (added, signed out, or not told while the provider was off) were not switched. */
function sameSwitches(a, b) {
  return a.off === b.off && Object.keys(a.accounts).every((id) => !(id in b.accounts) || a.accounts[id] === b.accounts[id]);
}

/** Notices providers, and the accounts and keys behind them, being turned off or on in Magpie. */
export class SwitchWatcher {
  constructor({ db, hub }) {
    this.db = db;
    this.hub = hub;
    /** Whether a change is waiting to settle, and so worth another look soon. */
    this.settling = false;
  }

  _load() {
    try {
      return JSON.parse(this.db.getMonitorMeta(STATE_KEY)) || {};
    } catch {
      return {};
    }
  }

  /**
   * The changes that have settled since the last ones told. A provider seen for the first time is only remembered.
   * commit saves what was seen, the changes returned as told: until it is called, they are returned again.
   */
  async detect(now = Date.now()) {
    this.settling = false;
    const current = await this.hub.loadSwitches(now);
    if (!current) return { changes: [], commit() {} };

    const state = this._load();
    const changes = [];
    // One missing now (its plugin is restarting) is left as it was
    for (const provider of current.providers) {
      const kept = state[provider.id];
      const accounts = {};
      for (const a of provider.accounts) {
        // While a provider is off Magpie says its accounts are too: theirs are kept as they were before
        const on = provider.off ? kept?.seen.accounts[a.id] : a.on;
        if (on !== undefined) accounts[a.id] = on;
      }
      const seen = { off: provider.off, accounts };
      const entry = (state[provider.id] = kept || { told: seen, seen, since: now, models: [] });
      // Off, its models are listed no more: the email names those it had
      const serving = !seen.off && (provider.accounts.length === 0 || Object.values(accounts).includes(true));
      if (serving && provider.models.length > 0) entry.models = provider.models;

      if (!sameSwitches(entry.seen, seen)) entry.since = now;
      entry.seen = seen;
      if (!sameSwitches(entry.told, seen)) {
        if (now - entry.since < SWITCH_SETTLE_MS) {
          this.settling = true;
          continue;
        }
        changes.push({ provider, from: entry.told, to: seen, at: entry.since, models: entry.models, listed: current.listed });
      }
      entry.told = seen;
    }
    return { changes, commit: () => this.db.setMonitorMeta(STATE_KEY, JSON.stringify(state), now) };
  }
}

/**
 * What a change means to a member, by the keys they hold and the models they watch (none: all): "stopped" when they
 * can use the provider no more, "resumed" when they can again, "accounts" when it goes on with fewer or more accounts.
 * Null when it changes nothing for them. alerting are the alert states active now.
 */
export function switchEffect(change, { keys, accountGroups, aliases, watched, alerting }) {
  const { provider, from, to, listed } = change;
  const models = change.models.filter(
    (id) => (watched.length === 0 || watched.includes(id)) && keys.some((k) => keyAllowsModel(k, id, accountGroups)),
  );
  if (models.length === 0) return null;
  const serving = keys.filter((k) => models.some((id) => keyAllowsModel(k, id, accountGroups)));
  const mine = provider.accounts.filter((a) =>
    serving.some((k) =>
      keyAllowsAccountCard({ ...k, quotas: true }, { provider: provider.id, id: a.id, user: a.user }, accountGroups, aliases),
    ),
  );

  const onIn = (s) => mine.filter((a) => s.accounts[a.id] !== false);
  const usable = (s) => !s.off && (provider.accounts.length === 0 || onIn(s).length > 0);
  const turned = (on) => mine.filter((a) => from.accounts[a.id] === !on && to.accounts[a.id] === on);
  const turnedOff = turned(false);
  const turnedOn = turned(true);

  let kind;
  if (usable(from) !== usable(to)) kind = usable(to) ? "resumed" : "stopped";
  else if (usable(to) && turnedOff.length + turnedOn.length > 0) kind = "accounts";
  else return null;

  // A routing group with other providers in it goes on without this one
  const isServed = (id) => (id.startsWith(`${provider.id}/`) ? usable(to) : listed.has(id));
  const served = models.filter(isServed);
  const gone = models.filter((id) => !isServed(id));
  if (kind === "stopped" && gone.length === 0) return null;

  const alerts = alerting.filter((s) => models.includes(s.model_id));
  const isAlerting = (a) => alerts.some((s) => s.account_label && (s.account_label === a.user || s.account_label === a.id));
  return {
    kind,
    served,
    gone,
    offCount: turnedOff.length,
    onCount: turnedOn.length,
    activeCount: onIn(to).length,
    totalCount: mine.length,
    alertingOff: turnedOff.filter(isAlerting).length,
    alertingActive: onIn(to).filter(isAlerting).length,
    alertingGone: gone.filter((id) => alerts.some((s) => s.model_id === id)),
  };
}

function listModels(ids) {
  const shown = ids.slice(0, MAX_LISTED_MODELS).join("、");
  return ids.length > MAX_LISTED_MODELS ? `${shown} 等 ${ids.length} 个` : shown;
}

/** Accounts are counted, never named: members aren't told whose they are. */
export function buildSwitchEmail({ portalTitle, portalUrl, change, effect }) {
  const name = change.provider.name.replace(/[\x00-\x1f\x7f]+/g, " ").trim() || change.provider.id;
  const { kind, offCount, onCount } = effect;
  const flipped = [offCount > 0 ? `停用 ${offCount} 个` : "", onCount > 0 ? `重新启用 ${onCount} 个` : ""].filter(Boolean).join("、");

  let tag;
  let accent;
  if (kind === "stopped") [tag, accent] = ["已暂停使用", "#d97706"];
  else if (kind === "resumed") [tag, accent] = ["已恢复使用", "#16a34a"];
  else [tag, accent] = [`已${flipped}账号${offCount > 0 ? "，仍可正常使用" : ""}`, "#2563eb"];

  const rows = [["当前状态", tag], ["供应商", name]];
  if (kind === "stopped") {
    rows.push(["暂不可用的模型", listModels(effect.gone)]);
    if (effect.served.length > 0) rows.push(["不受影响的模型", `${listModels(effect.served)}（由其他供应商继续提供）`]);
  } else {
    rows.push([kind === "resumed" ? "已恢复的模型" : "相关模型", listModels(effect.served)]);
    if (effect.totalCount > 1) rows.push(["启用中的账号", `${effect.activeCount} / ${effect.totalCount}`]);
  }
  const checks = [
    effect.alertingGone.length > 0 ? `停用前检测异常：${listModels(effect.alertingGone)}` : "",
    kind === "accounts" && effect.alertingOff > 0 ? `停用的账号中有 ${effect.alertingOff} 个最近检测异常` : "",
    kind !== "stopped" && effect.alertingActive > 0 ? `启用中的账号仍有 ${effect.alertingActive} 个最近检测异常` : "",
  ].filter(Boolean);
  if (checks.length > 0) rows.push(["检测情况", checks.join("；")]);
  if (kind === "stopped" && change.provider.offUntil) rows.push(["预计恢复", fmtIso(change.provider.offUntil)]);
  rows.push(["检测时间", fmtIso(change.at)]);

  const advice = kind === "stopped" ? "请先改用其他可用模型，恢复后会再发邮件通知您。" : "";
  return {
    subject: `[${portalTitle}] ${name}：${tag}`,
    text: [
      `${portalTitle} — 供应商与账号变更通知`,
      ...rows.map(([k, v]) => `${k}：${v}`),
      ...(advice ? ["", advice] : []),
      ...(portalUrl ? ["", `查看详情：${portalUrl}`] : []),
    ].join("\n"),
    html: renderAlertEmail({
      portalTitle,
      portalUrl,
      accent,
      heading: `${name}：${tag}`,
      rows: rows.map(([k, v]) => [k, escapeHtml(v)]),
      extraHtml: advice ? `<p style="margin:0 0 14px;font-size:13.5px;color:#334155;">${escapeHtml(advice)}</p>` : "",
    }),
  };
}
