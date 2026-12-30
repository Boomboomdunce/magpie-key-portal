(() => {
  "use strict";

  const state = {
    overview: null,
    magpieKeys: [],
    magpieGroups: [],
    accountGroups: [],
    modelsCatalog: null,
    members: [],
    audits: [],
    monitor: null,
    selectedModels: new Set(),
    selectedAccounts: new Set(),
    selectedSchedModels: new Set(),
    selectedPelicanModels: new Set(),
    activeTab: "overview",
  };

  const $ = (id) => document.getElementById(id);

  function esc(str) {
    return String(str ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  }

  function fmtTime(ms) {
    if (!ms) return "—";
    try {
      const d = new Date(Number(ms));
      const pad = (n) => String(n).padStart(2, "0");
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    } catch {
      return "—";
    }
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
    } catch { /* fallback below */ }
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

  // Sandbox-safe in-page modal
  function showModal({ title, html, actions, wide = false }) {
    $("modal-card")?.classList.toggle("modal-wide", Boolean(wide));
    $("modal-title").textContent = title;
    $("modal-body").innerHTML = html;
    const act = $("modal-actions");
    act.innerHTML = "";
    for (const a of actions) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `btn ${a.cls || "btn-secondary"} btn-sm`;
      btn.textContent = a.label;
      btn.addEventListener("click", () => {
        $("modal-backdrop").hidden = true;
        $("modal-card")?.classList.remove("modal-wide");
        a.onClick?.();
      });
      act.appendChild(btn);
    }
    $("modal-backdrop").hidden = false;
  }

  function fmtDur(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return "—";
    if (n < 1000) return `${Math.round(n)}ms`;
    if (n < 60_000) return `${(n / 1000).toFixed(1)}s`;
    return `${Math.floor(n / 60_000)}m ${Math.round((n % 60_000) / 1000)}s`;
  }

  function openAdminFpHistoryModal(f) {
    const history = Array.isArray(f.history) ? f.history : [];
    const accStats = Array.isArray(f.accountsSummary) ? f.accountsSummary : [];
    let filterKey = "__all__";

    const buildHtml = () => {
      const filtered = filterKey === "__all__"
        ? history
        : history.filter((r) => (r.account || "__default__") === filterKey);
      const pills = accStats.length > 1
        ? `<div class="acc-stat-grid">
            <button type="button" class="acc-stat-pill${filterKey === "__all__" ? " active" : ""}" data-af="__all__">全部 (${history.length})</button>
            ${accStats.map((a) => `
              <button type="button" class="acc-stat-pill${filterKey === a.key ? " active" : ""}" data-af="${esc(a.key)}">
                <span class="mono">${esc(a.account || "默认路由")}</span>
                ${a.accountActive === true ? `<span class="badge badge-success">启用</span>` : a.accountActive === false ? `<span class="badge badge-warning">已停</span>` : ""}
                <span class="muted-xs mono">${a.matchCount}正/${a.suspectCount}降</span>
              </button>
            `).join("")}
          </div>`
        : "";

      const cards = filtered.length
        ? filtered.map((r, idx) => {
            const prob = typeof r.probability === "number" ? ` ${(r.probability * 100).toFixed(1)}%` : "";
            const score = typeof r.score === "number" ? ` · score ${r.score.toFixed(3)}` : "";
            const cands = (r.candidates || []).map((c, ci) => {
              const pct = typeof c.probability === "number" ? Math.max(0, Math.min(100, c.probability * 100)) : 0;
              const isExp = r.expected && String(c.model || "").toLowerCase() === String(r.expected).toLowerCase();
              const cls = isExp ? "match" : (ci === 0 && r.verdict === "suspect" ? "suspect" : "");
              return `<div class="cand-row"><span class="mono">${esc(c.displayName || c.model || "—")}${isExp ? " ✓" : ""}</span><div class="cand-bar-track"><div class="cand-bar-fill ${cls}" style="width:${pct.toFixed(1)}%"></div></div><span class="mono muted-xs">${pct.toFixed(1)}%${c.score != null ? ` (${c.score})` : ""}</span></div>`;
            }).join("");
            const samples = (r.samples || []).length
              ? `<div class="table-wrap"><table class="sample-table"><thead><tr><th>#</th><th>状态</th><th>返回模型</th><th>TTFT</th><th>长度</th><th>异常</th></tr></thead><tbody>${(r.samples || []).map((s) => `<tr><td class="mono">${esc(s.index)}</td><td>${esc(s.state || "—")}</td><td class="mono">${esc(s.responseModel || "—")}</td><td class="mono">${s.firstByteMs != null ? fmtDur(s.firstByteMs) : "—"}</td><td class="mono">${s.count != null ? `${s.count}${s.expectedCount != null ? `/${s.expectedCount}` : ""}` : "—"}</td><td style="color:var(--danger);">${esc(s.error || "—")}</td></tr>`).join("")}</tbody></table></div>`
              : "";
            return `
              <details class="hist-run-card"${idx === 0 ? " open" : ""}>
                <summary>
                  <div class="hist-mini-left">
                    ${fpVerdictBadge(r.verdict)}
                    <span class="mono"><strong>${esc(r.prediction || r.error || "—")}</strong>${esc(prob)}${esc(score)}</span>
                    <span class="badge ${r.accountActive === true ? "badge-success" : r.accountActive === false ? "badge-warning" : "badge-neutral"}">${esc(r.account || "默认路由")}</span>
                  </div>
                  <div class="hist-mini-right mono">
                    <span>${esc(fmtDur(r.durationMs))}</span>
                    <span>${fmtTime(Date.parse(r.checkedAt || "") || 0)}</span>
                  </div>
                </summary>
                <div class="hist-run-detail">
                  <div class="muted-xs mono">${esc([r.expected ? `预期：${r.expected}` : "", r.api ? `协议：${r.api}` : "", r.jobId ? `批次：#${r.jobId}` : ""].filter(Boolean).join(" · "))}</div>
                  ${r.error ? `<div class="banner banner-danger" style="margin:0;padding:6px 10px;"><div>${esc(r.error)}</div></div>` : ""}
                  ${cands ? `<div class="cand-list">${cands}</div>` : ""}
                  ${samples}
                </div>
              </details>
            `;
          }).join("")
        : `<div class="muted-sm">暂无历史记录</div>`;
      return `${pills}<div class="hist-modal-scroll">${cards}</div>`;
    };

    const rebind = () => {
      $("modal-body").querySelectorAll("[data-af]").forEach((btn) => {
        btn.addEventListener("click", () => {
          filterKey = btn.dataset.af || "__all__";
          $("modal-body").innerHTML = buildHtml();
          rebind();
        });
      });
    };

    showModal({
      title: `指纹历史详情：${f.model}（共 ${f.totalRuns || history.length} 次）`,
      html: buildHtml(),
      wide: true,
      actions: [{ label: "关闭", cls: "btn-primary", onClick: () => {} }],
    });
    rebind();
  }

  function buildPelicanSrcDoc(kind, code) {
    if (kind === "svg") {
      return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;width:100%;height:100%;display:grid;place-items:center;background:#0d1117;overflow:hidden;}svg{max-width:100%;max-height:100%;}</style></head><body>${code}</body></html>`;
    }
    return code;
  }

  function fmtBytes(n) {
    const v = Number(n || 0);
    if (!Number.isFinite(v) || v <= 0) return "";
    if (v < 1024) return `${v} B`;
    return `${(v / 1024).toFixed(1)} KB`;
  }

  function openAdminPelicanPreviewModal(p, initialVersionId = "") {
    const versions = Array.isArray(p.versions) ? p.versions : [];
    let curIdx = Math.max(0, versions.findIndex((v) => v.id === initialVersionId));
    const verOptionsHtml = versions.length > 1
      ? `<select id="admin-pel-ver-sel">${versions.map((v, idx) => {
          const label = [
            `#${idx + 1}${idx === 0 ? " (最新)" : ""}`,
            v.account || "默认路由",
            fmtTime(v.savedAt || v.checkedAt),
            v.title || "",
          ].filter(Boolean).join(" · ");
          return `<option value="${idx}" ${idx === curIdx ? "selected" : ""}>${esc(label)}</option>`;
        }).join("")}</select>`
      : "";

    showModal({
      title: `鹈鹕动画预览：${p.model?.id || ""}`,
      wide: true,
      html: `
        <div class="pel-toolbar">
          <div class="muted-xs" id="admin-pel-meta">加载中…</div>
          ${verOptionsHtml}
        </div>
        <div class="pelican-frame-wrap">
          <iframe id="admin-pel-iframe" class="pelican-frame" sandbox="allow-scripts" referrerpolicy="no-referrer"></iframe>
        </div>
      `,
      actions: [
        ...(Array.isArray(p.history) && p.history.length
          ? [{ label: `巡检历史 (${p.totalHistory || p.history.length})`, cls: "btn-ghost", onClick: () => setTimeout(() => openAdminPelicanHistoryModal(p), 0) }]
          : []),
        { label: "关闭", cls: "btn-primary", onClick: () => {} },
      ],
    });

    const loadVer = async () => {
      const v = versions[curIdx];
      const vid = v ? v.id : "latest";
      const metaEl = $("admin-pel-meta");
      const iframe = $("admin-pel-iframe");
      if (!metaEl || !iframe) return;
      metaEl.textContent = "正在加载作品…";
      try {
        const qs = `model=${encodeURIComponent(p.model.id)}&version=${encodeURIComponent(vid)}`;
        const art = await api("GET", `api/monitor/pelican-artwork?${qs}`);
        const html = buildPelicanSrcDoc(art.kind, art.code);
        const bytes = new TextEncoder().encode(html);
        let bin = "";
        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        iframe.src = `data:text/html;charset=utf-8;base64,${btoa(bin)}`;
        metaEl.textContent = [
          versions.length ? `版本 ${curIdx + 1}/${versions.length}` : "最新版",
          art.account || "默认路由",
          art.title || "",
          fmtTime(art.savedAt || art.checkedAt),
          art.durationMs ? `耗时 ${fmtDur(art.durationMs)}` : "",
          art.size ? fmtBytes(art.size) : "",
        ].filter(Boolean).join(" · ");
      } catch (err) {
        metaEl.textContent = `加载失败：${err.message}`;
      }
    };

    $("admin-pel-ver-sel")?.addEventListener("change", (e) => {
      curIdx = Number(e.target.value || 0);
      loadVer();
    });
    loadVer();
  }

  function openAdminPelicanHistoryModal(p) {
    const history = Array.isArray(p.history) ? p.history : [];
    const accStats = Array.isArray(p.accountsSummary) ? p.accountsSummary : [];
    let filterKey = "__all__";

    const buildHtml = () => {
      const filtered = filterKey === "__all__"
        ? history
        : history.filter((r) => (r.account || "__default__") === filterKey);
      const pills = accStats.length > 1
        ? `<div class="acc-stat-grid">
            <button type="button" class="acc-stat-pill${filterKey === "__all__" ? " active" : ""}" data-paf="__all__">全部 (${history.length})</button>
            ${accStats.map((a) => `
              <button type="button" class="acc-stat-pill${filterKey === a.key ? " active" : ""}" data-paf="${esc(a.key)}">
                <span class="mono">${esc(a.account || "默认路由")}</span>
                ${a.accountActive === true ? `<span class="badge badge-success">启用</span>` : a.accountActive === false ? `<span class="badge badge-warning">已停</span>` : ""}
                <span class="muted-xs mono">${a.completedCount}正/${a.failedCount}败</span>
              </button>
            `).join("")}
          </div>`
        : "";
      const rows = filtered.length
        ? filtered.map((h) => {
            const ok = h.status === "completed";
            const accBadge = h.account
              ? `<span class="badge ${h.accountActive === true ? "badge-success" : h.accountActive === false ? "badge-warning" : "badge-neutral"}">${esc(h.account)}${h.accountActive === true ? " · 启用" : h.accountActive === false ? " · 已停" : ""}</span>`
              : `<span class="badge badge-neutral">默认路由</span>`;
            const srcBadge = h.source === "scheduled" ? "定时" : h.source ? "手动" : "巡检";
            return `
              <div class="hist-mini-row" style="padding:8px 10px;">
                <div class="hist-mini-left">
                  <span class="badge ${ok ? "badge-success" : "badge-danger"}">${esc(ok ? "正常" : (h.status || "失败"))}</span>
                  ${accBadge}
                  <span class="badge badge-neutral">${esc(srcBadge)}</span>
                  <span style="font-size:12px;">${esc(h.artworkTitle || (ok ? "动画生成成功" : (h.error || "执行失败")))}</span>
                </div>
                <div class="hist-mini-right mono">
                  ${h.durationMs ? `<span>${esc(fmtDur(h.durationMs))}</span>` : ""}
                  <span>${fmtTime(h.endedAt || h.startedAt)}</span>
                  ${h.versionId ? `<button type="button" class="btn btn-secondary btn-xs" data-adm-play="${esc(h.versionId)}">播放该版</button>` : ""}
                </div>
              </div>
            `;
          }).join("")
        : `<div class="muted-sm">暂无巡检历史记录</div>`;
      return `${pills}<div class="hist-modal-scroll">${rows}</div>`;
    };

    const rebind = () => {
      $("modal-body").querySelectorAll("[data-paf]").forEach((btn) => {
        btn.addEventListener("click", () => {
          filterKey = btn.dataset.paf || "__all__";
          $("modal-body").innerHTML = buildHtml();
          rebind();
        });
      });
      $("modal-body").querySelectorAll("[data-adm-play]").forEach((btn) => {
        btn.addEventListener("click", () => openAdminPelicanPreviewModal(p, btn.dataset.admPlay));
      });
    };

    showModal({
      title: `鹈鹕巡检历史：${p.model?.id || ""}（共 ${p.totalHistory || history.length} 次 · ${p.versionCount || 0} 个存档）`,
      html: buildHtml(),
      wide: true,
      actions: [
        ...(p.hasArtwork ? [{ label: "预览最新动画", cls: "btn-secondary", onClick: () => setTimeout(() => openAdminPelicanPreviewModal(p), 0) }] : []),
        { label: "关闭", cls: "btn-primary", onClick: () => {} },
      ],
    });
    rebind();
  }

  function confirmModal(title, message, confirmLabel = "确认", danger = false) {
    return new Promise((resolve) => {
      showModal({
        title,
        html: `<p style="margin:0;">${esc(message)}</p>`,
        actions: [
          { label: "取消", cls: "btn-secondary", onClick: () => resolve(false) },
          { label: confirmLabel, cls: danger ? "btn-danger" : "btn-primary", onClick: () => resolve(true) },
        ],
      });
    });
  }

  function showSecretModal(title, secret, note) {
    showModal({
      title,
      html: `
        <div class="banner banner-warning" style="margin-bottom:10px;">
          <div>${esc(note || "请立即复制保存完整密钥，关闭后将不再显示。")}</div>
        </div>
        <div class="secret-box" id="modal-secret-val">${esc(secret)}</div>
      `,
      actions: [
        { label: "复制密钥", cls: "btn-primary", onClick: () => copyText(secret) },
        { label: "关闭", cls: "btn-secondary", onClick: () => {} },
      ],
    });
  }

  const ADMIN_TOKEN =
    document.querySelector('meta[name="portal-admin-token"]')?.getAttribute("content") || "";

  async function api(method, path, body) {
    const headers = { Accept: "application/json" };
    if (ADMIN_TOKEN) headers["X-Portal-Admin-Token"] = ADMIN_TOKEN;
    const opts = { method, headers };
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

  function parseLines(text) {
    return String(text || "")
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  // Theme handling (sandbox-safe)
  function applyTheme(mode) {
    document.documentElement.dataset.theme = mode;
    $("btn-theme").textContent = mode === "dark" ? "浅色" : "深色";
    try { localStorage.setItem("magpieKeyPortal.theme", mode); } catch { /* sandboxed */ }
  }

  function initTheme() {
    const params = new URLSearchParams(location.search);
    const q = params.get("theme");
    let saved = "";
    try { saved = localStorage.getItem("magpieKeyPortal.theme") || ""; } catch { /* ignore */ }
    const prefersDark = window.matchMedia?.("(prefers-color-scheme: dark)")?.matches;
    applyTheme(q === "dark" || q === "light" ? q : saved || (prefersDark ? "dark" : "light"));
  }

  function switchTab(tab) {
    state.activeTab = tab;
    document.querySelectorAll(".tab-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.tab === tab);
    });
    document.querySelectorAll(".tab-panel").forEach((p) => {
      p.hidden = p.id !== `tab-${tab}`;
    });
    if (tab === "groups") loadGroupsAndModels();
    else if (tab === "members") loadMembers();
    else if (tab === "monitor") loadMonitorStatus();
    else if (tab === "audits") loadAudits();
  }

  // --- Overview & Config ---
  async function loadOverview() {
    try {
      const data = await api("GET", "api/overview");
      state.overview = data;
      renderOverview(data);
    } catch (err) {
      showGlobalBanner(`读取管理概览失败：${err.message}`, "danger");
    }
  }

  function showGlobalBanner(text, tone = "warning") {
    const b = $("global-banner");
    if (!text) { b.hidden = true; return; }
    b.className = `banner banner-${tone}`;
    b.textContent = text;
    b.hidden = false;
  }

  function renderOverview(data) {
    const { config: c, runtime: rt, status: st } = data;

    // KPIs
    $("kpi-magpie").textContent = st.magpieOk ? "已连通" : "未连通";
    $("kpi-magpie").style.color = st.magpieOk ? "var(--success)" : "var(--danger)";
    $("kpi-magpie-sub").textContent = st.magpieOk
      ? `${st.totalMagpieKeys} 把网关 Key · ${st.groupCount} 个分组`
      : (st.magpieError || "请配置 admin=local 网关 Key");

    $("kpi-group").textContent = st.defaultGroupReady ? c.defaultGroup : (c.defaultGroup ? `${c.defaultGroup} (失效)` : "未设置");
    $("kpi-group").style.color = st.defaultGroupReady ? "var(--accent)" : "var(--warning)";
    $("kpi-group-sub").textContent = st.defaultGroupReady
      ? `已有 ${st.defaultGroup.memberCount} 名成员 · ${st.defaultGroup.models.length ? `${st.defaultGroup.models.length} 条模型规则` : "全部模型"}`
      : "未就绪前自助领取将自动安全拦截";

    const chNames = [];
    if (st.emailReady) chNames.push("邮箱");
    if (st.feishuReady) chNames.push("飞书");
    $("kpi-channels").textContent = chNames.length ? chNames.join(" + ") : "均未启用";
    const extNote = c.registration.externalEmailMode === "approval" ? " · 外部邮箱转审批" : "";
    $("kpi-channels-sub").textContent = c.registration.allowedDomains.length
      ? `内部域名：${c.registration.allowedDomains.map((d) => `@${d}`).join(", ")}${extNote}`
      : (extNote ? "未设内部域名（所有邮箱转审批）" : "尚未配置公司邮箱域名白名单");

    const boundKeysCount = Number(st.members.boundKeys || 0);
    $("kpi-members").textContent = `${st.members.total} 人 · ${boundKeysCount} Key`;
    $("kpi-members-sub").textContent = `运行中 ${st.members.active} · 待审批 ${st.members.pendingApproval} · 外部 ${st.members.external || 0} · 停用/离职 ${st.members.disabled + st.members.resigned}`;

    $("tab-count-groups").textContent = String(st.groupCount);
    $("tab-count-members").textContent = String(st.members.total);
    $("tab-count-members").className = st.members.pendingApproval > 0 ? "tab-count warn" : "tab-count";
    const monSt = st.monitor || {};
    const monBad = Number(monSt.suspectCount || 0) + Number(monSt.pelicanFailedCount || 0);
    if ($("tab-count-monitor")) {
      $("tab-count-monitor").textContent = String(monBad);
      $("tab-count-monitor").className = monBad > 0 ? "tab-count warn" : "tab-count";
    }

    // Global warning banner
    const warns = [];
    if (!st.magpieOk) warns.push("Magpie 管理连接未就绪");
    if (!st.defaultGroupReady) warns.push("尚未配置有效的默认注册模板分组");
    if (!st.emailReady && !st.feishuReady) warns.push("邮箱验证码与飞书登录通道均未启用");
    if (st.feishuReady && !(c.feishu.allowedTenantKeys || []).length) warns.push("飞书登录未配置允许的 tenant_key，目前会拒绝所有飞书登录");
    showGlobalBanner(warns.length ? `待完成配置：${warns.join("；")}。` : "", "warning");

    // Admin Key badge
    $("badge-admin-key").textContent = c.hasAdminKey ? `已保存 (${c.adminKeyMasked})` : "未配置 Key";
    $("badge-admin-key").className = `badge ${c.hasAdminKey ? "badge-success" : "badge-warning"}`;

    // Fill overview form
    $("cfg-gateway-url").value = c.magpieGatewayUrl || "";
    $("cfg-admin-key").value = "";
    $("cfg-portal-title").value = c.portalTitle || "";
    $("cfg-portal-subtitle").value = c.portalSubtitle || "";
    $("cfg-key-name-tpl").value = c.keyNameTemplate || "{name} ({email})";
    $("cfg-default-max-keys").value = String(c.defaultMaxKeysPerMember || 1);
    $("cfg-portal-public-url").value = c.portalPublicUrl || "";
    $("cfg-gateway-public-url").value = c.gatewayPublicUrl || "";
    $("cfg-allow-self-rotate").checked = c.allowSelfRotate !== false;
    $("cfg-show-template-summary").checked = c.showTemplateSummary !== false;
    $("cfg-trust-proxy").checked = c.trustProxy !== false;
    $("cfg-trusted-hops").value = String(c.trustedProxyHops || 1);

    // Runtime panel
    $("rt-admin-port").textContent = `127.0.0.1:${rt.adminPort}`;
    $("rt-portal-port").textContent = `127.0.0.1:${rt.portalPort} (${rt.portalPrefix})`;
    $("rt-caddy-snippet").textContent = rt.caddySnippet;
    $("rt-redirect-uri").textContent = rt.suggestedRedirectUri;

    // Fill channels form
    $("cfg-allowed-domains").value = (c.registration.allowedDomains || []).join("\n");
    $("cfg-extra-emails").value = (c.registration.extraAllowedEmails || []).join("\n");
    $("cfg-blocked-emails").value = (c.registration.blockedEmails || []).join("\n");
    $("cfg-external-email-mode").value = c.registration.externalEmailMode || "reject";
    $("cfg-reject-plus").checked = c.registration.rejectPlusAlias !== false;
    $("cfg-approval-required").checked = Boolean(c.approvalRequired);

    $("cfg-email-enabled").checked = Boolean(c.email.enabled);
    $("cfg-smtp-host").value = c.email.smtp.host || "";
    $("cfg-smtp-port").value = String(c.email.smtp.port || 465);
    $("cfg-smtp-security").value = c.email.smtp.security || "smtps";
    $("cfg-smtp-user").value = c.email.smtp.user || "";
    $("cfg-smtp-pass").value = "";
    $("hint-smtp-pass").textContent = c.email.smtp.hasPass ? "已保存 SMTP 密码（留空则保持不变）" : "未保存密码";
    $("cfg-smtp-from-name").value = c.email.smtp.fromName || "";
    $("cfg-smtp-from-addr").value = c.email.smtp.fromAddress || "";
    $("cfg-otp-ttl").value = String(c.email.otpTtlSec || 600);
    $("cfg-otp-cooldown").value = String(c.email.cooldownSec || 60);
    $("cfg-otp-hour-email").value = String(c.email.maxPerEmailHour || 5);
    $("cfg-smtp-reject-unauth").checked = c.email.smtp.rejectUnauthorized !== false;

    $("cfg-feishu-enabled").checked = Boolean(c.feishu.enabled);
    $("cfg-feishu-platform").value = c.feishu.platform || "feishu";
    $("cfg-feishu-appid").value = c.feishu.appId || "";
    $("cfg-feishu-secret").value = "";
    $("hint-feishu-secret").textContent = c.feishu.hasAppSecret
      ? `已保存 App Secret (${c.feishu.appSecretMasked}，留空保持不变)`
      : "未保存 App Secret";
    $("cfg-feishu-redirect").value = c.feishu.redirectUri || "";
    $("cfg-feishu-tenants").value = (c.feishu.allowedTenantKeys || []).join("\n");
    $("cfg-feishu-scopes").value = c.feishu.oauthScopes || "";
    $("cfg-feishu-req-email").checked = c.feishu.requireEmailDomain !== false;
    $("cfg-feishu-auto-disable").checked = Boolean(c.feishu.autoDisableOnResign);

    // Fill monitor & hub form from overview config
    const mon = c.monitor || {};
    const sched = mon.schedule || {};
    const pelSched = mon.pelicanSchedule || {};
    if ($("mon-enabled")) {
      $("mon-enabled").checked = mon.enabled !== false;
      $("mon-admin-emails").value = (mon.adminEmails || []).join("\n");
      $("mon-poll-sec").value = String(mon.pollIntervalSec || 60);
      $("mon-cooldown-min").value = String(mon.alertCooldownMin || 120);
      $("mon-allow-member-sub").checked = mon.allowMemberSubscribe !== false;
      $("mon-notify-recovery").checked = mon.notifyOnRecovery !== false;
      $("mon-notify-switch").checked = mon.notifyOnSwitch !== false;
      $("mon-pelican-alerts").checked = mon.pelicanAlertsEnabled !== false;
      $("mon-notify-error").checked = Boolean(mon.notifyOnError);
      $("hub-redact-accounts").checked = Boolean(c.hub?.redactAccounts);

      $("mon-sched-enabled").checked = Boolean(sched.enabled);
      $("mon-fp-url").value = mon.fingerprintUrl || "http://127.0.0.1:3488";
      $("mon-sched-hours").value = String(sched.intervalHours || 6);
      $("mon-sched-api").value = sched.api || "auto";
      $("mon-sched-deadline").value = String(sched.deadlineSeconds || 180);
      $("mon-sched-per-account").checked = Boolean(sched.perAccount);
      state.selectedSchedModels = new Set(sched.models || []);
      $("mon-sched-models").value = [...state.selectedSchedModels].join("\n");

      if ($("mon-pel-sched-enabled")) {
        $("mon-pel-sched-enabled").checked = Boolean(pelSched.enabled);
        $("mon-pel-sched-hours").value = String(pelSched.intervalHours || 6);
        $("mon-pel-sched-api").value = pelSched.api || "auto";
        $("mon-pel-sched-concurrency").value = String(pelSched.concurrency || 1);
        $("mon-pel-sched-timeout").value = String(pelSched.timeoutSeconds || 300);
        $("mon-pel-sched-per-account").checked = pelSched.perAccount !== false;
        state.selectedPelicanModels = new Set(pelSched.models || []);
        $("mon-pel-sched-models").value = [...state.selectedPelicanModels].join("\n");
      }
    }
  }

  // --- Template Groups & Models ---
  async function loadGroupsAndModels() {
    try {
      const [keysData, modelsData] = await Promise.all([
        api("GET", "api/magpie/keys"),
        api("GET", "api/magpie/models"),
      ]);
      state.magpieKeys = keysData.keys || [];
      state.magpieGroups = keysData.groups || [];
      state.accountGroups = keysData.accountGroups || [];
      state.modelsCatalog = modelsData;
      renderGroupsList(keysData.defaultGroup || "");
      renderCloneKeyOptions();
      renderModelPickers();
      renderAccountGroupPickers();
      renderBindKeyOptions();
    } catch (err) {
      $("groups-list").innerHTML = `<div class="banner banner-danger">${esc(err.message)}</div>`;
    }
  }

  function renderGroupsList(defaultGroup) {
    const wrap = $("groups-list");
    if (!state.magpieGroups.length) {
      wrap.innerHTML = `<div class="banner banner-info" style="grid-column:1/-1;margin:0;">当前 Magpie 尚无任何 Key Group。可在下方直接参考现有网关 Key 创建第一个模板分组。</div>`;
      return;
    }
    wrap.innerHTML = "";
    for (const g of state.magpieGroups) {
      const isDef = g.name === defaultGroup;
      const card = document.createElement("div");
      card.className = `group-card${isDef ? " is-default" : ""}`;
      const limText = g.limit
        ? `${g.limit.period}${g.limit.cost ? ` $${g.limit.cost}` : ""}${g.limit.tokens ? ` ${g.limit.tokens} tok` : ""}`
        : "无预算上限";
      const modelsText = g.models.length ? g.models.slice(0, 6).join(", ") + (g.models.length > 6 ? ` 等 ${g.models.length} 项` : "") : "全部模型";
      const accText = g.accountsDisplay.length ? g.accountsDisplay.join(", ") : "不限账号";
      card.innerHTML = `
        <div class="group-card-head">
          <span class="group-card-title">${esc(g.name)}</span>
          ${isDef ? `<span class="badge badge-accent">默认注册分组</span>` : `<span class="badge badge-neutral">${g.memberCount} 名成员</span>`}
        </div>
        <div class="muted-xs"><strong>模型：</strong><span class="mono">${esc(modelsText)}</span></div>
        <div class="muted-xs"><strong>账号：</strong>${esc(accText)}</div>
        <div class="muted-xs">
          <strong>额度查询：</strong>${g.quotas ? "开启" : "关闭"} ·
          <strong>限额：</strong>${esc(limText)} ·
          <strong>并发：</strong>${g.maxConcurrency || "不限"}
        </div>
        <div class="actions-bar" style="margin-top:4px;">
          ${isDef ? "" : `<button type="button" class="btn btn-primary btn-xs" data-act="set-default">设为默认</button>`}
          <button type="button" class="btn btn-secondary btn-xs" data-act="edit-group">编辑权限</button>
        </div>
      `;
      card.querySelector('[data-act="set-default"]')?.addEventListener("click", async () => {
        try {
          await api("POST", "api/groups/select-default", { name: g.name });
          showToast(`已将「${g.name}」设为默认注册分组`);
          await Promise.all([loadOverview(), loadGroupsAndModels()]);
        } catch (err) {
          showToast(err.message);
        }
      });
      card.querySelector('[data-act="edit-group"]')?.addEventListener("click", () => {
        fillTemplateForm({
          name: g.name,
          models: g.models,
          accounts: g.accounts,
          quotas: g.quotas,
          kinds: g.kinds,
          maxConcurrency: g.maxConcurrency,
          noQueue: g.noQueue,
          maxSessions: g.maxSessions,
          limit: g.limit,
        });
        showToast(`已载入分组「${g.name}」配置到下方编辑器`);
      });
      wrap.appendChild(card);
    }
  }

  function renderCloneKeyOptions() {
    const sel = $("tpl-clone-source");
    const cur = sel.value;
    sel.innerHTML = `<option value="">-- 选择现有网关 Key 作为参考 --</option>`;
    for (const k of state.magpieKeys) {
      if (k.readOnly || k.browser) continue;
      const opt = document.createElement("option");
      opt.value = k.id;
      const tag = k.group ? `[组:${k.group}] ` : "";
      const mCount = k.models?.length ? `${k.models.length} 模型规则` : "全部模型";
      const aCount = k.accounts?.length ? ` · ${k.accounts.length} 账号规则` : "";
      opt.textContent = `${tag}${k.name} (${mCount}${aCount}${k.quotas ? " · 开额度" : ""})`;
      sel.appendChild(opt);
    }
    if (cur) sel.value = cur;
  }

  function renderBindKeyOptions() {
    const mSel = $("bind-member-id");
    if (mSel) {
      const prevM = mSel.value;
      mSel.innerHTML = `<option value="">-- 新建成员（填写右侧邮箱）--</option>`;
      for (const m of state.members || []) {
        const opt = document.createElement("option");
        opt.value = String(m.id);
        const kCount = (m.keys || []).length;
        opt.textContent = `${m.displayName || m.email || m.identityKey} (${m.email || m.identityKey} · ${kCount} Key)`;
        mSel.appendChild(opt);
      }
      if (prevM) mSel.value = prevM;
      syncBindMemberFields();
    }

    const sel = $("bind-key-id");
    if (!sel) return;
    sel.innerHTML = `<option value="">-- 选择现有网关 Key --</option>`;
    const boundIds = new Set();
    for (const m of state.members || []) {
      for (const mk of m.keys || []) {
        if (mk.keyId) boundIds.add(mk.keyId);
      }
      if (m.keyId) boundIds.add(m.keyId);
    }
    for (const k of state.magpieKeys) {
      if (k.lan || k.admin || k.readOnly || k.browser) continue;
      if (String(k.name || "").startsWith("[portal-template] ")) continue;
      const opt = document.createElement("option");
      opt.value = k.id;
      const boundNote = boundIds.has(k.id) ? " [已关联]" : "";
      opt.textContent = `${k.name} (${k.masked || k.id}${k.group ? ` · 组:${k.group}` : ""})${boundNote}`;
      sel.appendChild(opt);
    }
  }

  function syncBindMemberFields() {
    const hasMember = Boolean($("bind-member-id")?.value);
    if ($("bind-email")) $("bind-email").disabled = hasMember;
    if ($("bind-name")) $("bind-name").disabled = hasMember;
  }

  function syncRawFromChips() {
    $("tpl-models-raw").value = [...state.selectedModels].join("\n");
    $("tpl-accounts-raw").value = [...state.selectedAccounts].join("\n");
  }

  function syncChipsFromRaw() {
    state.selectedModels = new Set(parseLines($("tpl-models-raw").value));
    state.selectedAccounts = new Set(parseLines($("tpl-accounts-raw").value));
    renderModelPickers();
    renderAccountGroupPickers();
  }

  function renderModelPickers() {
    const provWrap = $("tpl-provider-chips");
    const modelWrap = $("tpl-model-chips");
    provWrap.innerHTML = "";
    modelWrap.innerHTML = "";
    const cat = state.modelsCatalog;
    if (!cat) return;

    const providers = new Map();
    const groups = [];
    for (const m of cat.models || []) {
      if (m.group) {
        groups.push(m);
      } else if (m.provider) {
        if (!providers.has(m.provider)) providers.set(m.provider, m.providerName || m.provider);
      }
    }
    for (const p of cat.providers || []) {
      if (p.provider && !providers.has(p.provider)) {
        providers.set(p.provider, p.providerName || p.provider);
      }
    }

    const addChip = (parent, value, label) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `chip${state.selectedModels.has(value) ? " selected" : ""}`;
      btn.textContent = label;
      btn.title = value;
      btn.addEventListener("click", () => {
        if (state.selectedModels.has(value)) state.selectedModels.delete(value);
        else state.selectedModels.add(value);
        syncRawFromChips();
        renderModelPickers();
      });
      parent.appendChild(btn);
    };

    if (groups.length > 0) addChip(provWrap, "group/*", "全部路由组 (group/*)");
    for (const [pid, pname] of providers.entries()) {
      addChip(provWrap, `${pid}/*`, `${pname} (${pid}/*)`);
    }
    for (const g of groups) {
      addChip(modelWrap, g.id, `路由组: ${g.name} (${g.id})`);
    }
  }

  function renderAccountGroupPickers() {
    const wrap = $("tpl-accgroup-chips");
    wrap.innerHTML = "";
    for (const ag of state.accountGroups || []) {
      const excl = `!@${ag.id}`;
      const incl = `@${ag.id}`;
      const btnExcl = document.createElement("button");
      btnExcl.type = "button";
      btnExcl.className = `chip${state.selectedAccounts.has(excl) ? " danger-selected" : ""}`;
      btnExcl.textContent = `排除账号组: ${ag.name || ag.id} (${excl})`;
      btnExcl.addEventListener("click", () => {
        if (state.selectedAccounts.has(excl)) state.selectedAccounts.delete(excl);
        else {
          state.selectedAccounts.delete(incl);
          state.selectedAccounts.add(excl);
        }
        syncRawFromChips();
        renderAccountGroupPickers();
      });
      wrap.appendChild(btnExcl);

      const btnIncl = document.createElement("button");
      btnIncl.type = "button";
      btnIncl.className = `chip${state.selectedAccounts.has(incl) ? " selected" : ""}`;
      btnIncl.textContent = `仅用账号组: ${ag.name || ag.id} (${incl})`;
      btnIncl.addEventListener("click", () => {
        if (state.selectedAccounts.has(incl)) state.selectedAccounts.delete(incl);
        else {
          state.selectedAccounts.delete(excl);
          state.selectedAccounts.add(incl);
        }
        syncRawFromChips();
        renderAccountGroupPickers();
      });
      wrap.appendChild(btnIncl);
    }
  }

  function fillTemplateForm(spec) {
    if (spec.name !== undefined) $("tpl-group-name").value = spec.name || "";
    state.selectedModels = new Set(spec.models || []);
    state.selectedAccounts = new Set(spec.accounts || []);
    syncRawFromChips();
    renderModelPickers();
    renderAccountGroupPickers();
    $("tpl-quotas").checked = spec.quotas !== false;
    $("tpl-kinds").checked = Boolean(spec.kinds);
    $("tpl-max-concurrency").value = String(spec.maxConcurrency || 0);
    $("tpl-no-queue").checked = Boolean(spec.noQueue);
    $("tpl-max-sessions").value = String(spec.maxSessions || 0);
    if (spec.limit && spec.limit.period) {
      $("tpl-limit-period").value = spec.limit.period;
      $("tpl-limit-cost").value = spec.limit.cost ? String(spec.limit.cost) : "";
      $("tpl-limit-tokens").value = spec.limit.tokens ? String(spec.limit.tokens) : "";
      $("tpl-limit-cache-reads").checked = Boolean(spec.limit.cacheReads);
    } else {
      $("tpl-limit-period").value = "";
      $("tpl-limit-cost").value = "";
      $("tpl-limit-tokens").value = "";
      $("tpl-limit-cache-reads").checked = false;
    }
  }

  // --- Members ---
  async function loadMembers() {
    try {
      const [mData, kData] = await Promise.all([
        api("GET", "api/members"),
        api("GET", "api/magpie/keys").catch(() => ({ keys: state.magpieKeys, groups: state.magpieGroups })),
      ]);
      state.members = mData.members || [];
      if (kData.keys) state.magpieKeys = kData.keys;
      if (kData.groups) state.magpieGroups = kData.groups;
      renderBindKeyOptions();
      renderMembersTable();
    } catch (err) {
      $("members-tbody").innerHTML = `<tr><td colspan="6" style="color:var(--danger);padding:16px;">${esc(err.message)}</td></tr>`;
    }
  }

  function statusBadge(m) {
    const keys = m.keys || [];
    const liveKeys = keys.filter((k) => k.live?.exists);
    if (m.status === "pending_approval") return `<span class="badge badge-warning">待审批</span>`;
    if (m.status === "approved") return `<span class="badge badge-accent">已批准待领</span>`;
    if (m.status === "rejected") return `<span class="badge badge-danger">已拒绝</span>`;
    if (m.status === "resigned") return `<span class="badge badge-danger">已离职</span>`;
    if (m.status === "disabled") return `<span class="badge badge-danger">已停用</span>`;
    if (keys.length > 0 && liveKeys.length === 0) return `<span class="badge badge-warning">Key 已删</span>`;
    if (liveKeys.length > 0 && liveKeys.every((k) => k.live?.off)) return `<span class="badge badge-danger">全部已停用</span>`;
    if (keys.length > 0) return `<span class="badge badge-success">运行中</span>`;
    return `<span class="badge badge-neutral">未领取</span>`;
  }

  function keyBadge(k) {
    if (!k.live?.exists) return `<span class="badge badge-warning">Magpie 已删</span>`;
    if (k.live?.off) return `<span class="badge badge-danger">已停用</span>`;
    return `<span class="badge badge-success">运行中</span>`;
  }

  function openApproveModal(m) {
    const defaultGrp = m.approvedGroup || state.overview?.config?.defaultGroup || "";
    const groupOpts = state.magpieGroups
      .map((g) => `<option value="${esc(g.name)}"${g.name === defaultGrp ? " selected" : ""}>${esc(g.name)}</option>`)
      .join("");
    const curMax = m.maxKeys ?? "";
    showModal({
      title: `审批成员：${m.displayName || m.email || m.identityKey}`,
      html: `
        <p class="muted-sm" style="margin:0 0 12px;">
          ${m.isExternal ? "该成员为<strong>外部邮箱</strong>申请，请选择批准后授予的模板分组。" : "请选择批准后授予的模板分组。"}
        </p>
        <div class="field">
          <label for="modal-approve-group">分配模板分组</label>
          <select id="modal-approve-group">
            ${groupOpts || `<option value="">（尚无模板分组，请先创建）</option>`}
          </select>
        </div>
        <div class="field" style="margin-bottom:0;">
          <label for="modal-approve-max-keys">个人 Key 数量上限（留空跟随全局默认 ${state.overview?.config?.defaultMaxKeysPerMember || 1}）</label>
          <input type="number" id="modal-approve-max-keys" min="1" max="50" value="${esc(curMax)}" placeholder="默认">
        </div>
      `,
      actions: [
        { label: "取消", cls: "btn-secondary", onClick: () => {} },
        {
          label: "批准（成员自助领）",
          cls: "btn-secondary",
          onClick: async () => {
            const group = $("modal-approve-group")?.value || "";
            const rawMax = $("modal-approve-max-keys")?.value?.trim() || "";
            const body = { group, mintNow: false };
            if (rawMax) body.maxKeys = Number(rawMax);
            try {
              await api("POST", `api/members/${m.id}/approve`, body);
              showToast(`已批准 ${m.email || m.displayName}（分组：${group}）`);
              await Promise.all([loadMembers(), loadOverview()]);
            } catch (err) { showToast(err.message); }
          },
        },
        {
          label: "批准并立即签发 Key",
          cls: "btn-primary",
          onClick: async () => {
            const group = $("modal-approve-group")?.value || "";
            const rawMax = $("modal-approve-max-keys")?.value?.trim() || "";
            const body = { group, mintNow: true };
            if (rawMax) body.maxKeys = Number(rawMax);
            try {
              const r = await api("POST", `api/members/${m.id}/approve`, body);
              await Promise.all([loadMembers(), loadOverview()]);
              if (r.secret) {
                showSecretModal(
                  `已批准并签发：${r.key?.name || m.displayName || m.email}`,
                  r.secret,
                  `已加入分组「${group}」。请立即复制发送给该成员（仅显示一次）。`,
                );
              }
            } catch (err) { showToast(err.message); }
          },
        },
      ],
    });
  }

  function openQuotaModal(m) {
    const globalDef = state.overview?.config?.defaultMaxKeysPerMember || 1;
    const groupOpts = state.magpieGroups
      .map((g) => `<option value="${esc(g.name)}"${g.name === m.approvedGroup ? " selected" : ""}>${esc(g.name)}</option>`)
      .join("");
    showModal({
      title: `调整个人配额：${m.displayName || m.email || m.identityKey}`,
      html: `
        <div class="field">
          <label for="modal-quota-max">最多自助创建 Key 数（1–50；留空或 0 = 跟随全局默认 ${globalDef}）</label>
          <input type="number" id="modal-quota-max" min="0" max="50" value="${esc(m.maxKeys ?? "")}" placeholder="跟随全局默认 (${globalDef})">
          <div class="hint">当前名下已有 ${(m.keys || []).length} 把 Key。调高后该成员可在门户页面自助创建多把带用途标签的 Key。</div>
        </div>
        <div class="field" style="margin-bottom:0;">
          <label for="modal-quota-group">该成员新建 Key 时使用的分组（留空 = 跟随全局默认分组）</label>
          <select id="modal-quota-group">
            <option value="">跟随全局默认分组</option>
            ${groupOpts}
          </select>
        </div>
      `,
      actions: [
        { label: "取消", cls: "btn-secondary", onClick: () => {} },
        {
          label: "保存配额",
          cls: "btn-primary",
          onClick: async () => {
            const rawMax = $("modal-quota-max")?.value?.trim() ?? "";
            const approvedGroup = $("modal-quota-group")?.value ?? "";
            try {
              await api("POST", `api/members/${m.id}/quota`, {
                maxKeys: rawMax === "" || Number(rawMax) === 0 ? null : Number(rawMax),
                approvedGroup,
              });
              showToast(`已更新 ${m.displayName || m.email} 的个人配额`);
              await Promise.all([loadMembers(), loadOverview()]);
            } catch (err) { showToast(err.message); }
          },
        },
      ],
    });
  }

  function renderMembersTable() {
    const tbody = $("members-tbody");
    const q = ($("member-search").value || "").trim().toLowerCase();
    const filter = $("member-filter").value;
    const rows = state.members.filter((m) => {
      const mKeys = m.keys || [];
      if (filter !== "all") {
        if (filter === "external") {
          if (!m.isExternal) return false;
        } else if (filter === "disabled") {
          const anyOff = m.status === "disabled" || (mKeys.length > 0 && mKeys.every((k) => k.live?.off));
          if (!anyOff) return false;
        } else if (m.status !== filter) {
          return false;
        }
      }
      if (q) {
        const keyHay = mKeys.map((k) => `${k.keyName} ${k.label} ${k.keyGroup} ${k.keyMasked}`).join(" ");
        const hay = `${m.displayName} ${m.email} ${m.identityKey} ${m.approvedGroup} ${keyHay}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (!rows.length) {
      tbody.innerHTML = `<tr><td colspan="6" class="muted" style="text-align:center;padding:24px;">无匹配成员记录</td></tr>`;
      return;
    }

    tbody.innerHTML = "";
    for (const m of rows) {
      const tr = document.createElement("tr");
      const mKeys = m.keys || [];
      const channels = m.authMethods.map((c) => {
        if (c === "email") return `<span class="badge badge-accent">邮箱</span>`;
        if (c === "feishu") return `<span class="badge badge-success">飞书</span>`;
        if (c === "admin_bind") return `<span class="badge badge-neutral">管理员关联</span>`;
        return `<span class="badge badge-neutral">${esc(c)}</span>`;
      }).join(" ");

      const spend = m.totalSpend
        ? `${fmtUsd(m.totalSpend.todayCost)} / ${fmtUsd(m.totalSpend.monthCost)}`
        : "—";

      const isMemberOff = m.status === "disabled" || m.status === "resigned" || (mKeys.length > 0 && mKeys.every((k) => k.live?.off));

      const keysHtml = mKeys.length === 0
        ? `<span class="muted-xs">未分配</span>`
        : `<div class="admin-key-stack">${mKeys.map((k) => {
            const gOpts = state.magpieGroups
              .map((g) => `<option value="${esc(g.name)}"${g.name === k.keyGroup ? " selected" : ""}>${esc(g.name)}</option>`)
              .join("");
            const kSpend = k.live?.spend
              ? `${fmtUsd(k.live.spend.today ?? k.live.spend.day)}/${fmtUsd(k.live.spend.month)}`
              : "";
            return `
              <div class="admin-key-item" data-key-id="${esc(k.keyId)}">
                <div class="admin-key-row">
                  <div>
                    <strong>${esc(k.keyName || k.keyId)}</strong>
                    ${k.label ? `<span class="badge badge-neutral" style="margin-left:4px;">${esc(k.label)}</span>` : ""}
                  </div>
                  ${keyBadge(k)}
                </div>
                <div class="admin-key-row">
                  <span class="muted-xs mono">${esc(k.keyMasked || k.keyId)}${kSpend ? ` · ${esc(kSpend)}` : ""}</span>
                  <div style="display:flex;gap:4px;align-items:center;flex-wrap:wrap;">
                    ${state.magpieGroups.length
                      ? `<select class="key-group-sel" data-key-id="${esc(k.keyId)}" style="width:auto;padding:2px 6px;font-size:11.5px;"><option value="">无分组</option>${gOpts}</select>`
                      : `<span class="muted-xs">${esc(k.keyGroup || "无分组")}</span>`}
                    ${k.live?.exists ? `
                      <button type="button" class="btn btn-secondary btn-xs" data-key-act="toggle" data-key-id="${esc(k.keyId)}" data-next-on="${k.live.off ? "1" : "0"}">${k.live.off ? "启用" : "停用"}</button>
                      <button type="button" class="btn btn-secondary btn-xs" data-key-act="rotate" data-key-id="${esc(k.keyId)}">重置</button>
                    ` : ""}
                    <button type="button" class="btn btn-danger-soft btn-xs" data-key-act="remove" data-key-id="${esc(k.keyId)}">解绑/删</button>
                  </div>
                </div>
              </div>
            `;
          }).join("")}</div>`;

      tr.innerHTML = `
        <td>
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <strong>${esc(m.displayName || "—")}</strong>
            ${m.isExternal ? `<span class="badge badge-warning">外部</span>` : ""}
          </div>
          <div class="muted-xs mono">${esc(m.email || m.identityKey)}</div>
          <div class="muted-xs" style="margin-top:4px;display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <span>配额：<strong>${mKeys.length} / ${m.effectiveMaxKeys}</strong>${m.maxKeys ? " (自定义)" : ""}</span>
            ${m.approvedGroup ? `<span class="badge badge-accent">${esc(m.approvedGroup)}</span>` : ""}
            <button type="button" class="btn btn-ghost btn-xs" data-act="quota" style="padding:1px 6px;">调配额</button>
          </div>
        </td>
        <td>${channels || "—"}</td>
        <td style="min-width:300px;">${keysHtml}</td>
        <td>
          ${statusBadge(m)}
          <div class="muted-xs" style="margin-top:4px;">共 ${mKeys.length} 把 Key</div>
          <div class="muted-xs">领取：${fmtTime(m.claimedAt)}</div>
        </td>
        <td class="mono">${esc(spend)}</td>
        <td>
          <div class="actions-bar" style="margin-top:0;gap:5px;">
            ${m.status === "pending_approval" ? `
              <button type="button" class="btn btn-primary btn-xs" data-act="approve">批准</button>
              <button type="button" class="btn btn-danger-soft btn-xs" data-act="reject">拒绝</button>
            ` : ""}
            <button type="button" class="btn btn-secondary btn-xs" data-act="bind-more">+ 关联 Key</button>
            ${mKeys.length > 0 ? `
              <button type="button" class="btn btn-secondary btn-xs" data-act="toggle-all">${isMemberOff ? "全部启用" : "全部停用"}</button>
            ` : ""}
            <button type="button" class="btn btn-danger-soft btn-xs" data-act="remove">移除成员</button>
          </div>
        </td>
      `;

      // Per-key group change
      tr.querySelectorAll(".key-group-sel").forEach((sel) => {
        sel.addEventListener("change", async (ev) => {
          const keyId = sel.dataset.keyId;
          const nextGroup = ev.target.value;
          try {
            await api("POST", `api/members/${m.id}/group`, { keyId, group: nextGroup });
            showToast(`已将该 Key 切换至分组「${nextGroup || "无"}」`);
            await loadMembers();
          } catch (err) {
            showToast(err.message);
            await loadMembers();
          }
        });
      });

      // Per-key toggle / rotate / remove
      tr.querySelectorAll('[data-key-act="toggle"]').forEach((btn) => {
        btn.addEventListener("click", async () => {
          const keyId = btn.dataset.keyId;
          const nextOn = btn.dataset.nextOn === "1";
          try {
            await api("POST", `api/members/${m.id}/toggle`, { keyId, enabled: nextOn });
            showToast(nextOn ? "已启用该 Key" : "已停用该 Key");
          } catch (err) { showToast(err.message); }
          await Promise.all([loadMembers(), loadOverview()]);
        });
      });

      tr.querySelectorAll('[data-key-act="rotate"]').forEach((btn) => {
        btn.addEventListener("click", async () => {
          const keyId = btn.dataset.keyId;
          const kObj = mKeys.find((x) => x.keyId === keyId);
          if (!(await confirmModal("管理员重置 Key", `重置后「${kObj?.keyName || keyId}」的旧密钥将立即失效，确定继续？`, "确认重置", true))) return;
          try {
            const r = await api("POST", `api/members/${m.id}/rotate`, { keyId });
            showSecretModal(`已重置：${r.keyName || kObj?.keyName || keyId}`, r.secret, "旧密钥已失效。请复制新密钥发送给该成员（仅显示一次）。");
            await loadMembers();
          } catch (err) { showToast(err.message); }
        });
      });

      tr.querySelectorAll('[data-key-act="remove"]').forEach((btn) => {
        btn.addEventListener("click", () => {
          const keyId = btn.dataset.keyId;
          const kObj = mKeys.find((x) => x.keyId === keyId);
          showModal({
            title: `移除单把 Key：${kObj?.keyName || keyId}`,
            html: `<p style="margin:0;">请选择仅从该成员名下解绑（保留 Magpie 中的原网关 Key），或同时彻底删除 Magpie 中的该 Key。</p>`,
            actions: [
              { label: "取消", cls: "btn-secondary", onClick: () => {} },
              {
                label: "仅解绑",
                cls: "btn-secondary",
                onClick: async () => {
                  try {
                    await api("POST", `api/members/${m.id}/keys/remove`, { keyId, deleteMagpieKey: false });
                    showToast("已解绑该 Key");
                    await Promise.all([loadMembers(), loadOverview()]);
                  } catch (err) { showToast(err.message); }
                },
              },
              {
                label: "同时删除 Magpie Key",
                cls: "btn-danger",
                onClick: async () => {
                  try {
                    await api("POST", `api/members/${m.id}/keys/remove`, { keyId, deleteMagpieKey: true });
                    showToast("已删除该 Magpie 网关 Key");
                    await Promise.all([loadMembers(), loadOverview()]);
                  } catch (err) { showToast(err.message); }
                },
              },
            ],
          });
        });
      });

      // Member-level actions
      tr.querySelector('[data-act="quota"]')?.addEventListener("click", () => openQuotaModal(m));
      tr.querySelector('[data-act="approve"]')?.addEventListener("click", () => openApproveModal(m));

      tr.querySelector('[data-act="bind-more"]')?.addEventListener("click", () => {
        $("bind-panel").hidden = false;
        if ($("bind-member-id")) {
          $("bind-member-id").value = String(m.id);
          syncBindMemberFields();
        }
        $("bind-key-id")?.focus();
      });

      tr.querySelector('[data-act="reject"]')?.addEventListener("click", async () => {
        if (!(await confirmModal("拒绝申请", `确认拒绝 ${m.email || m.displayName} 的 Key 申请？`, "确认拒绝", true))) return;
        try {
          await api("POST", `api/members/${m.id}/reject`, {});
          showToast("已拒绝申请");
          await Promise.all([loadMembers(), loadOverview()]);
        } catch (err) {
          showToast(err.message);
        }
      });

      tr.querySelector('[data-act="toggle-all"]')?.addEventListener("click", async () => {
        const nextOn = Boolean(isMemberOff);
        try {
          await api("POST", `api/members/${m.id}/toggle`, { enabled: nextOn });
          showToast(nextOn ? "已启用该成员名下全部 Key" : "已停用该成员名下全部 Key");
        } catch (err) {
          showToast(err.message);
        }
        await Promise.all([loadMembers(), loadOverview()]);
      });

      tr.querySelector('[data-act="remove"]')?.addEventListener("click", () => {
        showModal({
          title: `移除成员：${m.displayName || m.email}`,
          html: `<p style="margin:0;">该成员名下当前有 <strong>${mKeys.length}</strong> 把 Key。请选择仅解除门户台账关联（保留 Magpie 中的原网关 Key），或同时删除 Magpie 中的全部网关 Key。</p>`,
          actions: [
            { label: "取消", cls: "btn-secondary", onClick: () => {} },
            {
              label: "仅解绑台账",
              cls: "btn-secondary",
              onClick: async () => {
                try {
                  await api("POST", `api/members/${m.id}/remove`, { deleteMagpieKey: false });
                  showToast("已解除台账绑定");
                  await Promise.all([loadMembers(), loadOverview()]);
                } catch (err) { showToast(err.message); }
              },
            },
            ...(mKeys.length > 0 ? [{
              label: `同时删除全部 ${mKeys.length} 把 Magpie Key`,
              cls: "btn-danger",
              onClick: async () => {
                try {
                  await api("POST", `api/members/${m.id}/remove`, { deleteMagpieKey: true });
                  showToast("已删除成员及名下全部 Magpie 网关 Key");
                  await Promise.all([loadMembers(), loadOverview()]);
                } catch (err) { showToast(err.message); }
              },
            }] : []),
          ],
        });
      });

      tbody.appendChild(tr);
    }
  }

  // --- Health Monitor & Degradation Alerts ---
  async function loadMonitorStatus() {
    try {
      const data = await api("GET", "api/monitor/status");
      state.monitor = data;
      renderMonitorStatus(data);
    } catch (err) {
      showToast(`读取监控状态失败：${err.message}`);
    }
  }

  function renderSchedModelChips() {
    const wrap = $("mon-fp-model-chips");
    if (!wrap) return;
    wrap.innerHTML = "";
    const models = state.monitor?.fingerprintService?.models || [];
    if (!models.length) {
      wrap.innerHTML = `<span class="muted-xs">指纹插件未连通或暂无可选模型，可在下方文本框手动输入模型 ID。</span>`;
      return;
    }
    for (const m of models) {
      const chip = document.createElement("button");
      chip.type = "button";
      const on = state.selectedSchedModels.has(m.id);
      chip.className = `chip${on ? " active" : ""}`;
      chip.textContent = m.id;
      chip.addEventListener("click", () => {
        if (state.selectedSchedModels.has(m.id)) state.selectedSchedModels.delete(m.id);
        else state.selectedSchedModels.add(m.id);
        $("mon-sched-models").value = [...state.selectedSchedModels].join("\n");
        renderSchedModelChips();
      });
      wrap.appendChild(chip);
    }
  }

  function renderPelicanModelChips() {
    const wrap = $("mon-pel-model-chips");
    if (!wrap) return;
    wrap.innerHTML = "";
    const models = (state.monitor?.pelicanCatalogModels?.length
      ? state.monitor.pelicanCatalogModels
      : state.monitor?.fingerprintService?.models) || [];
    if (!models.length) {
      wrap.innerHTML = `<span class="muted-xs">暂无可选网关模型，可在下方文本框手动输入模型 ID。</span>`;
      return;
    }
    for (const m of models) {
      const chip = document.createElement("button");
      chip.type = "button";
      const on = state.selectedPelicanModels.has(m.id);
      chip.className = `chip${on ? " active" : ""}`;
      chip.textContent = m.id;
      chip.addEventListener("click", () => {
        if (state.selectedPelicanModels.has(m.id)) state.selectedPelicanModels.delete(m.id);
        else state.selectedPelicanModels.add(m.id);
        $("mon-pel-sched-models").value = [...state.selectedPelicanModels].join("\n");
        renderPelicanModelChips();
      });
      wrap.appendChild(chip);
    }
  }

  function fpVerdictBadge(v) {
    if (v === "match") return `<span class="badge badge-success">正常 (match)</span>`;
    if (v === "suspect") return `<span class="badge badge-danger">疑似降级 (suspect)</span>`;
    if (v === "error") return `<span class="badge badge-warning">检测异常</span>`;
    return `<span class="badge badge-neutral">不确定</span>`;
  }

  function renderMonitorStatus(d) {
    const fpList = d.fingerprints || [];
    const pelList = d.pelicans || [];
    const suspect = Number(d.suspectCount || 0);
    $("mon-kpi-fp").textContent = suspect > 0 ? `${suspect} 个疑似降级` : `${fpList.length} 个模型正常`;
    $("mon-kpi-fp").style.color = suspect > 0 ? "var(--danger)" : "var(--success)";
    $("mon-kpi-fp-sub").textContent = `已记录 ${fpList.length} 个指纹模型 · 活跃账号口径`;

    const rt = d.scheduleRuntime || {};
    $("mon-kpi-sched").textContent = rt.enabled ? "已开启" : "未开启";
    $("mon-kpi-sched").style.color = rt.enabled ? "var(--accent)" : "var(--muted)";
    $("mon-kpi-sched-sub").textContent = rt.enabled
      ? (rt.providersOff ? "目标供应商已关闭，重新启用后自动运行" : `下次运行：${fmtTime(rt.nextRunAt)}`)
      : (rt.lastRunAt ? `上次运行：${fmtTime(rt.lastRunAt)}` : "可点击右侧立即执行一次");

    const pelRt = d.pelicanScheduleRuntime || {};
    const pelBad = Number(d.pelicanFailedCount || 0);
    $("mon-kpi-pelican").textContent = pelBad > 0 ? `${pelBad} 个异常` : `${pelList.length} 个正常`;
    $("mon-kpi-pelican").style.color = pelBad > 0 ? "var(--warning)" : "var(--success)";
    $("mon-kpi-pelican-sub").textContent = pelRt.running
      ? `内置巡检执行中 (${pelRt.currentBatch?.completed || 0}/${pelRt.currentBatch?.total || 0})`
      : pelRt.enabled
        ? (pelRt.providersOff ? "目标供应商已关闭，重新启用后自动运行" : `内置按账号定时已开 · 下次 ${fmtTime(pelRt.nextRunAt)}`)
        : pelList[0]?.schedule?.enabled
          ? `外部 Pelican Lab 定时 · 下次 ${fmtTime(pelList[0].schedule.nextRunAt)}`
          : "未开启定时巡检";

    const adminCnt = (state.overview?.config?.monitor?.adminEmails || []).length;
    $("mon-kpi-subs").textContent = `${adminCnt} 管 · ${d.enabledSubscribers || 0} 成员`;
    $("mon-kpi-subs-sub").textContent = d.smtpReady ? "SMTP 发信通道就绪" : "请先在「邮箱 SMTP 与飞书」配置 SMTP";

    const svc = d.fingerprintService || {};
    const badge = $("mon-fp-svc-badge");
    badge.textContent = svc.reachable ? `已连通 (${(svc.models || []).length} 模型)` : "未连通";
    badge.className = `badge ${svc.reachable ? "badge-success" : "badge-warning"}`;

    $("mon-sched-runtime-hint").textContent = [
      `上次运行：${fmtTime(rt.lastRunAt)}`,
      rt.lastJobId ? `批次 ${rt.lastJobId.slice(0, 8)}` : "",
      rt.lastError ? `最近错误：${rt.lastError}` : "",
    ].filter(Boolean).join(" · ");

    const pelBadge = $("mon-pel-svc-badge");
    if (pelBadge) {
      if (pelRt.running) {
        pelBadge.textContent = `执行中 (${(pelRt.currentBatch?.completed || 0) + (pelRt.currentBatch?.failed || 0)}/${pelRt.currentBatch?.total || 0})`;
        pelBadge.className = "badge badge-warning";
      } else if (pelRt.enabled) {
        pelBadge.textContent = pelRt.perAccount ? "内置按账号已开启" : "内置定时已开启";
        pelBadge.className = "badge badge-success";
      } else {
        pelBadge.textContent = "未开启";
        pelBadge.className = "badge badge-neutral";
      }
    }
    if ($("mon-pel-runtime-hint")) {
      $("mon-pel-runtime-hint").textContent = [
        `上次运行：${fmtTime(pelRt.lastRunAt)}`,
        pelRt.enabled && pelRt.nextRunAt && !pelRt.providersOff ? `下次：${fmtTime(pelRt.nextRunAt)}` : "",
        pelRt.lastBatchId ? `批次 ${pelRt.lastBatchId}` : "",
        pelRt.lastError ? `最近异常：${pelRt.lastError}` : "",
      ].filter(Boolean).join(" · ");
    }

    renderSchedModelChips();
    renderPelicanModelChips();

    // Fingerprint health table (with 12-run trend strip and full history modal)
    const fpBody = $("mon-fp-tbody");
    if (!fpList.length) {
      fpBody.innerHTML = `<tr><td colspan="6" class="muted" style="text-align:center;padding:20px;">暂无模型指纹历史记录</td></tr>`;
    } else {
      fpBody.innerHTML = "";
      for (const f of fpList) {
        const tr = document.createElement("tr");
        const latest = f.latest || {};
        const prob = typeof latest.probability === "number" ? ` (${(latest.probability * 100).toFixed(1)}%)` : "";
        const predHtml = latest.prediction
          ? `<span class="mono">${esc(latest.expected || "—")} → <strong>${esc(latest.prediction)}</strong>${esc(prob)}</span>`
          : `<span class="muted-xs">${esc(latest.error || "—")}</span>`;
        const accHtml = (f.activeAccounts || []).length
          ? f.activeAccounts.map((a) => `<span class="badge ${a.verdict === "suspect" ? "badge-danger" : a.verdict === "match" ? "badge-success" : "badge-neutral"}">${esc(a.account || "默认")}</span>`).join(" ")
          : `<span class="muted-xs">${esc(latest.account || "默认路由")}</span>`;
        const dots = (f.history || []).slice(0, 12).reverse().map((r) => {
          const cls = r.verdict === "match" ? "match" : r.verdict === "suspect" ? "suspect" : r.verdict === "error" ? "error" : "uncertain";
          return `<span class="hist-dot ${cls}" style="height:12px;width:8px;cursor:default;" title="${esc(`${fmtTime(Date.parse(r.checkedAt || "") || 0)} · ${r.verdict} · ${r.prediction || r.error || "—"}${r.account ? ` · ${r.account}` : ""}`)}"></span>`;
        }).join("");
        tr.innerHTML = `
          <td class="mono"><strong>${esc(f.model)}</strong></td>
          <td>${fpVerdictBadge(f.verdict)}</td>
          <td>${predHtml}</td>
          <td>${accHtml}</td>
          <td>
            <div class="hist-strip" style="margin:0 0 4px;">${dots}</div>
            <div class="mono muted-xs">${fmtTime(Date.parse(latest.checkedAt || "") || 0)}</div>
          </td>
          <td><button type="button" class="btn btn-secondary btn-xs" data-fp-detail="1">历史 (${f.totalRuns || (f.history || []).length})</button></td>
        `;
        tr.querySelector("[data-fp-detail]")?.addEventListener("click", () => openAdminFpHistoryModal(f));
        fpBody.appendChild(tr);
      }
    }

    // Pelican per-account health table
    const pelBody = $("mon-pel-tbody");
    if (pelBody) {
      if (!pelList.length) {
        pelBody.innerHTML = `<tr><td colspan="6" class="muted" style="text-align:center;padding:20px;">暂无鹈鹕巡检记录</td></tr>`;
      } else {
        pelBody.innerHTML = "";
        for (const p of pelList) {
          const tr = document.createElement("tr");
          const ok = p.status === "completed";
          const pelActives = Array.isArray(p.activeAccounts) ? p.activeAccounts : [];
          const pelAccHtml = pelActives.length
            ? pelActives.map((a) => `<span class="badge ${a.status === "completed" ? "badge-success" : "badge-danger"}" title="${esc(a.error || a.artworkTitle || "")}">${esc(a.account || "默认")}</span>`).join(" ")
            : `<span class="muted-xs">默认路由（无单账号记录）</span>`;
          const dots = (p.history || []).slice(0, 12).reverse().map((r) => {
            const hOk = r.status === "completed";
            return `<span class="hist-dot ${hOk ? "completed" : "failed"}" style="height:12px;width:8px;cursor:default;" title="${esc(`${fmtTime(r.endedAt || r.startedAt)} · ${hOk ? "正常" : (r.status || "失败")}${r.account ? ` · ${r.account}` : ""}`)}"></span>`;
          }).join("");
          tr.innerHTML = `
            <td class="mono"><strong>${esc(p.model?.id || "")}</strong></td>
            <td><span class="badge ${ok ? "badge-success" : "badge-danger"}">${esc(ok ? "正常" : (p.status || "异常"))}</span></td>
            <td>${pelAccHtml}</td>
            <td class="muted-xs" style="max-width:220px;white-space:normal;">${esc(p.error || p.artworkTitle || "—")}</td>
            <td>
              <div class="hist-strip" style="margin:0 0 4px;">${dots}</div>
              <div class="mono muted-xs">${fmtTime(p.checkedAt)}</div>
            </td>
            <td style="white-space:nowrap;">
              ${p.hasArtwork ? `<button type="button" class="btn btn-ghost btn-xs" data-pel-preview="1">预览</button>` : ""}
              <button type="button" class="btn btn-secondary btn-xs" data-pel-detail="1">历史 (${p.totalHistory || (p.history || []).length})</button>
            </td>
          `;
          tr.querySelector("[data-pel-preview]")?.addEventListener("click", () => openAdminPelicanPreviewModal(p));
          tr.querySelector("[data-pel-detail]")?.addEventListener("click", () => openAdminPelicanHistoryModal(p));
          pelBody.appendChild(tr);
        }
      }
    }

    // Subscribers table
    const subs = d.subscribers || [];
    const subsBody = $("mon-subs-tbody");
    if (!subs.length) {
      subsBody.innerHTML = `<tr><td colspan="4" class="muted" style="text-align:center;padding:20px;">暂无成员订阅记录</td></tr>`;
    } else {
      subsBody.innerHTML = subs.map((s) => {
        const scope = s.models?.length ? `${s.models.length} 个指定模型` : "全部有权模型";
        const flags = [
          s.notifyFingerprint ? "指纹" : "",
          s.notifyPelican ? "鹈鹕" : "",
          s.notifyRecovery ? "恢复" : "",
          s.notifySwitch ? "启停" : "",
        ].filter(Boolean).join(" / ") || "—";
        return `
          <tr>
            <td><div><strong>${esc(s.displayName || "—")}</strong></div><div class="muted-xs mono">${esc(s.email)}</div></td>
            <td>${s.enabled ? `<span class="badge badge-success">已订阅</span>` : `<span class="badge badge-neutral">已关闭</span>`}</td>
            <td class="muted-xs">${esc(scope)}</td>
            <td class="muted-xs">${esc(flags)}</td>
          </tr>
        `;
      }).join("");
    }

    // Recent alert & schedule logs
    const logs = d.recentAlerts || [];
    const logsBody = $("mon-logs-tbody");
    if (!logs.length) {
      logsBody.innerHTML = `<tr><td colspan="5" class="muted" style="text-align:center;padding:20px;">暂无告警或定时巡检记录</td></tr>`;
    } else {
      logsBody.innerHTML = logs.map((l) => {
        const evCls = l.event_type === "degraded"
          ? "badge-danger"
          : l.event_type === "recovered" || l.event_type === "resumed"
            ? "badge-success"
            : l.event_type === "partial_recovered" || l.event_type === "stopped"
              ? "badge-warning"
              : "badge-neutral";
        return `
        <tr>
          <td class="mono muted-xs">${fmtTime(l.created_at)}</td>
          <td><span class="badge ${evCls}" title="${esc(l.detail || "")}">${esc(l.source)}:${esc(l.event_type)}</span></td>
          <td class="mono muted-xs">${esc(l.model_id || "—")}${l.account_label ? `<div class="muted-xs">${esc(l.account_label)}</div>` : ""}</td>
          <td class="mono muted-xs">${esc(l.recipient || l.recipient_role || "—")}</td>
          <td>${l.ok ? `<span class="badge badge-success">成功</span>` : `<span class="badge badge-danger" title="${esc(l.detail)}">失败</span>`}</td>
        </tr>
      `;
      }).join("");
    }
  }

  // --- Audits ---
  async function loadAudits() {
    try {
      const data = await api("GET", "api/audits?limit=200");
      state.audits = data.audits || [];
      const tbody = $("audits-tbody");
      if (!state.audits.length) {
        tbody.innerHTML = `<tr><td colspan="6" class="muted" style="text-align:center;padding:24px;">暂无审计日志</td></tr>`;
        return;
      }
      tbody.innerHTML = state.audits.map((a) => `
        <tr>
          <td class="mono muted-xs">${fmtTime(a.created_at)}</td>
          <td class="mono">${esc(a.actor)}</td>
          <td><span class="badge badge-neutral">${esc(a.action)}</span></td>
          <td class="mono">${esc(a.target || "—")}</td>
          <td>${a.ok ? `<span class="badge badge-success">成功</span>` : `<span class="badge badge-danger">失败</span>`}</td>
          <td class="muted-xs mono">${esc([a.ip, a.detail].filter(Boolean).join(" · ") || "—")}</td>
        </tr>
      `).join("");
    } catch (err) {
      $("audits-tbody").innerHTML = `<tr><td colspan="6" style="color:var(--danger);padding:16px;">${esc(err.message)}</td></tr>`;
    }
  }

  // --- Event wiring ---
  function bindEvents() {
    document.querySelectorAll(".tab-btn").forEach((b) => {
      b.addEventListener("click", () => switchTab(b.dataset.tab));
    });

    $("btn-theme").addEventListener("click", () => {
      applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
    });

    $("btn-refresh").addEventListener("click", () => {
      loadOverview();
      if (state.activeTab === "groups") loadGroupsAndModels();
      if (state.activeTab === "members") loadMembers();
      if (state.activeTab === "monitor") loadMonitorStatus();
      if (state.activeTab === "audits") loadAudits();
    });

    $("btn-copy-caddy").addEventListener("click", () => copyText($("rt-caddy-snippet").textContent));
    $("btn-copy-redirect-overview").addEventListener("click", () => copyText($("rt-redirect-uri").textContent));
    $("btn-copy-redirect").addEventListener("click", () => copyText($("rt-redirect-uri").textContent));

    $("btn-test-magpie").addEventListener("click", async () => {
      const msg = $("overview-save-msg");
      msg.textContent = "正在测试 Magpie 管理接口…";
      try {
        const r = await api("POST", "api/test-magpie", {
          magpieGatewayUrl: $("cfg-gateway-url").value.trim(),
          adminKey: $("cfg-admin-key").value.trim(),
        });
        msg.textContent = `连接成功：共 ${r.keyCount} 把 Key，${r.groupCount} 个分组`;
        showToast("Magpie 管理连接测试成功");
      } catch (err) {
        msg.textContent = `连接失败：${err.message}`;
        showToast(err.message);
      }
    });

    $("btn-save-overview").addEventListener("click", async () => {
      const msg = $("overview-save-msg");
      msg.textContent = "保存中…";
      try {
        const patch = {
          magpieGatewayUrl: $("cfg-gateway-url").value.trim(),
          portalTitle: $("cfg-portal-title").value.trim(),
          portalSubtitle: $("cfg-portal-subtitle").value.trim(),
          keyNameTemplate: $("cfg-key-name-tpl").value.trim(),
          defaultMaxKeysPerMember: Number($("cfg-default-max-keys").value || 1),
          portalPublicUrl: $("cfg-portal-public-url").value.trim(),
          gatewayPublicUrl: $("cfg-gateway-public-url").value.trim(),
          allowSelfRotate: $("cfg-allow-self-rotate").checked,
          showTemplateSummary: $("cfg-show-template-summary").checked,
          trustProxy: $("cfg-trust-proxy").checked,
          trustedProxyHops: Number($("cfg-trusted-hops").value || 1),
        };
        const newKey = $("cfg-admin-key").value.trim();
        if (newKey) patch.adminKey = newKey;
        await api("POST", "api/config", patch);
        msg.textContent = "已保存";
        showToast("基础设置已保存");
        await loadOverview();
      } catch (err) {
        msg.textContent = `保存失败：${err.message}`;
        showToast(err.message);
      }
    });

    // Groups tab
    $("btn-reload-groups").addEventListener("click", () => loadGroupsAndModels());
    $("tpl-models-raw").addEventListener("input", () => syncChipsFromRaw());
    $("tpl-accounts-raw").addEventListener("input", () => syncChipsFromRaw());

    $("btn-load-from-key").addEventListener("click", () => {
      const id = $("tpl-clone-source").value;
      const k = state.magpieKeys.find((x) => x.id === id);
      if (!k) { showToast("请先选择一把现有网关 Key"); return; }
      fillTemplateForm({
        name: $("tpl-group-name").value.trim() || k.group || "员工默认组",
        models: k.models || [],
        accounts: k.accounts || [],
        quotas: Boolean(k.quotas),
        kinds: Boolean(k.kinds),
        maxConcurrency: k.maxConcurrency || 0,
        noQueue: Boolean(k.noQueue),
        maxSessions: k.maxSessions || 0,
        limit: k.limit || null,
      });
      showToast(`已从「${k.name}」载入全部权限模板`);
    });

    $("btn-clear-group-form").addEventListener("click", () => {
      fillTemplateForm({ name: "", models: [], accounts: [], quotas: true, kinds: false, maxConcurrency: 0, maxSessions: 0, limit: null });
    });

    $("btn-save-group").addEventListener("click", async () => {
      const msg = $("group-save-msg");
      const name = $("tpl-group-name").value.trim();
      if (!name) { showToast("请填写分组名称"); return; }
      const period = $("tpl-limit-period").value;
      const cost = Number($("tpl-limit-cost").value || 0);
      const tokens = Number($("tpl-limit-tokens").value || 0);
      const limit = period && (cost > 0 || tokens > 0)
        ? { period, cost: cost > 0 ? cost : 0, tokens: tokens > 0 ? Math.round(tokens) : 0, cacheReads: $("tpl-limit-cache-reads").checked }
        : null;

      msg.textContent = "正在写入 Magpie…";
      try {
        await api("POST", "api/groups/upsert", {
          name,
          models: parseLines($("tpl-models-raw").value),
          accounts: parseLines($("tpl-accounts-raw").value),
          quotas: $("tpl-quotas").checked,
          kinds: $("tpl-kinds").checked,
          maxConcurrency: Number($("tpl-max-concurrency").value || 0),
          noQueue: $("tpl-no-queue").checked,
          maxSessions: Number($("tpl-max-sessions").value || 0),
          limit,
          setAsDefault: $("tpl-set-default").checked,
          ensureAnchor: true,
        });
        msg.textContent = `分组「${name}」已保存并同步到 Magpie`;
        showToast(`模板分组「${name}」已保存`);
        await Promise.all([loadOverview(), loadGroupsAndModels()]);
      } catch (err) {
        msg.textContent = `保存失败：${err.message}`;
        showToast(err.message);
      }
    });

    // Members tab
    $("btn-reload-members").addEventListener("click", () => loadMembers());
    $("member-search").addEventListener("input", () => renderMembersTable());
    $("member-filter").addEventListener("change", () => renderMembersTable());
    $("btn-open-bind").addEventListener("click", () => { $("bind-panel").hidden = !$("bind-panel").hidden; });
    $("btn-close-bind").addEventListener("click", () => { $("bind-panel").hidden = true; });
    $("bind-member-id")?.addEventListener("change", () => syncBindMemberFields());
    $("btn-do-bind").addEventListener("click", async () => {
      const msg = $("bind-msg");
      msg.textContent = "关联中…";
      try {
        const memberId = $("bind-member-id")?.value ? Number($("bind-member-id").value) : null;
        await api("POST", "api/members/bind", {
          memberId,
          email: memberId ? "" : $("bind-email").value.trim(),
          displayName: memberId ? "" : $("bind-name").value.trim(),
          keyId: $("bind-key-id").value,
          label: $("bind-label")?.value?.trim() || "",
        });
        if (!memberId) {
          $("bind-email").value = "";
          $("bind-name").value = "";
        }
        $("bind-key-id").value = "";
        if ($("bind-label")) $("bind-label").value = "";
        msg.textContent = "已关联";
        showToast("已将现有网关 Key 关联至成员");
        await Promise.all([loadMembers(), loadOverview()]);
      } catch (err) {
        msg.textContent = err.message;
        showToast(err.message);
      }
    });

    $("btn-feishu-sync").addEventListener("click", async () => {
      const autoOff = $("cfg-feishu-auto-disable").checked;
      const ok = await confirmModal(
        "执行飞书离职巡检",
        autoOff
          ? "将调用飞书通讯录接口核查已绑定飞书的成员状态，若发现已离职或已冻结将自动停用其名下全部 Magpie 网关 Key。是否继续？"
          : "将调用飞书通讯录接口核查已绑定飞书的成员状态（当前未勾选自动停用，仅标记状态）。是否继续？",
        "开始巡检",
      );
      if (!ok) return;
      try {
        const r = await api("POST", "api/feishu/sync-offboarding", { disableResigned: autoOff });
        const resigned = (r.results || []).filter((x) => x.resigned).length;
        const disabled = (r.results || []).reduce((acc, x) => acc + Number(x.disabledCount ?? (x.disabledKey ? 1 : 0)), 0);
        const failed = (r.results || []).reduce((acc, x) => acc + (x.failedKeyIds || []).length, 0);
        showToast(
          `巡检完成：检查 ${r.checked} 人，异常/离职 ${resigned} 人，已停用 ${disabled} 把 Key` +
            (failed ? `；${failed} 把停用失败、目前仍可使用，系统会每分钟自动重试` : ""),
        );
        await Promise.all([loadMembers(), loadOverview()]);
      } catch (err) {
        showToast(`巡检失败：${err.message}`);
      }
    });

    // Channels tab
    $("smtp-preset").addEventListener("change", (ev) => {
      const presets = {
        ssl465: { port: 465, security: "smtps" },
        tls587: { port: 587, security: "starttls" },
        feishu: { host: "smtp.feishu.cn", port: 465, security: "smtps" },
        exmail: { host: "smtp.exmail.qq.com", port: 465, security: "smtps" },
        aliyun: { host: "smtp.qiye.aliyun.com", port: 465, security: "smtps" },
        office365: { host: "smtp.office365.com", port: 587, security: "starttls" },
        resend: { host: "smtp.resend.com", port: 465, security: "smtps" },
      };
      const p = presets[ev.target.value];
      if (!p) return;
      if (p.host) $("cfg-smtp-host").value = p.host;
      $("cfg-smtp-port").value = String(p.port);
      $("cfg-smtp-security").value = p.security;
    });

    $("btn-test-smtp").addEventListener("click", async () => {
      const to = $("smtp-test-to").value.trim();
      const msg = $("smtp-test-msg");
      if (!to) { showToast("请输入测试收件人邮箱"); return; }
      msg.textContent = "正在连接 SMTP 服务器发送测试邮件…";
      try {
        const smtp = {
          host: $("cfg-smtp-host").value.trim(),
          port: Number($("cfg-smtp-port").value || 465),
          security: $("cfg-smtp-security").value,
          user: $("cfg-smtp-user").value.trim(),
          fromName: $("cfg-smtp-from-name").value.trim(),
          fromAddress: $("cfg-smtp-from-addr").value.trim(),
          rejectUnauthorized: $("cfg-smtp-reject-unauth").checked,
        };
        if ($("cfg-smtp-pass").value) smtp.pass = $("cfg-smtp-pass").value;
        await api("POST", "api/test-smtp", { to, smtp });
        msg.textContent = `测试邮件已成功投递至 ${to}`;
        showToast("SMTP 测试邮件发送成功");
      } catch (err) {
        msg.textContent = `发送失败：${err.message}`;
        showToast(err.message);
      }
    });

    $("btn-test-feishu").addEventListener("click", async () => {
      const hint = $("hint-feishu-secret");
      try {
        const feishu = {
          platform: $("cfg-feishu-platform").value,
          appId: $("cfg-feishu-appid").value.trim(),
        };
        if ($("cfg-feishu-secret").value.trim()) feishu.appSecret = $("cfg-feishu-secret").value.trim();
        const r = await api("POST", "api/test-feishu", { feishu });
        hint.textContent = `飞书凭证验证成功（tenant_access_token 有效 ${r.expire}s）`;
        showToast("飞书凭证测试成功");
      } catch (err) {
        hint.textContent = `验证失败：${err.message}`;
        showToast(err.message);
      }
    });

    $("btn-save-channels").addEventListener("click", async () => {
      const msg = $("channels-save-msg");
      msg.textContent = "保存中…";
      try {
        const smtp = {
          host: $("cfg-smtp-host").value.trim(),
          port: Number($("cfg-smtp-port").value || 465),
          security: $("cfg-smtp-security").value,
          user: $("cfg-smtp-user").value.trim(),
          fromName: $("cfg-smtp-from-name").value.trim(),
          fromAddress: $("cfg-smtp-from-addr").value.trim(),
          rejectUnauthorized: $("cfg-smtp-reject-unauth").checked,
        };
        if ($("cfg-smtp-pass").value) smtp.pass = $("cfg-smtp-pass").value;

        const feishu = {
          enabled: $("cfg-feishu-enabled").checked,
          platform: $("cfg-feishu-platform").value,
          appId: $("cfg-feishu-appid").value.trim(),
          redirectUri: $("cfg-feishu-redirect").value.trim(),
          allowedTenantKeys: parseLines($("cfg-feishu-tenants").value),
          requireEmailDomain: $("cfg-feishu-req-email").checked,
          oauthScopes: $("cfg-feishu-scopes").value.trim(),
          autoDisableOnResign: $("cfg-feishu-auto-disable").checked,
        };
        if ($("cfg-feishu-secret").value.trim()) feishu.appSecret = $("cfg-feishu-secret").value.trim();

        await api("POST", "api/config", {
          approvalRequired: $("cfg-approval-required").checked,
          registration: {
            allowedDomains: parseLines($("cfg-allowed-domains").value),
            externalEmailMode: $("cfg-external-email-mode").value,
            extraAllowedEmails: parseLines($("cfg-extra-emails").value),
            blockedEmails: parseLines($("cfg-blocked-emails").value),
            rejectPlusAlias: $("cfg-reject-plus").checked,
          },
          email: {
            enabled: $("cfg-email-enabled").checked,
            otpTtlSec: Number($("cfg-otp-ttl").value || 600),
            cooldownSec: Number($("cfg-otp-cooldown").value || 60),
            maxPerEmailHour: Number($("cfg-otp-hour-email").value || 5),
            smtp,
          },
          feishu,
        });
        msg.textContent = "全部通道与准入配置已保存";
        showToast("通道配置已保存");
        await loadOverview();
      } catch (err) {
        msg.textContent = `保存失败：${err.message}`;
        showToast(err.message);
      }
    });

    // Monitor & Alerts tab events
    $("btn-reload-monitor")?.addEventListener("click", () => loadMonitorStatus());
    $("mon-sched-models")?.addEventListener("input", () => {
      state.selectedSchedModels = new Set(parseLines($("mon-sched-models").value));
      renderSchedModelChips();
    });
    $("mon-pel-sched-models")?.addEventListener("input", () => {
      state.selectedPelicanModels = new Set(parseLines($("mon-pel-sched-models").value));
      renderPelicanModelChips();
    });

    const saveMonitorConfig = async (msgEl) => {
      if (msgEl) msgEl.textContent = "保存中…";
      try {
        await api("POST", "api/config", {
          hub: {
            redactAccounts: $("hub-redact-accounts").checked,
          },
          monitor: {
            enabled: $("mon-enabled").checked,
            adminEmails: parseLines($("mon-admin-emails").value),
            pollIntervalSec: Number($("mon-poll-sec").value || 60),
            alertCooldownMin: Number($("mon-cooldown-min").value || 120),
            allowMemberSubscribe: $("mon-allow-member-sub").checked,
            notifyOnRecovery: $("mon-notify-recovery").checked,
            notifyOnSwitch: $("mon-notify-switch").checked,
            pelicanAlertsEnabled: $("mon-pelican-alerts").checked,
            notifyOnError: $("mon-notify-error").checked,
            fingerprintUrl: $("mon-fp-url").value.trim(),
            schedule: {
              enabled: $("mon-sched-enabled").checked,
              intervalHours: Number($("mon-sched-hours").value || 6),
              models: parseLines($("mon-sched-models").value),
              perAccount: $("mon-sched-per-account").checked,
              api: $("mon-sched-api").value,
              deadlineSeconds: Number($("mon-sched-deadline").value || 180),
            },
            pelicanSchedule: {
              enabled: $("mon-pel-sched-enabled").checked,
              intervalHours: Number($("mon-pel-sched-hours").value || 6),
              models: parseLines($("mon-pel-sched-models").value),
              perAccount: $("mon-pel-sched-per-account").checked,
              concurrency: Number($("mon-pel-sched-concurrency").value || 1),
              timeoutSeconds: Number($("mon-pel-sched-timeout").value || 300),
              api: $("mon-pel-sched-api").value,
            },
          },
        });
        if (msgEl) msgEl.textContent = "监控与定时配置已保存";
        showToast("监控与告警配置已保存");
        await Promise.all([loadOverview(), loadMonitorStatus()]);
      } catch (err) {
        if (msgEl) msgEl.textContent = `保存失败：${err.message}`;
        showToast(err.message);
      }
    };

    $("btn-save-monitor")?.addEventListener("click", () => saveMonitorConfig($("mon-save-msg")));
    $("btn-save-pel-monitor")?.addEventListener("click", () => saveMonitorConfig($("mon-pel-save-msg")));

    $("btn-run-pel-now")?.addEventListener("click", async () => {
      const models = parseLines($("mon-pel-sched-models").value);
      if (!models.length) {
        showToast("请先勾选或填写至少一个鹈鹕目标模型");
        return;
      }
      const perAccount = $("mon-pel-sched-per-account").checked;
      const ok = await confirmModal(
        "立即执行鹈鹕按账号巡检",
        `将向本机 Magpie 网关提交 ${models.length} 个模型${perAccount ? "（按每个活跃账号分别钉住执行）" : ""}的鹈鹕动画生成任务，会消耗对应账号一定输出配额。确认继续？`,
        "立即执行",
      );
      if (!ok) return;
      const msg = $("mon-pel-save-msg");
      msg.textContent = "正在启动后台巡检批次…";
      try {
        const r = await api("POST", "api/monitor/pelican/run", { models, perAccount });
        msg.textContent = `已启动批次 ${r.batchId}（共 ${r.targets?.length || 0} 个目标，后台执行中）`;
        showToast("已触发鹈鹕按账号巡检，完成后自动更新存档并判告警");
        await loadMonitorStatus();
      } catch (err) {
        msg.textContent = `启动失败：${err.message}`;
        showToast(err.message);
      }
    });

    $("btn-test-alert")?.addEventListener("click", async () => {
      const msg = $("mon-test-msg");
      const to = $("mon-test-to").value.trim();
      msg.textContent = "正在发送测试告警邮件…";
      try {
        const r = await api("POST", "api/monitor/test-alert", { to });
        msg.textContent = `测试告警邮件已发送至 ${r.to}`;
        showToast("测试告警邮件发送成功");
        await loadMonitorStatus();
      } catch (err) {
        msg.textContent = `发送失败：${err.message}`;
        showToast(err.message);
      }
    });

    $("btn-run-fp-now")?.addEventListener("click", async () => {
      const models = parseLines($("mon-sched-models").value);
      if (!models.length) {
        showToast("请先勾选或填写至少一个目标模型");
        return;
      }
      const perAccount = $("mon-sched-per-account").checked;
      const ok = await confirmModal(
        "立即执行模型指纹检测",
        `将立即向本机指纹插件提交 ${models.length} 个模型${perAccount ? "（按活跃账号展开）" : ""}的检测任务，会消耗少量对应模型额度。确认继续？`,
        "立即检测",
      );
      if (!ok) return;
      const msg = $("mon-save-msg");
      msg.textContent = "正在提交指纹批次…";
      try {
        const r = await api("POST", "api/monitor/fingerprint/run", { models, perAccount });
        msg.textContent = `已提交指纹批次 ${String(r.jobId || "").slice(0, 8)}（共 ${r.targets?.length || 0} 个目标）`;
        showToast("已触发模型指纹检测任务");
        await loadMonitorStatus();
      } catch (err) {
        msg.textContent = `触发失败：${err.message}`;
        showToast(err.message);
      }
    });

    $("btn-check-monitor-now")?.addEventListener("click", async () => {
      try {
        const r = await api("POST", "api/monitor/check-now", {});
        showToast(`扫盘完成：发现 ${r.events?.length || 0} 条状态变化，发送 ${r.sent || 0} 封告警邮件`);
        await Promise.all([loadOverview(), loadMonitorStatus()]);
      } catch (err) {
        showToast(err.message);
      }
    });

    $("btn-reload-audits").addEventListener("click", () => loadAudits());
  }

  initTheme();
  bindEvents();
  loadOverview();
})();
