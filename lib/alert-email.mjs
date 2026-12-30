// What the monitor's emails share: escaping, times, who may be sent one, and the frame around their rows.

export function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[c]);
}

export function fmtIso(ms) {
  if (!ms) return "—";
  try {
    return new Date(Number(ms)).toISOString().replace("T", " ").slice(0, 19) + " UTC";
  } catch {
    return "—";
  }
}

const NOT_ALERTED = new Set(["disabled", "resigned", "rejected", "pending_approval"]);

/** Whether a subscription's member may be sent alerts now: one with an email, not blocked or still awaiting approval. */
export function mayBeAlerted(sub) {
  return Boolean(String(sub.email || "").trim()) && !NOT_ALERTED.has(sub.member_status);
}

/** rows are [label, value] pairs; the value, and extraHtml, are HTML already. */
export function renderAlertEmail({ portalTitle, portalUrl, accent, heading, rows, extraHtml = "" }) {
  const tableRows = rows
    .map(
      ([k, v]) =>
        `<tr><td style="padding:8px 12px;color:#64748b;border-bottom:1px solid #e2e8f0;white-space:nowrap;">${k}</td><td style="padding:8px 12px;color:#0f172a;border-bottom:1px solid #e2e8f0;">${v}</td></tr>`,
    )
    .join("");
  return `<!doctype html>
<html>
<body style="margin:0;padding:24px;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'PingFang SC',sans-serif;color:#0f172a;">
  <div style="max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:24px;">
    <div style="font-size:12px;color:#64748b;margin-bottom:6px;">${escapeHtml(portalTitle)}</div>
    <h2 style="margin:0 0 14px;font-size:18px;color:${accent};">${escapeHtml(heading)}</h2>
    <table style="width:100%;border-collapse:collapse;font-size:13.5px;margin-bottom:14px;">
      ${tableRows}
    </table>
    ${extraHtml}
    ${
      portalUrl
        ? `<p style="margin:0 0 12px;"><a href="${escapeHtml(portalUrl)}" style="display:inline-block;padding:8px 16px;border-radius:8px;background:#2563eb;color:#ffffff;text-decoration:none;font-size:13px;font-weight:500;">打开团队门户查看详情</a></p>`
        : ""
    }
    <p style="margin:0;font-size:12px;color:#94a3b8;">如需退订或调整关注模型，可随时登录团队门户在「降级邮件订阅」中修改。</p>
  </div>
</body>
</html>`;
}
