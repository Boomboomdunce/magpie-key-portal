(() => {
  "use strict";

  const state = {
    pub: null,
    session: null,
    revealedSecret: "",
    revealedKeyName: "",
    cooldownTimer: null,
    cooldownLeft: 0,
    activePortalTab: "keys",
    hubOverview: null,
    subscription: null,
    selectedSubModels: new Set(),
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
      $("modal-card")?.classList.remove("modal-wide");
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

  function fmtTimeShort(val) {
    if (!val) return "—";
    const ms = typeof val === "number" ? val : Date.parse(val);
    if (!Number.isFinite(ms) || ms <= 0) return "—";
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function fmtTimeFull(val) {
    if (!val) return "—";
    const ms = typeof val === "number" ? val : Date.parse(val);
    if (!Number.isFinite(ms) || ms <= 0) return "—";
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function fmtDuration(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return "—";
    if (n < 1000) return `${Math.round(n)}ms`;
    if (n < 60_000) return `${(n / 1000).toFixed(1)}s`;
    const m = Math.floor(n / 60_000);
    const s = Math.round((n % 60_000) / 1000);
    return `${m}m ${s}s`;
  }

  function fmtBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return "";
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function fmtInterval(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return "";
    const mins = Math.round(n / 60_000);
    if (mins < 60) return `每 ${mins}m`;
    const hrs = n / 3_600_000;
    return Number.isInteger(hrs) ? `每 ${hrs}h` : `每 ${hrs.toFixed(1)}h`;
  }

  function fpVerdictMeta(verdict) {
    if (verdict === "match") return { cls: "badge-success", label: "正常", dot: "match" };
    if (verdict === "suspect") return { cls: "badge-danger", label: "疑似降级", dot: "suspect" };
    if (verdict === "error") return { cls: "badge-warning", label: "异常", dot: "error" };
    return { cls: "badge-neutral", label: "不确定", dot: "uncertain" };
  }

  function avgSampleTtft(samples) {
    const vals = (samples || []).map((s) => Number(s?.firstByteMs)).filter((v) => Number.isFinite(v) && v > 0);
    if (!vals.length) return null;
    return vals.reduce((a, b) => a + b, 0) / vals.length;
  }

  function closePortalModal() {
    $("modal-backdrop").hidden = true;
    $("modal-body").innerHTML = "";
    $("modal-card")?.classList.remove("modal-wide");
  }

  function fmtResetRelative(val) {
    if (!val) return "";
    const ms = typeof val === "number" ? val : Date.parse(val);
    if (!Number.isFinite(ms) || ms <= 0) return "";
    const diffMin = Math.round((ms - Date.now()) / 60_000);
    if (diffMin <= 0) return "即将重置";
    if (diffMin < 60) return `${diffMin} 分钟后重置`;
    const h = Math.floor(diffMin / 60);
    const m = diffMin % 60;
    if (h < 24) return m ? `${h}h${m}m 后重置` : `${h} 小时后重置`;
    const days = Math.floor(h / 24);
    const rh = h % 24;
    return rh ? `${days}天${rh}h 后重置` : `${days} 天后重置`;
  }

  function normalizeQuotaWindows(card) {
    const wins = Array.isArray(card.windows) ? card.windows : [];
    if (!wins.some((w) => w && w.pool)) return wins;
    const byPool = new Map();
    const out = [];
    for (const w of wins) {
      if (!w) continue;
      if (!w.pool) { out.push(w); continue; }
      const existing = byPool.get(w.pool);
      const used = Number(w.used || 0);
      if (!existing) {
        const merged = { ...w, name: w.pool };
        byPool.set(w.pool, merged);
        out.push(merged);
      } else if (used > Number(existing.used || 0)) {
        existing.used = used;
        existing.resetsAt = w.resetsAt || existing.resetsAt;
      }
    }
    return out;
  }

  function buildPelicanSrcDoc(kind, code) {
    if (kind === "svg") {
      return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;width:100%;height:100%;display:grid;place-items:center;background:#0d1117;overflow:hidden;}svg{max-width:100%;max-height:100%;}</style></head><body>${code}</body></html>`;
    }
    return code;
  }

  function openPelicanModal(pelItem, initialVersionId = "") {
    const versions = pelItem.versions || [];
    let curIdx = Math.max(0, versions.findIndex((v) => v.id === initialVersionId));
    $("modal-card")?.classList.add("modal-wide");
    $("modal-title").textContent = `鹈鹕动画预览：${pelItem.model?.name || pelItem.model?.id}`;
    const verOptionsHtml = versions.length > 1
      ? `<select id="pel-ver-select">${versions.map((v, idx) => {
          const label = [
            `#${idx + 1}${idx === 0 ? " (最新)" : ""}`,
            v.account || "默认路由",
            fmtTimeShort(v.savedAt || v.checkedAt),
            v.title || "",
            v.size ? fmtBytes(v.size) : "",
          ].filter(Boolean).join(" · ");
          return `<option value="${idx}" ${idx === curIdx ? "selected" : ""}>${esc(label)}</option>`;
        }).join("")}</select>`
      : "";
    $("modal-body").innerHTML = `
      <div class="pel-toolbar">
        <div class="muted-xs" id="pel-modal-meta">加载动画中…</div>
        ${verOptionsHtml}
      </div>
      <div class="pelican-frame-wrap">
        <iframe id="pel-modal-iframe" class="pelican-frame" sandbox="allow-scripts" referrerpolicy="no-referrer" src="artwork-frame"></iframe>
      </div>
    `;
    const frame = $("pel-modal-iframe");
    const frameReady = new Promise((resolve) => frame.addEventListener("load", resolve, { once: true }));

    const act = $("modal-actions");
    act.innerHTML = "";
    const histBtn = document.createElement("button");
    histBtn.type = "button";
    histBtn.className = "btn btn-ghost btn-sm";
    histBtn.textContent = `巡检历史 (${(pelItem.history || []).length})`;
    histBtn.hidden = !(pelItem.history || []).length;
    histBtn.addEventListener("click", () => openPelicanHistoryModal(pelItem));
    const prevBtn = document.createElement("button");
    prevBtn.type = "button";
    prevBtn.className = "btn btn-secondary btn-sm";
    prevBtn.textContent = "◀ 更早一版";
    const nextBtn = document.createElement("button");
    nextBtn.type = "button";
    nextBtn.className = "btn btn-secondary btn-sm";
    nextBtn.textContent = "更新一版 ▶";
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "btn btn-primary btn-sm";
    closeBtn.textContent = "关闭";
    closeBtn.addEventListener("click", closePortalModal);

    const loadVer = async () => {
      const v = versions[curIdx];
      const vid = v ? v.id : "latest";
      const sel = $("pel-ver-select");
      if (sel) sel.value = String(curIdx);
      prevBtn.disabled = curIdx >= versions.length - 1;
      nextBtn.disabled = curIdx <= 0;
      prevBtn.hidden = versions.length <= 1;
      nextBtn.hidden = versions.length <= 1;
      $("pel-modal-meta").textContent = "正在加载作品…";
      try {
        const qs = `model=${encodeURIComponent(pelItem.model.id)}&version=${encodeURIComponent(vid)}`;
        const art = await api("GET", `api/hub/pelican-artwork?${qs}`);
        await frameReady;
        // "*": the frame's origin is opaque. Its window is gone when the modal moved on meanwhile.
        frame.contentWindow?.postMessage(buildPelicanSrcDoc(art.kind, art.code), "*");
        const verTag = versions.length ? `版本 ${curIdx + 1}/${versions.length}` : "最新版";
        const srcTag = art.source === "scheduled" ? "定时巡检" : art.source ? "手动触发" : "";
        $("pel-modal-meta").textContent = [
          verTag,
          v?.account || art.account || "默认路由",
          art.title || "",
          fmtTimeFull(art.savedAt || art.checkedAt),
          art.durationMs ? `耗时 ${fmtDuration(art.durationMs)}` : "",
          art.size ? fmtBytes(art.size) : "",
          srcTag,
        ].filter(Boolean).join(" · ");
      } catch (err) {
        $("pel-modal-meta").textContent = `加载失败：${err.message}`;
      }
    };

    $("pel-ver-select")?.addEventListener("change", (e) => {
      curIdx = Number(e.target.value || 0);
      loadVer();
    });
    prevBtn.addEventListener("click", () => { if (curIdx < versions.length - 1) { curIdx++; loadVer(); } });
    nextBtn.addEventListener("click", () => { if (curIdx > 0) { curIdx--; loadVer(); } });
    act.append(histBtn, prevBtn, nextBtn, closeBtn);
    $("modal-backdrop").hidden = false;
    loadVer();
  }

  function renderFpRunDetailCard(r, openByDefault = false) {
    const vm = fpVerdictMeta(r.verdict);
    const probStr = typeof r.probability === "number" ? `${(r.probability * 100).toFixed(1)}%` : "";
    const scoreStr = typeof r.score === "number" ? `score ${r.score.toFixed(3)}` : "";
    const accBadge = r.account
      ? `<span class="badge ${r.accountActive === true ? "badge-success" : r.accountActive === false ? "badge-warning" : "badge-neutral"}">${esc(r.account)}${r.accountActive === true ? " · 启用" : r.accountActive === false ? " · 已停" : ""}</span>`
      : `<span class="badge badge-neutral">默认路由</span>`;

    const cands = Array.isArray(r.candidates) ? r.candidates : [];
    const candHtml = cands.length
      ? `
        <div>
          <div class="muted-xs" style="margin-bottom:5px;font-weight:600;">候选模型置信度分布（Top ${cands.length}）</div>
          <div class="cand-list">
            ${cands.map((c, idx) => {
              const pct = typeof c.probability === "number" ? Math.max(0, Math.min(100, c.probability * 100)) : 0;
              const isExp = r.expected && String(c.model || "").toLowerCase() === String(r.expected).toLowerCase();
              const barCls = isExp ? "match" : (idx === 0 && r.verdict === "suspect" ? "suspect" : "");
              return `
                <div class="cand-row">
                  <span class="mono" style="${isExp ? "font-weight:700;" : ""}">${esc(c.displayName || c.model || "—")}${isExp ? " ✓" : ""}</span>
                  <div class="cand-bar-track"><div class="cand-bar-fill ${barCls}" style="width:${pct.toFixed(1)}%"></div></div>
                  <span class="mono muted-xs">${pct.toFixed(1)}%${c.score != null ? ` (${c.score})` : ""}</span>
                </div>
              `;
            }).join("")}
          </div>
        </div>
      `
      : "";

    const samples = Array.isArray(r.samples) ? r.samples : [];
    const sampleHtml = samples.length
      ? `
        <div>
          <div class="muted-xs" style="margin-bottom:5px;font-weight:600;">逐样本明细（${samples.length} 个样本）</div>
          <div class="table-wrap">
            <table class="sample-table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>状态</th>
                  <th>返回模型</th>
                  <th>首字延迟</th>
                  <th>采样长度</th>
                  <th>异常</th>
                </tr>
              </thead>
              <tbody>
                ${samples.map((s) => `
                  <tr>
                    <td class="mono">${esc(s.index)}</td>
                    <td><span class="badge ${s.state === "complete" || s.state === "completed" ? "badge-success" : "badge-warning"}">${esc(s.state || "—")}</span></td>
                    <td class="mono">${esc(s.responseModel || "—")}</td>
                    <td class="mono">${s.firstByteMs != null ? fmtDuration(s.firstByteMs) : "—"}</td>
                    <td class="mono">${s.count != null ? `${s.count}${s.expectedCount != null ? ` / ${s.expectedCount}` : ""}` : "—"}</td>
                    <td style="color:var(--danger);white-space:normal;">${esc(s.error || "—")}</td>
                  </tr>
                `).join("")}
              </tbody>
            </table>
          </div>
        </div>
      `
      : "";

    const metaBits = [
      r.expected ? `预期：${r.expected}` : "",
      r.decision ? `判定类型：${r.decision}` : "",
      r.api ? `协议：${r.api}` : "",
      r.effort ? `推理强度：${r.effort}` : "",
      r.durationMs ? `总耗时：${fmtDuration(r.durationMs)}` : "",
      r.jobId ? `批次：#${r.jobId}` : "",
    ].filter(Boolean);

    return `
      <details class="hist-run-card"${openByDefault ? " open" : ""}>
        <summary>
          <div class="hist-mini-left">
            <span class="badge ${vm.cls}">${esc(vm.label)}</span>
            <span class="mono" style="font-weight:600;">${esc(r.prediction || r.error || "无预测结果")}</span>
            ${probStr ? `<span class="mono muted-xs">${esc(probStr)}${scoreStr ? ` · ${esc(scoreStr)}` : ""}</span>` : ""}
            ${accBadge}
          </div>
          <div class="hist-mini-right mono">
            ${r.durationMs ? `<span>${esc(fmtDuration(r.durationMs))}</span>` : ""}
            <span>${esc(fmtTimeFull(r.checkedAt))}</span>
          </div>
        </summary>
        <div class="hist-run-detail">
          <div class="muted-xs mono">${esc(metaBits.join(" · "))}</div>
          ${r.error ? `<div class="banner banner-danger" style="margin:0;padding:8px 10px;"><div>${esc(r.error)}</div></div>` : ""}
          ${candHtml}
          ${sampleHtml}
        </div>
      </details>
    `;
  }

  function openFingerprintHistoryModal(fpItem, focusRunId = "") {
    const history = Array.isArray(fpItem.history) ? fpItem.history : [];
    const accStats = Array.isArray(fpItem.accountsSummary) ? fpItem.accountsSummary : [];
    let activeAccFilter = "__all__";

    $("modal-card")?.classList.add("modal-wide");
    $("modal-title").textContent = `模型指纹检测历史：${fpItem.model}（共 ${fpItem.totalRuns || history.length} 次）`;

    const renderBody = () => {
      const filtered = activeAccFilter === "__all__"
        ? history
        : history.filter((r) => (r.account || "__default__") === activeAccFilter);
      const pillsHtml = accStats.length > 1
        ? `
          <div class="acc-stat-grid">
            <button type="button" class="acc-stat-pill${activeAccFilter === "__all__" ? " active" : ""}" data-acc-filter="__all__">
              <span>全部记录</span>
              <span class="badge badge-neutral">${history.length}</span>
            </button>
            ${accStats.map((a) => `
              <button type="button" class="acc-stat-pill${activeAccFilter === a.key ? " active" : ""}" data-acc-filter="${esc(a.key)}">
                <span class="mono">${esc(a.account || "默认路由")}</span>
                ${a.accountActive === true ? `<span class="badge badge-success">启用</span>` : a.accountActive === false ? `<span class="badge badge-warning">已停</span>` : ""}
                <span class="muted-xs mono">${a.matchCount}正 / ${a.suspectCount}降${a.errorCount ? ` / ${a.errorCount}错` : ""}</span>
              </button>
            `).join("")}
          </div>
        `
        : accStats.length === 1
          ? `<div class="muted-xs" style="margin-bottom:8px;">统计：共 ${accStats[0].totalRuns} 次（正常 ${accStats[0].matchCount} · 疑似降级 ${accStats[0].suspectCount} · 异常 ${accStats[0].errorCount}）；点击任意记录可展开候选分布与样本延迟明细。</div>`
          : "";

      const listHtml = filtered.length
        ? filtered.map((r, idx) => renderFpRunDetailCard(r, focusRunId ? r.runId === focusRunId : idx === 0)).join("")
        : `<div class="muted-sm" style="padding:12px 0;">当前筛选条件下暂无历史记录。</div>`;

      $("modal-body").innerHTML = `${pillsHtml}<div class="hist-modal-scroll">${listHtml}</div>`;
      $("modal-body").querySelectorAll("[data-acc-filter]").forEach((btn) => {
        btn.addEventListener("click", () => {
          activeAccFilter = btn.dataset.accFilter || "__all__";
          focusRunId = "";
          renderBody();
        });
      });
    };

    const act = $("modal-actions");
    act.innerHTML = "";
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "btn btn-primary btn-sm";
    closeBtn.textContent = "关闭";
    closeBtn.addEventListener("click", closePortalModal);
    act.append(closeBtn);
    $("modal-backdrop").hidden = false;
    renderBody();
  }

  function openPelicanHistoryModal(pelItem) {
    const history = Array.isArray(pelItem.history) ? pelItem.history : [];
    const versions = Array.isArray(pelItem.versions) ? pelItem.versions : [];
    const accStats = Array.isArray(pelItem.accountsSummary) ? pelItem.accountsSummary : [];
    const sched = pelItem.schedule || {};
    const schedText = sched.enabled
      ? `定时巡检已开启（${sched.perAccount ? "按启用账号 · " : ""}${fmtInterval(sched.intervalMs) || "周期运行"}${sched.nextRunAt ? ` · 下次 ${fmtTimeShort(sched.nextRunAt)}` : ""}）`
      : "定时巡检未开启";
    let activeAccFilter = "__all__";

    $("modal-card")?.classList.add("modal-wide");
    $("modal-title").textContent = `鹈鹕巡检历史：${pelItem.model?.id || ""}（共 ${pelItem.totalHistory || history.length} 次 · ${versions.length} 个存档）`;

    const renderBody = () => {
      const filtered = activeAccFilter === "__all__"
        ? history
        : history.filter((h) => (h.account || "__default__") === activeAccFilter);

      const pillsHtml = accStats.length > 1
        ? `
          <div class="acc-stat-grid">
            <button type="button" class="acc-stat-pill${activeAccFilter === "__all__" ? " active" : ""}" data-pel-acc="__all__">
              <span>全部记录</span>
              <span class="badge badge-neutral">${history.length}</span>
            </button>
            ${accStats.map((a) => `
              <button type="button" class="acc-stat-pill${activeAccFilter === a.key ? " active" : ""}" data-pel-acc="${esc(a.key)}">
                <span class="mono">${esc(a.account || "默认路由")}</span>
                ${a.accountActive === true ? `<span class="badge badge-success">启用</span>` : a.accountActive === false ? `<span class="badge badge-warning">已停</span>` : ""}
                <span class="muted-xs mono">${a.completedCount}正 / ${a.failedCount}败</span>
              </button>
            `).join("")}
          </div>
        `
        : "";

      const rowsHtml = filtered.length
        ? filtered.map((h) => {
            const ok = h.status === "completed";
            const srcLabel = h.source === "scheduled" ? "定时巡检" : h.source ? "手动触发" : "巡检";
            const accBadge = h.account
              ? `<span class="badge ${h.accountActive === true ? "badge-success" : h.accountActive === false ? "badge-warning" : "badge-neutral"}">${esc(h.account)}${h.accountActive === true ? " · 启用" : h.accountActive === false ? " · 已停" : ""}</span>`
              : `<span class="badge badge-neutral">默认路由</span>`;
            return `
              <div class="hist-mini-row" style="padding:8px 10px;">
                <div class="hist-mini-left">
                  <span class="badge ${ok ? "badge-success" : "badge-danger"}">${esc(ok ? "正常" : (h.status || "失败"))}</span>
                  ${accBadge}
                  <span class="badge badge-neutral">${esc(srcLabel)}</span>
                  <strong style="font-size:12.5px;">${esc(h.artworkTitle || (ok ? "动画生成成功" : (h.error || "执行失败")))}</strong>
                </div>
                <div class="hist-mini-right mono">
                  ${h.durationMs ? `<span>${esc(fmtDuration(h.durationMs))}</span>` : ""}
                  <span>${esc(fmtTimeFull(h.endedAt || h.startedAt))}</span>
                  ${h.versionId ? `<button type="button" class="btn btn-secondary btn-xs" data-play-ver="${esc(h.versionId)}">播放该版</button>` : ""}
                </div>
              </div>
            `;
          }).join("")
        : `<div class="muted-sm">当前筛选条件下暂无巡检历史记录。</div>`;

      $("modal-body").innerHTML = `
        <div class="muted-xs" style="margin-bottom:8px;">${esc(schedText)}</div>
        ${pillsHtml}
        <div class="hist-modal-scroll">${rowsHtml}</div>
      `;
      $("modal-body").querySelectorAll("[data-pel-acc]").forEach((btn) => {
        btn.addEventListener("click", () => {
          activeAccFilter = btn.dataset.pelAcc || "__all__";
          renderBody();
        });
      });
      $("modal-body").querySelectorAll("[data-play-ver]").forEach((btn) => {
        btn.addEventListener("click", () => openPelicanModal(pelItem, btn.dataset.playVer));
      });
    };

    renderBody();

    const act = $("modal-actions");
    act.innerHTML = "";
    if (pelItem.hasArtwork) {
      const playLatest = document.createElement("button");
      playLatest.type = "button";
      playLatest.className = "btn btn-secondary btn-sm";
      playLatest.textContent = "预览最新动画";
      playLatest.addEventListener("click", () => openPelicanModal(pelItem));
      act.append(playLatest);
    }
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "btn btn-primary btn-sm";
    closeBtn.textContent = "关闭";
    closeBtn.addEventListener("click", closePortalModal);
    act.append(closeBtn);
    $("modal-backdrop").hidden = false;
  }

  function switchPortalTab(tab) {
    state.activePortalTab = tab;
    document.querySelectorAll("[data-ptab]").forEach((b) => {
      b.classList.toggle("active", b.dataset.ptab === tab);
    });
    $("ppanel-keys").hidden = tab !== "keys";
    $("ppanel-overview").hidden = tab !== "overview";
    $("ppanel-alerts").hidden = tab !== "alerts";
    $("portal-wrap")?.classList.toggle("wide", tab === "overview");
    if (tab === "overview") loadMemberHubOverview();
    if (tab === "alerts") loadMemberSubscription();
  }

  async function loadMemberHubOverview(force = false) {
    if (!force && state.hubOverview) {
      renderMemberHubOverview(state.hubOverview);
      return;
    }
    try {
      const data = await api("GET", "api/hub/overview");
      state.hubOverview = data;
      renderMemberHubOverview(data);
    } catch (err) {
      $("hub-fp-list").innerHTML = `<div class="muted-sm" style="color:var(--danger);">${esc(err.message)}</div>`;
    }
  }

  function renderMemberHubOverview(d) {
    const models = d.models || [];
    const fps = d.quality?.fingerprints || [];
    const pels = d.quality?.pelicans || [];
    const cards = d.quotas?.cards || [];
    const suspectCnt = fps.filter((f) => f.verdict === "suspect").length;

    $("hub-kpi-models").textContent = String(models.length);
    $("hub-kpi-fp").textContent = suspectCnt > 0 ? `${suspectCnt} 疑似降级` : `${fps.length} 正常`;
    $("hub-kpi-fp").style.color = suspectCnt > 0 ? "var(--danger)" : "var(--success)";
    $("hub-kpi-pelican").textContent = String(pels.length);
    $("hub-kpi-quotas").textContent = d.quotas?.allowed ? `${cards.length} 张` : "未开放";

    const fpBadge = $("ptab-fp-badge");
    if (fpBadge) {
      fpBadge.textContent = String(suspectCnt);
      fpBadge.hidden = suspectCnt === 0;
      fpBadge.className = "tab-count warn";
    }

    // Fingerprints (with top candidates, 24-run visual strip, recent 5 runs, and full history modal)
    const fpWrap = $("hub-fp-list");
    if (!fps.length) {
      fpWrap.innerHTML = `<div class="muted-sm">当前可用模型暂无指纹检测记录。</div>`;
    } else {
      fpWrap.innerHTML = "";
      for (const f of fps) {
        const card = document.createElement("div");
        card.className = "hub-item";
        const l = f.latest || {};
        const vm = fpVerdictMeta(f.verdict);
        const history = Array.isArray(f.history) ? f.history : [];
        const prob = typeof l.probability === "number" ? ` (${(l.probability * 100).toFixed(1)}%)` : "";
        const scoreStr = typeof l.score === "number" ? ` · score ${l.score.toFixed(3)}` : "";
        const ttft = avgSampleTtft(l.samples);
        const topCands = (l.candidates || []).slice(0, 3)
          .map((c) => `${c.displayName || c.model} ${typeof c.probability === "number" ? `${(c.probability * 100).toFixed(1)}%` : ""}`.trim())
          .join(" · ");
        const metaParts = [
          fmtTimeShort(l.checkedAt),
          l.durationMs ? `耗时 ${fmtDuration(l.durationMs)}` : "",
          l.api || "",
          l.sampleCount ? `${l.sampleCount} 样本${ttft ? ` (TTFT ${fmtDuration(ttft)})` : ""}` : "",
          l.account ? `${l.account}${l.accountActive === false ? " [已停]" : ""}` : "默认路由",
        ].filter(Boolean);

        // Old -> New trend strip (last 24 runs)
        const stripRuns = history.slice(0, 24).reverse();
        const stripHtml = stripRuns.length
          ? `<div class="hist-strip" title="近 ${stripRuns.length} 次检测趋势（从旧到新，点击查看详情）">${stripRuns.map((r) => {
              const rvm = fpVerdictMeta(r.verdict);
              const rp = typeof r.probability === "number" ? ` ${(r.probability * 100).toFixed(1)}%` : "";
              const tip = `${fmtTimeFull(r.checkedAt)} · ${rvm.label} · ${r.prediction || r.error || "—"}${rp}${r.account ? ` · ${r.account}` : ""}`;
              return `<button type="button" class="hist-dot ${rvm.dot}" data-fp-run="${esc(r.runId)}" title="${esc(tip)}"></button>`;
            }).join("")}</div>`
          : "";

        const miniRuns = history.slice(0, 5);
        const miniHtml = miniRuns.length
          ? `<div class="hist-mini-list">${miniRuns.map((r) => {
              const rvm = fpVerdictMeta(r.verdict);
              const rp = typeof r.probability === "number" ? ` (${(r.probability * 100).toFixed(1)}%)` : "";
              return `
                <div class="hist-mini-row" style="cursor:pointer;" data-fp-run="${esc(r.runId)}" title="点击展开该次候选分布与样本明细">
                  <div class="hist-mini-left">
                    <span class="badge ${rvm.cls}">${esc(rvm.label)}</span>
                    <span class="mono">${esc(r.prediction || r.error || "—")}${esc(rp)}</span>
                    ${r.account ? `<span class="muted-xs mono">${esc(r.account)}${r.accountActive === false ? " (已停)" : ""}</span>` : ""}
                  </div>
                  <div class="hist-mini-right mono">
                    ${r.durationMs ? `<span>${esc(fmtDuration(r.durationMs))}</span>` : ""}
                    <span>${esc(fmtTimeShort(r.checkedAt))}</span>
                  </div>
                </div>
              `;
            }).join("")}</div>`
          : "";

        const fpActives = Array.isArray(f.activeAccounts) ? f.activeAccounts : [];
        const fpBadCnt = fpActives.filter((a) => a.verdict === "suspect").length;
        const fpAccBadges = fpActives.length > 1
          ? `<div style="display:flex;gap:5px;flex-wrap:wrap;margin-top:4px;">${fpActives.map((a) => {
              const avm = fpVerdictMeta(a.verdict);
              return `<span class="badge ${avm.cls}" title="${esc(`${a.account || "默认"} · ${a.prediction || a.error || "—"}`)}">${esc(a.account || "默认")}：${esc(avm.label)}</span>`;
            }).join("")}</div>`
          : "";
        const fpScopeTag = fpActives.length > 1 && fpBadCnt > 0
          ? `<span class="badge badge-danger">${fpBadCnt}/${fpActives.length} 账号降级</span>`
          : "";

        card.innerHTML = `
          <div class="hub-item-head">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <strong class="mono" style="font-size:13px;">${esc(f.model)}</strong>
              <span class="badge ${vm.cls}">${esc(vm.label)}</span>
              ${fpScopeTag}
            </div>
            <button type="button" class="btn btn-secondary btn-xs" data-fp-hist="1">历史详情 (${f.totalRuns || history.length})</button>
          </div>
          <div class="mono" style="font-size:12.5px;">
            ${l.prediction ? `预测：<strong>${esc(l.prediction)}</strong>${esc(prob)}<span class="muted-xs">${esc(scoreStr)}</span>` : `<span style="color:var(--danger);">${esc(l.error || "无预测结果")}</span>`}
          </div>
          ${topCands ? `<div class="muted-xs mono">候选分布：${esc(topCands)}</div>` : ""}
          ${fpAccBadges}
          <div class="muted-xs">${esc(metaParts.join(" · "))}</div>
          ${stripHtml}
          ${miniHtml}
        `;
        card.querySelector("[data-fp-hist]")?.addEventListener("click", () => openFingerprintHistoryModal(f));
        card.querySelectorAll("[data-fp-run]").forEach((el) => {
          el.addEventListener("click", () => openFingerprintHistoryModal(f, el.dataset.fpRun));
        });
        fpWrap.appendChild(card);
      }
    }

    // Pelicans (with schedule, 24-run visual strip, recent 5 runs with direct play buttons, and full history modal)
    const pelWrap = $("hub-pelican-list");
    if (!pels.length) {
      pelWrap.innerHTML = `<div class="muted-sm">当前可用模型暂无鹈鹕动画实测记录。</div>`;
    } else {
      pelWrap.innerHTML = "";
      for (const p of pels) {
        const card = document.createElement("div");
        card.className = "hub-item";
        const ok = p.status === "completed";
        const history = Array.isArray(p.history) ? p.history : [];
        const versions = Array.isArray(p.versions) ? p.versions : [];
        const sched = p.schedule || {};
        const pelActives = Array.isArray(p.activeAccounts) ? p.activeAccounts : [];
        const pelBadCnt = pelActives.filter((a) => a.status && a.status !== "completed" && a.status !== "idle" && a.status !== "running").length;
        const pelAccBadges = pelActives.length > 0
          ? `<div style="display:flex;gap:5px;flex-wrap:wrap;margin-top:4px;">${pelActives.map((a) => {
              const aOk = a.status === "completed";
              return `<span class="badge ${aOk ? "badge-success" : "badge-danger"}" title="${esc(`${a.account || "默认"} · ${a.artworkTitle || a.error || "—"}`)}">${esc(a.account || "默认")}：${aOk ? "正常" : "失败"}</span>`;
            }).join("")}</div>`
          : "";
        const pelScopeTag = pelActives.length > 1 && pelBadCnt > 0
          ? `<span class="badge badge-danger">${pelBadCnt}/${pelActives.length} 账号异常</span>`
          : "";

        const metaParts = [
          p.artworkKind ? p.artworkKind.toUpperCase() : "",
          p.artworkSize ? fmtBytes(p.artworkSize) : "",
          fmtTimeShort(p.checkedAt),
          `${versions.length} 个存档`,
          sched.enabled ? `${sched.perAccount ? "按账号 · " : ""}${fmtInterval(sched.intervalMs) || "定时"}${sched.nextRunAt ? ` · 下次 ${fmtTimeShort(sched.nextRunAt)}` : ""}` : "",
        ].filter(Boolean);

        const stripRuns = history.slice(0, 24).reverse();
        const stripHtml = stripRuns.length
          ? `<div class="hist-strip" title="近 ${stripRuns.length} 次巡检趋势（从旧到新）">${stripRuns.map((h) => {
              const hOk = h.status === "completed";
              const tip = `${fmtTimeFull(h.endedAt || h.startedAt)} · ${hOk ? "正常" : (h.status || "失败")}${h.account ? ` · ${h.account}` : ""}${h.durationMs ? ` · ${fmtDuration(h.durationMs)}` : ""}${h.artworkTitle ? ` · ${h.artworkTitle}` : ""}`;
              return `<button type="button" class="hist-dot ${hOk ? "completed" : "failed"}" data-pel-dot="${esc(h.versionId || "")}" title="${esc(tip)}"></button>`;
            }).join("")}</div>`
          : "";

        const miniRuns = history.slice(0, 5);
        const miniHtml = miniRuns.length
          ? `<div class="hist-mini-list">${miniRuns.map((h) => {
              const hOk = h.status === "completed";
              const srcTag = h.source === "scheduled" ? "定时" : h.source ? "手动" : "";
              return `
                <div class="hist-mini-row">
                  <div class="hist-mini-left">
                    <span class="badge ${hOk ? "badge-success" : "badge-danger"}">${esc(hOk ? "正常" : (h.status || "失败"))}</span>
                    ${h.account ? `<span class="muted-xs mono">${esc(h.account)}${h.accountActive === false ? " (已停)" : ""}</span>` : ""}
                    ${srcTag ? `<span class="muted-xs">${esc(srcTag)}</span>` : ""}
                    <span style="overflow:hidden;text-overflow:ellipsis;">${esc(h.artworkTitle || (hOk ? "生成成功" : (h.error || "失败")))}</span>
                  </div>
                  <div class="hist-mini-right mono">
                    ${h.durationMs ? `<span>${esc(fmtDuration(h.durationMs))}</span>` : ""}
                    <span>${esc(fmtTimeShort(h.endedAt || h.startedAt))}</span>
                    ${h.versionId ? `<button type="button" class="btn btn-ghost btn-xs" data-play-ver="${esc(h.versionId)}">播放</button>` : ""}
                  </div>
                </div>
              `;
            }).join("")}</div>`
          : "";

        card.innerHTML = `
          <div class="hub-item-head">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <strong class="mono" style="font-size:13px;">${esc(p.model?.id || "")}</strong>
              <span class="badge ${ok ? "badge-success" : "badge-warning"}">${esc(ok ? "正常" : (p.status || "未知"))}</span>
              ${pelScopeTag}
            </div>
            <div style="display:flex;gap:6px;">
              ${history.length ? `<button type="button" class="btn btn-ghost btn-xs" data-pel-hist="1">巡检历史 (${p.totalHistory || history.length})</button>` : ""}
              ${p.hasArtwork ? `<button type="button" class="btn btn-secondary btn-xs" data-play-pel="1">预览动画</button>` : ""}
            </div>
          </div>
          <div style="font-size:12.5px;">${esc(p.artworkTitle || p.error || "暂无作品标题")}</div>
          ${pelAccBadges}
          <div class="muted-xs">${esc(metaParts.join(" · "))}</div>
          ${stripHtml}
          ${miniHtml}
        `;
        card.querySelector("[data-play-pel]")?.addEventListener("click", () => openPelicanModal(p));
        card.querySelector("[data-pel-hist]")?.addEventListener("click", () => openPelicanHistoryModal(p));
        card.querySelectorAll("[data-play-ver]").forEach((btn) => {
          btn.addEventListener("click", () => openPelicanModal(p, btn.dataset.playVer));
        });
        card.querySelectorAll("[data-pel-dot]").forEach((btn) => {
          btn.addEventListener("click", () => {
            if (btn.dataset.pelDot) openPelicanModal(p, btn.dataset.pelDot);
            else openPelicanHistoryModal(p);
          });
        });
        pelWrap.appendChild(card);
      }
    }

    // Quotas (sort active cards ahead of paused/errored cards; Magpie windows report `used` 0..100)
    const qWrap = $("hub-quotas-list");
    const isInactiveCard = (c) =>
      c.accountStatus === "paused" || c.accountStatus === "off" || (Boolean(c.error) && !(c.windows || []).length);
    const activeCards = cards.filter((c) => !isInactiveCard(c));
    const sortedCards = [...activeCards, ...cards.filter((c) => isInactiveCard(c))];
    $("hub-kpi-quotas").textContent = d.quotas?.allowed ? `${activeCards.length} 活跃 / ${cards.length}` : "未开放";

    if (!d.quotas?.allowed) {
      qWrap.innerHTML = `<div class="muted-sm">您的 Key 未开启额度查询权限。</div>`;
    } else if (!sortedCards.length) {
      qWrap.innerHTML = `<div class="muted-sm">当前无可用供应商缓存额度数据。</div>`;
    } else {
      qWrap.innerHTML = sortedCards.map((c) => {
        const wins = normalizeQuotaWindows(c).slice(0, 3);
        const bars = wins.map((w) => {
          const left = w.used !== undefined && w.used !== null
            ? Math.max(0, Math.min(100, 100 - Number(w.used || 0)))
            : Math.max(0, Math.min(100, Number(w.remaining ?? w.percent ?? 0)));
          const leftStr = left % 1 === 0 ? String(Math.round(left)) : left.toFixed(1);
          const cls = left < 15 ? "danger" : left < 40 ? "warn" : "";
          const resetStr = fmtResetRelative(w.resetsAt);
          return `
            <div style="margin-top:4px;">
              <div style="display:flex;justify-content:space-between;font-size:11.5px;gap:6px;">
                <span>${esc(w.label || w.name || "窗口")}</span>
                <strong class="mono">剩 ${leftStr}%</strong>
              </div>
              <div class="quota-bar-track"><div class="quota-bar-fill ${cls}" style="width:${left.toFixed(1)}%"></div></div>
              ${w.display || resetStr ? `<div style="display:flex;justify-content:space-between;font-size:11px;color:var(--muted);margin-top:2px;"><span>${esc(w.display || "")}</span><span>${esc(resetStr)}</span></div>` : ""}
            </div>
          `;
        }).join("");
        const stBadge = c.accountStatus === "paused"
          ? `<span class="badge badge-warning">已暂停</span>`
          : c.error && !wins.length
            ? `<span class="badge badge-danger">异常</span>`
            : c.accountStatus === "active" || (!c.error && wins.length > 0)
              ? `<span class="badge badge-success">启用中</span>`
              : `<span class="badge badge-neutral">无数据</span>`;
        return `
          <div class="hub-item">
            <div class="hub-item-head">
              <strong>${esc(c.name || c.provider)}</strong>
              ${stBadge}
            </div>
            ${c.plan || c.user ? `<div class="muted-xs">${esc([c.plan, c.user].filter(Boolean).join(" · "))}</div>` : ""}
            ${c.error ? `<div class="muted-xs" style="color:var(--danger);">${esc(c.error)}</div>` : ""}
            ${bars || (!c.error ? `<div class="muted-xs">暂无窗口数据</div>` : "")}
          </div>
        `;
      }).join("");
    }

    renderHubModelsList();
    renderSubModelChips();
  }

  function renderHubModelsList() {
    const wrap = $("hub-models-list");
    if (!wrap) return;
    const models = state.hubOverview?.models || [];
    const q = ($("hub-model-search")?.value || "").trim().toLowerCase();
    const filtered = q
      ? models.filter((m) => `${m.id} ${m.displayName} ${m.providerName}`.toLowerCase().includes(q))
      : models;
    if (!filtered.length) {
      wrap.innerHTML = `<div class="muted-sm">无匹配可用模型</div>`;
      return;
    }
    wrap.innerHTML = "";
    for (const m of filtered) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "model-row-btn";
      const restr = m.restriction?.allowedAgents?.length
        ? `<span class="badge badge-warning">仅 ${esc(m.restriction.allowedAgents.join("/"))}</span>`
        : "";
      btn.innerHTML = `
        <div style="min-width:0;">
          <div class="mono" style="font-weight:600;word-break:break-all;">${esc(m.id)}</div>
          <div class="muted-xs">${esc(m.providerName || m.provider)}${m.contextLength ? ` · ${Math.round(m.contextLength / 1000)}k` : ""}</div>
        </div>
        ${restr}
      `;
      btn.addEventListener("click", () => copyText(m.id));
      wrap.appendChild(btn);
    }
  }

  function renderSubModelChips() {
    const wrap = $("sub-model-chips");
    if (!wrap) return;
    const models = state.subscription?.availableModels || [];
    if (!models.length) {
      wrap.innerHTML = `<span class="muted-xs">暂无可选模型</span>`;
      return;
    }
    wrap.innerHTML = "";
    for (const id of models) {
      const chip = document.createElement("button");
      chip.type = "button";
      const on = state.selectedSubModels.has(id);
      chip.className = `chip${on ? " active" : ""}`;
      chip.textContent = id;
      chip.addEventListener("click", () => {
        if (state.selectedSubModels.has(id)) state.selectedSubModels.delete(id);
        else state.selectedSubModels.add(id);
        renderSubModelChips();
      });
      wrap.appendChild(chip);
    }
  }

  async function loadMemberSubscription() {
    try {
      const sub = await api("GET", "api/subscriptions");
      state.subscription = sub;
      renderMemberSubscription(sub);
    } catch (err) {
      $("sub-save-msg").textContent = err.message;
    }
  }

  function renderMemberSubscription(sub) {
    $("sub-email-box").textContent = sub.email || "当前账号未绑定邮箱";
    $("sub-enabled").checked = Boolean(sub.enabled);
    $("sub-notify-fp").checked = sub.notifyFingerprint !== false;
    $("sub-notify-pelican").checked = Boolean(sub.notifyPelican);
    $("sub-notify-recovery").checked = sub.notifyRecovery !== false;
    $("sub-notify-switch").checked = sub.notifySwitch !== false;

    const custom = Array.isArray(sub.models) && sub.models.length > 0;
    $("sub-scope-all").checked = !custom;
    $("sub-scope-custom").checked = custom;
    $("sub-custom-models-wrap").hidden = !custom;
    state.selectedSubModels = new Set(sub.models || []);
    renderSubModelChips();

    const badge = $("sub-status-badge");
    badge.textContent = sub.enabled ? "已开启订阅" : "未订阅";
    badge.className = `badge ${sub.enabled ? "badge-success" : "badge-neutral"}`;
    if ($("ptab-sub-badge")) $("ptab-sub-badge").hidden = !sub.enabled;

    const unavail = $("sub-unavail-banner");
    if (!sub.allowMemberSubscribe) {
      unavail.textContent = "管理员当前未开启成员自助订阅功能。";
      unavail.hidden = false;
      $("btn-save-sub").disabled = true;
    } else if (!sub.emailReady) {
      unavail.textContent = "管理员尚未完成 SMTP 发信配置，暂存偏好后待配置完成即自动生效。";
      unavail.hidden = false;
      $("btn-save-sub").disabled = false;
    } else if (!sub.email) {
      unavail.textContent = "当前账号未关联邮箱，无法发送邮件提醒。";
      unavail.hidden = false;
      $("btn-save-sub").disabled = true;
    } else {
      unavail.hidden = true;
      $("btn-save-sub").disabled = false;
    }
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
    const tpl = state.session?.templateSummary;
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
    $("portal-hero").hidden = loggedIn;
    if (!loggedIn) {
      $("portal-wrap")?.classList.remove("wide");
      return;
    }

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
    $("portal-tabs").hidden = true;
    $("ppanel-keys").hidden = false;
    $("ppanel-overview").hidden = true;
    $("ppanel-alerts").hidden = true;
    $("portal-wrap")?.classList.remove("wide");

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
    const showTabs = Boolean(state.pub?.hubEnabled || state.pub?.allowMemberSubscribe);
    $("portal-tabs").hidden = !showTabs;
    if ($("ptab-btn-overview")) $("ptab-btn-overview").hidden = !state.pub?.hubEnabled;
    if ($("ptab-btn-alerts")) $("ptab-btn-alerts").hidden = !state.pub?.allowMemberSubscribe;
    switchPortalTab(state.activePortalTab || "keys");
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

    document.querySelectorAll("[data-ptab]").forEach((btn) => {
      btn.addEventListener("click", () => switchPortalTab(btn.dataset.ptab));
    });
    $("btn-refresh-hub")?.addEventListener("click", () => loadMemberHubOverview(true));
    $("hub-model-search")?.addEventListener("input", () => renderHubModelsList());

    $("sub-scope-all")?.addEventListener("change", () => {
      $("sub-custom-models-wrap").hidden = true;
    });
    $("sub-scope-custom")?.addEventListener("change", () => {
      $("sub-custom-models-wrap").hidden = false;
    });
    $("btn-save-sub")?.addEventListener("click", async () => {
      const msg = $("sub-save-msg");
      msg.textContent = "保存中…";
      try {
        const models = $("sub-scope-custom").checked ? [...state.selectedSubModels] : [];
        const sub = await api("POST", "api/subscriptions", {
          enabled: $("sub-enabled").checked,
          models,
          notifyFingerprint: $("sub-notify-fp").checked,
          notifyPelican: $("sub-notify-pelican").checked,
          notifyRecovery: $("sub-notify-recovery").checked,
          notifySwitch: $("sub-notify-switch").checked,
        });
        state.subscription = sub;
        renderMemberSubscription(sub);
        msg.textContent = "订阅设置已保存";
        showToast(sub.enabled ? "已开启模型降级邮件提醒" : "已关闭降级邮件提醒");
      } catch (err) {
        msg.textContent = `保存失败：${err.message}`;
        showToast(err.message);
      }
    });

    $("btn-logout").addEventListener("click", async () => {
      try {
        await api("POST", "api/logout", {});
      } catch { /* ignore */ }
      state.session = { authenticated: false };
      state.revealedSecret = "";
      state.revealedKeyName = "";
      state.hubOverview = null;
      state.subscription = null;
      state.activePortalTab = "keys";
      renderSession();
    });
  }

  initTheme();
  bindEvents();
  boot();
})();
