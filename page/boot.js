// Magpie plugin pages run with connect-src 'none'. Navigate directly to the
// declared local admin service (or Magpie Web's forwarded service URL).
(async () => {
  const message = document.getElementById("boot-message");
  const detail = document.getElementById("boot-detail");
  const retry = document.getElementById("boot-retry");
  retry.addEventListener("click", () => location.reload());

  function failure(text, extra = "") {
    message.textContent = text;
    detail.textContent = extra;
    retry.hidden = false;
  }

  let theme = "";
  let service = "";
  let port = 3496;

  try {
    const ready = await window.magpie?.ready;
    if (typeof ready?.dark === "boolean") theme = ready.dark ? "dark" : "light";
  } catch { /* retain system theme */ }

  try {
    const value = window.magpie?.service;
    if (typeof value === "string" && /^https?:\/\//i.test(value)) service = value;
  } catch { /* desktop window uses loopback directly */ }

  try {
    const options = await window.magpie?.options?.get?.();
    const candidate = Number(options?.port);
    if (Number.isInteger(candidate) && candidate >= 1 && candidate <= 65535) port = candidate;
  } catch { /* keep default port */ }

  let target;
  if (service) {
    target = new URL(service);
    if (!target.pathname.endsWith("/")) target.pathname += "/";
  } else {
    const host = String(location.hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
    const local =
      host === "" ||
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host === "::1" ||
      /^127\./.test(host);
    if (!local) {
      failure(
        "当前远程 Magpie 未启用插件服务转发，无法打开管理后台。",
        "请在桌面版 Magpie 或支持 page.service 的 Magpie Web 中打开。",
      );
      return;
    }
    target = new URL(`http://127.0.0.1:${port}/`);
  }

  if (theme) target.searchParams.set("theme", theme);

  const timer = setTimeout(
    () =>
      failure(
        "未能连接到本地插件管理服务，请确认插件已启用。",
        "可点击重新连接；员工自助门户运行在独立端口，不受管理页面影响。",
      ),
    6000,
  );
  window.addEventListener("pagehide", () => clearTimeout(timer), { once: true });
  location.replace(target.href);
})().catch(() => {
  document.getElementById("boot-message").textContent = "无法读取 Magpie 插件环境，请重新打开页面。";
  document.getElementById("boot-retry").hidden = false;
});
