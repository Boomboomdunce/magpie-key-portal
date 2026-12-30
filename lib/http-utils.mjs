import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { MagpieAdminError } from "./magpie-api.mjs";
import { PortalError } from "./portal-core.mjs";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

export function sendJson(res, status, data, extraHeaders = {}, headOnly = false) {
  const body = Buffer.from(JSON.stringify(data), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end(headOnly ? undefined : body);
}

export function sendError(res, err, extraHeaders = {}) {
  if (err instanceof PortalError || err instanceof MagpieAdminError) {
    return sendJson(
      res,
      err.status || 400,
      {
        error: err.message,
        code: err.code || "error",
      },
      extraHeaders,
    );
  }
  const msg = err?.message || "Internal server error";
  return sendJson(res, 500, { error: msg, code: "internal_error" }, extraHeaders);
}

export function sendText(res, status, text, contentType = "text/plain; charset=utf-8", extraHeaders = {}, headOnly = false) {
  const body = Buffer.from(String(text ?? ""), "utf8");
  res.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end(headOnly ? undefined : body);
}

export function sendFile(res, filePath, extraHeaders = {}, headOnly = false) {
  try {
    const content = readFileSync(filePath);
    const ct = MIME[extname(filePath).toLowerCase()] || "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": ct,
      "Content-Length": String(content.length),
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    });
    res.end(headOnly ? undefined : content);
  } catch {
    sendText(res, 404, "Not found", "text/plain; charset=utf-8", extraHeaders, headOnly);
  }
}

export async function readJsonBody(req, maxBytes = 256 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new PortalError("请求体过大", 413, "body_too_large");
    }
    chunks.push(chunk);
  }
  if (total === 0) return {};
  const raw = Buffer.concat(chunks).toString("utf8");
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    throw new PortalError("JSON 格式无效", 400, "invalid_json");
  }
}

export function parseCookies(req) {
  const header = req.headers.cookie || "";
  const out = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

export function formatCookie(name, value, { maxAge, path = "/", httpOnly = true, sameSite = "Lax", secure = false } = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${path}`, `SameSite=${sameSite}`];
  if (maxAge !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(maxAge))}`);
  if (httpOnly) parts.push("HttpOnly");
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function isHttpsRequest(req, trustProxy = true) {
  if (req.socket?.encrypted) return true;
  if (trustProxy) {
    const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
    if (proto === "https") return true;
  }
  return false;
}

export function getRequestOrigin(req, trustProxy = true) {
  const proto = isHttpsRequest(req, trustProxy) ? "https" : "http";
  const host = (trustProxy && req.headers["x-forwarded-host"]
    ? String(req.headers["x-forwarded-host"]).split(",")[0].trim()
    : String(req.headers.host || "")).trim();
  if (!host) return "";
  return `${proto}://${host}`;
}

/**
 * The caller's address. Each proxy appends the address it was reached from to X-Forwarded-For, so only the
 * last trustedHops entries are the proxies' own word; whatever stands before them the caller may have made up.
 */
export function getClientIp(req, trustProxy = true, trustedHops = 1) {
  if (trustProxy) {
    const chain = String(req.headers["x-forwarded-for"] || "").split(",").map((s) => s.trim()).filter(Boolean);
    if (chain.length) return chain[Math.max(0, chain.length - trustedHops)];
    const xri = String(req.headers["x-real-ip"] || "").trim();
    if (xri) return xri;
  }
  return String(req.socket?.remoteAddress || "").replace(/^::ffff:/, "");
}

export function isLoopbackHostHeader(hostHeader) {
  if (!hostHeader) return true;
  const h = String(hostHeader).trim().toLowerCase();
  const hostOnly = h.startsWith("[") ? h.slice(0, h.indexOf("]") + 1) : h.split(":")[0];
  return hostOnly === "127.0.0.1" || hostOnly === "localhost" || hostOnly === "[::1]";
}
