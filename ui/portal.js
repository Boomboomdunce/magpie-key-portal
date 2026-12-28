(() => {
  "use strict";

  const state = {
    pub: null,
    session: null,
    revealedSecret: "",
    revealedKeyName: "",
    cooldownTimer: null,
    cooldownLeft: 0,
  };

  const $ = (id) => document.getElementById(id);

  function esc(str) {
    return String(str ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  }

  function spendCost(bucket) {
    if (bucket && typeof bucket === "object") return Number(bucket.cost || 0);
    return Number(bucket || 0);
  }

  function fmtUsd(v) {
    const n = spendCost(v);
    if (!Number.isFinite(n) || n <= 0) return "$0";
    return n < 0.01 ? "<$0.01" : `$${n.toFixed(2)}`;
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        showToast("已复制到剪贴板");
        return true;
      }
    } catch { /* fallback */ }
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      showToast("已复制到剪贴板");
      return true;
    } catch {
      showToast("复制失败，请手动选中复制");
      return false;
    }
  }

  function confirmModal(title, message, confirmLabel = "确认", danger = false) {
    return new Promise((resolve) => {
      $("modal-title").textContent = title;
      $("modal-body").innerHTML = `<p style="margin:0;">${esc(message)}</p>`;
      const act = $("modal-actions");
      act.innerHTML = "";
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.className = "btn btn-secondary btn-sm";
      cancel.textContent = "取消";
      cancel.addEventListener("click", () => { $("modal-backdrop").hidden = true; resolve(false); });
      const ok = document.createElement("button");
      ok.type = "button";
      ok.className = `btn ${danger ? "btn-danger" : "btn-primary"} btn-sm`;
      ok.textContent = confirmLabel;
      ok.addEventListener("click", () => { $("modal-backdrop").hidden = true; resolve(true); });
      act.append(cancel, ok);
      $("modal-backdrop").hidden = false;
    });
  }

  async function api(method, path, body) {
    const opts = {
      method,
      credentials: "same-origin",
      headers: { Accept: "application/json" },
    };
    if (method !== "GET") {
      opts.headers["X-Portal-Action"] = "1";
    }
    if (body !== undefined) {
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(path, opts);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  function applyTheme(mode) {
    document.documentElement.dataset.theme = mode;
    $("btn-theme").textContent = mode === "dark" ? "浅色" : "深色";
    try { localStorage.setItem("magpieKeyPortal.portalTheme", mode); } catch { /* ignore */ }
  }

  function initTheme() {
    let saved = "";
    try { saved = localStorage.getItem("magpieKeyPortal.portalTheme") || ""; } catch { /* ignore */ }
    const dark = window.matchMedia?.("(prefers-color-scheme: dark)")?.matches;
    applyTheme(saved || (dark ? "dark" : "light"));
  }

  function startCooldown(sec) {
    clearInterval(state.cooldownTimer);
    state.cooldownLeft = Math.max(1, Number(sec) || 60);
    const btn = $("btn-send-code");
    const tick = () => {
      if (state.cooldownLeft <= 0) {
        clearInterval(state.cooldownTimer);
        btn.disabled = false;
        btn.textContent = "获取验证码";
      } else {
        btn.disabled = true;
        btn.textContent = `${state.cooldownLeft}s 后重发`;
        state.cooldownLeft--;
      }
    };
    tick();
    state.cooldownTimer = setInterval(tick, 1000);
  }

  function renderPublicConfig(pub) {
    document.title = pub.portalTitle || "Magpie 团队密钥门户";
    $("nav-title").textContent = pub.portalTitle || "Magpie 团队密钥门户";
    $("hero-title").textContent = pub.portalTitle || "Magpie 团队密钥门户";
    $("hero-sub").textContent = pub.portalSubtitle || "";

    if (pub.hubPublicUrl) {
      $("nav-hub-link").href = pub.hubPublicUrl;
      $("nav-hub-link").hidden = false;
      $("guide-hub-btn").href = pub.hubPublicUrl;
      $("guide-hub-row").hidden = false;
    } else {
      $("nav-hub-link").hidden = true;
      $("guide-hub-row").hidden = true;
    }

    if (pub.gatewayPublicUrl) {
      $("guide-gw-url").textContent = pub.gatewayPublicUrl;
      $("guide-v1-url").textContent = `${pub.gatewayPublicUrl.replace(/\/+$/, "")}/v1`;
    }

    const alertEl = $("portal-alert");
    if (!pub.groupReady && pub.groupIssue) {
      alertEl.textContent = `当前暂不可领取新 Key：${pub.groupIssue}`;
      alertEl.hidden = false;
    } else {
      alertEl.hidden = true;
    }

    const domainHint = $("domain-hint");
    const extApproval = pub.externalEmailMode === "approval";
    if (extApproval) {
      $("login-email-label").textContent = "邮箱地址";
      $("login-email").placeholder = "企业邮箱或外部邮箱";
      if (pub.allowedDomains?.length) {
        domainHint.innerHTML = `<div>企业邮箱 <strong>${esc(pub.allowedDomains.map((d) => `@${d}`).join(" / "))}</strong> 与飞书免审直通；其他外部邮箱验证后将进入<strong>人工审批</strong>${pub.rejectPlusAlias ? "（不支持含 + 别名）" : ""}</div>`;
      } else {
        domainHint.innerHTML = `<div>外部邮箱验证后将进入<strong>管理员审批</strong>，通过后可领取网关 Key${pub.rejectPlusAlias ? "（不支持含 + 别名）" : ""}</div>`;
      }
      domainHint.hidden = false;
    } else if (pub.allowedDomains?.length) {
      $("login-email-label").textContent = "公司邮箱地址";
      $("login-email").placeholder = `name@${pub.allowedDomains[0]}`;
      domainHint.innerHTML = `<div>仅支持企业邮箱：<strong>${esc(pub.allowedDomains.map((d) => `@${d}`).join(" / "))}</strong>${pub.rejectPlusAlias ? "（不支持含 + 别名）" : ""}</div>`;
      domainHint.hidden = false;
    } else {
      domainHint.hidden = true;
    }

    $("feishu-box").hidden = !pub.feishuEnabled;
    $("email-box").hidden = !pub.emailEnabled;
    $("channel-divider").hidden = !(pub.feishuEnabled && pub.emailEnabled);
    $("no-channels-box").hidden = Boolean(pub.feishuEnabled || pub.emailEnabled);
  }

  function renderTemplateSummary() {
    const box = $("template-preview");
    const tpl = state.pub?.templateSummary;
    if (!tpl) { box.hidden = true; return; }
    const modelsDesc = tpl.models?.length ? `${tpl.models.length} 组模型规则` : "全部模型";
    const limDesc = tpl.limit
      ? `${tpl.limit.period}${tpl.limit.cost ? ` $${tpl.limit.cost}` : ""}${tpl.limit.tokens ? ` ${tpl.limit.tokens} tok` : ""}`
      : "无固定上限";
    box.innerHTML = `
      <div class="info-item">
        <div class="info-item-label">默认权限分组</div>
        <div class="info-item-val">${esc(tpl.name)}</div>
      </div>
      <div class="info-item">
        <div class="info-item-label">可用模型范围</div>
        <div class="info-item-val">${esc(modelsDesc)}</div>
      </div>
      <div class="info-item">
        <div class="info-item-label">预算上限 / 额度查询</div>
        <div class="info-item-val">${esc(limDesc)} · ${tpl.quotas ? "可查额度" : "不查额度"}</div>
      </div>
    `;
    box.hidden = false;
  }

  function renderSession() {
    const sess = state.session;
    const loggedIn = Boolean(sess?.authenticated);
    $("btn-logout").hidden = !loggedIn;
    $("view-login").hidden = loggedIn;
    $("view-dashboard").hidden = !loggedIn;
    if (!loggedIn) return;

    const u = sess.user;
    const m = sess.member;
    $("user-greeting").textContent = `你好，${u.displayName || u.email || "成员"}`;
    $("user-email").textContent = u.email || u.identityKey;
    const userBadges = (u.authMethods || []).map((c) => {
      if (c === "email") return `<span class="badge badge-accent">邮箱已验证</span>`;
      if (c === "feishu") return `<span class="badge badge-success">飞书已绑定</span>`;
      if (c === "admin_bind") return `<span class="badge badge-neutral">管理员关联</span>`;
      return `<span class="badge badge-neutral">${esc(c)}</span>`;
    });
    if (u.isExternal || m?.isExternal) {
      userBadges.unshift(`<span class="badge badge-warning">外部邮箱</span>`);
    }
    $("user-badges").innerHTML = userBadges.join("");

    // Reveal panel if fresh secret exists
    if (state.revealedSecret) {
      $("revealed-secret-title").textContent = state.revealedKeyName
        ? `请立即复制保存「${state.revealedKeyName}」的完整密钥！`
        : "请立即复制保存完整密钥！";
      $("revealed-secret").textContent = state.revealedSecret;
      $("secret-reveal").hidden = false;
    } else {
      $("secret-reveal").hidden = true;
    }

    $("state-unclaimed").hidden = true;
    $("state-pending").hidden = true;
    $("state-blocked").hidden = true;
    $("state-active").hidden = true;
    $("guide-card").hidden = true;

    const st = m?.status || "unclaimed";
    if (st === "disabled" || st === "resigned" || st === "rejected") {
      const msg =
        st === "resigned"
          ? "您的账号在飞书通讯录中处于离职/冻结状态，关联密钥已停用。"
          : st === "rejected"
            ? "您的密钥领取申请未通过审批，请联系团队管理员。"
            : "您的账号及名下网关 Key 当前已被管理员停用，如需恢复请联系团队管理员。";
      $("blocked-banner").textContent = msg;
      $("state-blocked").hidden = false;
      return;
    }

    if (st === "pending_approval") {
      $("state-pending").hidden = false;
      return;
    }

    const keys = Array.isArray(m?.keys) ? m.keys : [];
    const liveKeys = keys.filter((k) => k.existsInMagpie);

    if (liveKeys.length === 0) {
      const needsApproval = Boolean(m?.needsApproval ?? state.pub?.approvalRequired);
      const extHint = $("external-approval-hint");
      if (needsApproval) {
        extHint.textContent = m?.isExternal
          ? "您的邮箱属于外部域名，点击下方按钮提交申请后，由管理员选择权限分组并批准后即可领取。"
          : "当前已开启人工审批，提交申请并经管理员批准后即可领取网关 Key。";
        extHint.hidden = false;
      } else {
        extHint.hidden = true;
      }
      renderTemplateSummary();
      $("claim-label-field").hidden = needsApproval;
      $("claim-desc").textContent = m?.approvedGroup
        ? `您的申请已获批准，将自动加入分组「${m.approvedGroup}」（最多可创建 ${m.maxKeys || 1} 把 Key）。`
        : `领取后自动继承分配的团队分组权限（当前个人上限 ${m?.maxKeys || state.pub?.defaultMaxKeysPerMember || 1} 把 Key）。`;
      $("btn-claim").textContent = needsApproval ? "提交领取申请" : "立即领取我的网关 Key";
      $("btn-claim").disabled = !state.pub?.groupReady && !needsApproval && !m?.approvedGroup;
      $("state-unclaimed").hidden = false;
      return;
    }

    // Active keys list view (1:N)
    const maxKeys = Number(m?.maxKeys || state.pub?.defaultMaxKeysPerMember || 1);
    $("keys-heading").textContent = `我的网关 Key（${liveKeys.length}）`;
    $("keys-quota-text").textContent = `配额 ${liveKeys.length} / ${maxKeys}`;
    $("all-off-banner").hidden = !Boolean(m?.disabled);

    const listEl = $("keys-list");
    listEl.innerHTML = "";
    for (const k of keys) {
      const card = document.createElement("div");
      card.className = "key-card";
      const sp = k.live?.spend;
      const spendText = sp ? `${fmtUsd(sp.today ?? sp.day)} / ${fmtUsd(sp.month)}` : "—";
      const statusHtml = !k.existsInMagpie
        ? `<span class="badge badge-warning">已删除</span>`
        : k.off
          ? `<span class="badge badge-danger">已停用</span>`
          : `<span class="badge badge-success">运行中</span>`;
      const canRotate = state.pub?.allowSelfRotate !== false && k.existsInMagpie && !k.off;

      card.innerHTML = `
        <div class="key-card-head">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <span class="key-card-title">${esc(k.keyName || k.keyId)}</span>
            ${k.label ? `<span class="badge badge-neutral">${esc(k.label)}</span>` : ""}
            ${statusHtml}
            <span class="badge badge-accent">${esc(k.keyGroup || "默认")}</span>
          </div>
          ${canRotate ? `<button type="button" class="btn btn-secondary btn-xs" data-rotate-id="${esc(k.keyId)}">重新生成 Key</button>` : ""}
        </div>
        <div class="key-card-meta">
          <span class="mono">${esc(k.keyMasked || k.keyId)}</span>
          <span>今日 / 本月：<strong class="mono">${esc(spendText)}</strong></span>
        </div>
      `;

      card.querySelector("[data-rotate-id]")?.addEventListener("click", async () => {
        await handleRotateKey(k);
      });
      listEl.appendChild(card);
    }

    const canCreateMore = Boolean(m?.canCreateMore) && Boolean(state.pub?.groupReady || m?.approvedGroup);
    $("add-key-box").hidden = !canCreateMore;
    const fullHint = $("quota-full-hint");
    if (!canCreateMore && liveKeys.length >= maxKeys) {
      fullHint.textContent = maxKeys > 1
        ? `已达个人网关 Key 上限（${liveKeys.length}/${maxKeys}），如需更多请联系管理员调高配额。`
        : "如需额外网关 Key（如区分设备或项目），请联系管理员为您调高个人 Key 配额。";
      fullHint.hidden = false;
    } else {
      fullHint.hidden = true;
    }

    $("state-active").hidden = false;
    $("guide-card").hidden = !state.pub?.gatewayPublicUrl;
  }

  async function handleRotateKey(k) {
    const ok = await confirmModal(
      `重新生成「${k.keyName || k.keyId}」`,
      "重新生成后，这把 Key 的旧密钥将立即失效，其他 Key 不受影响。您需要在客户端中替换为新密钥，确定继续？",
      "确认重置",
      true,
    );
    if (!ok) return;
    const errEl = $("dash-error");
    errEl.hidden = true;
    try {
      const r = await api("POST", "api/key/rotate", { keyId: k.keyId });
      state.session = r.state;
      state.revealedSecret = r.secret || "";
      state.revealedKeyName = r.key?.name || k.keyName || "";
      renderSession();
      showToast("已生成新密钥，旧密钥已失效");
    } catch (err) {
      errEl.textContent = err.message;
      errEl.hidden = false;
    }
  }

  async function boot() {
    try {
      const [pub, sess] = await Promise.all([
        api("GET", "api/public-config"),
        api("GET", "api/session"),
      ]);
      state.pub = pub;
      state.session = sess;
      renderPublicConfig(pub);
      renderSession();
    } catch (err) {
      $("portal-alert").textContent = `加载门户失败：${err.message}`;
      $("portal-alert").hidden = false;
    }
  }

  function bindEvents() {
    $("btn-theme").addEventListener("click", () => {
      applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
    });

    $("btn-feishu-login").addEventListener("click", () => {
      location.href = "api/feishu/start";
    });

    $("btn-send-code").addEventListener("click", async () => {
      const errEl = $("login-error");
      const hintEl = $("send-hint");
      errEl.hidden = true;
      const email = $("login-email").value.trim();
      if (!email) { errEl.textContent = "请输入公司邮箱地址"; errEl.hidden = false; return; }
      $("btn-send-code").disabled = true;
      hintEl.textContent = "正在发送验证码…";
      try {
        const r = await api("POST", "api/email/send-code", { email });
        hintEl.textContent = `验证码已发送至 ${r.email}，${Math.round((r.ttlSec || 600) / 60)} 分钟内有效。`;
        startCooldown(r.cooldownSec || 60);
        $("login-code").focus();
      } catch (err) {
        $("btn-send-code").disabled = false;
        hintEl.textContent = "";
        errEl.textContent = err.message;
        errEl.hidden = false;
      }
    });

    const doVerify = async () => {
      const errEl = $("login-error");
      errEl.hidden = true;
      const email = $("login-email").value.trim();
      const code = $("login-code").value.trim();
      if (!email || !code) {
        errEl.textContent = "请输入公司邮箱与 6 位验证码";
        errEl.hidden = false;
        return;
      }
      $("btn-verify-code").disabled = true;
      try {
        state.session = await api("POST", "api/email/verify", { email, code });
        $("login-code").value = "";
        renderSession();
      } catch (err) {
        errEl.textContent = err.message;
        errEl.hidden = false;
      } finally {
        $("btn-verify-code").disabled = false;
      }
    };

    $("btn-verify-code").addEventListener("click", doVerify);
    $("login-code").addEventListener("keydown", (e) => {
      if (e.key === "Enter") doVerify();
    });

    $("btn-claim").addEventListener("click", async () => {
      const errEl = $("dash-error");
      errEl.hidden = true;
      $("btn-claim").disabled = true;
      try {
        const label = $("claim-label")?.value?.trim() || "";
        const r = await api("POST", "api/key/claim", { label });
        state.session = r.state;
        if (r.secret) {
          state.revealedSecret = r.secret;
          state.revealedKeyName = r.key?.name || "";
          if ($("claim-label")) $("claim-label").value = "";
          showToast("网关 Key 领取成功，请立即复制保存！");
        } else if (r.pendingApproval) {
          showToast("申请已提交，请等待管理员审批");
        }
        renderSession();
      } catch (err) {
        errEl.textContent = err.message;
        errEl.hidden = false;
      } finally {
        $("btn-claim").disabled = false;
      }
    });

    const handleAddExtraKey = async () => {
      const errEl = $("dash-error");
      errEl.hidden = true;
      $("btn-add-key").disabled = true;
      try {
        const label = $("new-key-label")?.value?.trim() || "";
        const r = await api("POST", "api/key/claim", { label });
        state.session = r.state;
        if (r.secret) {
          state.revealedSecret = r.secret;
          state.revealedKeyName = r.key?.name || "";
          if ($("new-key-label")) $("new-key-label").value = "";
          showToast("新网关 Key 已创建，请立即复制保存！");
        }
        renderSession();
      } catch (err) {
        errEl.textContent = err.message;
        errEl.hidden = false;
      } finally {
        $("btn-add-key").disabled = false;
      }
    };
    $("btn-add-key").addEventListener("click", handleAddExtraKey);
    $("new-key-label").addEventListener("keydown", (e) => {
      if (e.key === "Enter") handleAddExtraKey();
    });

    $("btn-copy-secret").addEventListener("click", () => copyText(state.revealedSecret));
    $("btn-dismiss-secret").addEventListener("click", () => {
      state.revealedSecret = "";
      state.revealedKeyName = "";
      renderSession();
    });

    $("btn-copy-gw").addEventListener("click", () => copyText($("guide-gw-url").textContent));
    $("btn-copy-v1").addEventListener("click", () => copyText($("guide-v1-url").textContent));

    const refreshSession = async () => {
      try {
        state.session = await api("GET", "api/session");
        renderSession();
        showToast("状态已刷新");
      } catch (err) {
        showToast(err.message);
      }
    };
    $("btn-refresh-status").addEventListener("click", refreshSession);
    $("btn-refresh-active").addEventListener("click", refreshSession);

    $("btn-logout").addEventListener("click", async () => {
      try {
        await api("POST", "api/logout", {});
      } catch { /* ignore */ }
      state.session = { authenticated: false };
      state.revealedSecret = "";
      state.revealedKeyName = "";
      renderSession();
    });
  }

  initTheme();
  bindEvents();
  boot();
})();
