import { randomBytes } from "node:crypto";
import net from "node:net";
import tls from "node:tls";

function assertNoCrlf(value, field) {
  if (typeof value !== "string" || /[\r\n\0]/.test(value)) {
    throw new Error(`Invalid SMTP ${field}: contains forbidden line-break or control characters`);
  }
}

function encodeHeaderWord(text) {
  if (!text) return "";
  assertNoCrlf(text, "header");
  if (/^[\x20-\x7E]*$/.test(text)) return text;
  return `=?UTF-8?B?${Buffer.from(text, "utf8").toString("base64")}?=`;
}

function formatAddress(name, address) {
  assertNoCrlf(address, "address");
  const cleanAddr = address.trim();
  if (!cleanAddr) throw new Error("SMTP address is required");
  if (!name || !name.trim()) return `<${cleanAddr}>`;
  const cleanName = name.trim().replace(/"/g, "'");
  if (/^[\x20-\x7E]*$/.test(cleanName)) {
    return `"${cleanName}" <${cleanAddr}>`;
  }
  return `${encodeHeaderWord(cleanName)} <${cleanAddr}>`;
}

function dotStuff(text) {
  return text
    .replace(/\r?\n/g, "\r\n")
    .replace(/(^|\r\n)\./g, "$1..");
}

function buildMimeMessage({ fromName, fromAddress, to, subject, text, html, messageIdDomain }) {
  assertNoCrlf(to, "recipient");
  assertNoCrlf(subject, "subject");
  const boundary = `=_magpie_portal_${randomBytes(12).toString("hex")}`;
  const domain = messageIdDomain || (fromAddress.split("@")[1] || "localhost").replace(/[^a-zA-Z0-9.-]/g, "");
  const msgId = `<${Date.now()}.${randomBytes(8).toString("hex")}@${domain}>`;
  const headers = [
    `From: ${formatAddress(fromName, fromAddress)}`,
    `To: <${to.trim()}>`,
    `Subject: ${encodeHeaderWord(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${msgId}`,
    `MIME-Version: 1.0`,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];
  const parts = [
    `--${boundary}`,
    `Content-Type: text/plain; charset=UTF-8`,
    `Content-Transfer-Encoding: base64`,
    ``,
    Buffer.from(text || "", "utf8").toString("base64").replace(/.{1,76}/g, "$&\r\n").trimEnd(),
    `--${boundary}`,
    `Content-Type: text/html; charset=UTF-8`,
    `Content-Transfer-Encoding: base64`,
    ``,
    Buffer.from(html || text || "", "utf8").toString("base64").replace(/.{1,76}/g, "$&\r\n").trimEnd(),
    `--${boundary}--`,
    ``,
  ];
  return `${headers.join("\r\n")}\r\n\r\n${parts.join("\r\n")}`;
}

class SmtpSocketSession {
  constructor(socket, timeoutMs = 15_000) {
    this.socket = socket;
    this.timeoutMs = timeoutMs;
    this.buffer = "";
    this.lines = [];
    this.waiter = null;
    this.closed = false;
    this.lastError = null;
    this._bind(socket);
  }

  _bind(sock) {
    this.socket = sock;
    this.onData = (chunk) => {
      this.buffer += chunk.toString("utf8");
      let idx;
      while ((idx = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, idx).replace(/\r$/, "");
        this.buffer = this.buffer.slice(idx + 1);
        this.lines.push(line);
      }
      this._flushWaiter();
    };
    this.onError = (err) => {
      this.lastError = err;
      this.closed = true;
      this._flushWaiter();
    };
    this.onClose = () => {
      this.closed = true;
      this._flushWaiter();
    };
    sock.on("data", this.onData);
    sock.on("error", this.onError);
    sock.on("close", this.onClose);
  }

  _unbind() {
    if (!this.socket) return;
    this.socket.off("data", this.onData);
    this.socket.off("error", this.onError);
    this.socket.off("close", this.onClose);
  }

  _flushWaiter() {
    if (!this.waiter) return;
    if (this.lines.length > 0 || this.closed || this.lastError) {
      const w = this.waiter;
      this.waiter = null;
      clearTimeout(w.timer);
      if (this.lines.length > 0) {
        w.resolve(this.lines.shift());
      } else {
        w.reject(this.lastError || new Error("SMTP connection closed unexpectedly"));
      }
    }
  }

  nextLine() {
    if (this.lines.length > 0) {
      return Promise.resolve(this.lines.shift());
    }
    if (this.closed || this.lastError) {
      return Promise.reject(this.lastError || new Error("SMTP connection closed unexpectedly"));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiter && this.waiter.resolve === resolve) {
          this.waiter = null;
        }
        reject(new Error(`SMTP response timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      this.waiter = { resolve, reject, timer };
    });
  }

  async readResponse() {
    const collected = [];
    let code = 0;
    while (true) {
      const line = await this.nextLine();
      collected.push(line);
      const m = /^(\d{3})([ -])(.*)$/.exec(line);
      if (!m) {
        throw new Error(`Malformed SMTP response: ${line}`);
      }
      code = Number(m[1]);
      if (m[2] === " ") {
        return { code, lines: collected, message: collected.join("\n") };
      }
    }
  }

  writeRaw(str) {
    return new Promise((resolve, reject) => {
      if (this.closed) {
        reject(this.lastError || new Error("SMTP socket is closed"));
        return;
      }
      this.socket.write(str, "utf8", (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  async command(cmd, expectedCodes) {
    await this.writeRaw(`${cmd}\r\n`);
    const res = await this.readResponse();
    if (expectedCodes && !expectedCodes.includes(res.code)) {
      throw new Error(`SMTP command failed (${res.code}): ${res.message}`);
    }
    return res;
  }

  async upgradeToTls({ servername, rejectUnauthorized }) {
    const oldSock = this.socket;
    this._unbind();
    this.buffer = "";
    this.lines = [];
    const tlsSock = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`SMTP STARTTLS handshake timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      const tlsOpts = {
        socket: oldSock,
        rejectUnauthorized,
      };
      if (servername && !net.isIP(servername)) tlsOpts.servername = servername;
      const upgraded = tls.connect(
        tlsOpts,
        () => {
          clearTimeout(timer);
          resolve(upgraded);
        },
      );
      upgraded.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    this._bind(tlsSock);
  }

  destroy() {
    try {
      this._unbind();
      this.socket?.destroy();
    } catch { /* ignore */ }
  }
}

function connectSocket({ host, port, secure, rejectUnauthorized, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err, sock) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(sock);
    };
    const timer = setTimeout(() => {
      try { sock?.destroy(); } catch { /* ignore */ }
      done(new Error(`SMTP connect to ${host}:${port} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const tlsOpts = { host, port, rejectUnauthorized };
    if (host && !net.isIP(host)) tlsOpts.servername = host;
    const sock = secure
      ? tls.connect(tlsOpts, () => done(null, sock))
      : net.connect({ host, port }, () => done(null, sock));

    sock.once("error", (err) => done(err));
  });
}

function parseCapabilities(ehloLines) {
  const caps = new Set();
  const authMechs = new Set();
  for (const line of ehloLines.slice(1)) {
    const body = line.slice(4).trim();
    if (!body) continue;
    const parts = body.split(/\s+/);
    const key = parts[0].toUpperCase();
    caps.add(key);
    if (key === "AUTH" || key.startsWith("AUTH=")) {
      const rest = key.startsWith("AUTH=") ? [key.slice(5), ...parts.slice(1)] : parts.slice(1);
      for (const m of rest) {
        if (m) authMechs.add(m.toUpperCase());
      }
    }
  }
  return { caps, authMechs };
}

/**
 * Send an email via raw SMTP (supports Port 465 SMTPS, Port 587 STARTTLS, and plain SMTP).
 */
export async function sendSmtpMail({ smtp, to, subject, text, html, timeoutMs = 15_000 }) {
  if (!smtp || !smtp.host) {
    throw new Error("SMTP 服务器地址未配置");
  }
  const host = String(smtp.host).trim();
  const port = Number(smtp.port) || (smtp.security === "starttls" ? 587 : 465);
  const security = smtp.security || (port === 465 ? "smtps" : "starttls");
  const rejectUnauthorized = smtp.rejectUnauthorized !== false;
  const fromAddress = String(smtp.fromAddress || smtp.user || "").trim();
  const fromName = String(smtp.fromName || "Magpie Key Portal").trim();
  if (!fromAddress) {
    throw new Error("SMTP 发件人邮箱未配置");
  }
  assertNoCrlf(host, "host");
  assertNoCrlf(fromAddress, "fromAddress");
  assertNoCrlf(to, "to");
  assertNoCrlf(subject, "subject");

  const ehloHost = "magpie-key-portal.local";
  const sock = await connectSocket({
    host,
    port,
    secure: security === "smtps",
    rejectUnauthorized,
    timeoutMs,
  });
  const session = new SmtpSocketSession(sock, timeoutMs);

  try {
    const greeting = await session.readResponse();
    if (greeting.code !== 220) {
      throw new Error(`SMTP server rejected connection (${greeting.code}): ${greeting.message}`);
    }

    let ehlo = await session.command(`EHLO ${ehloHost}`, [250]);
    let { caps, authMechs } = parseCapabilities(ehlo.lines);

    if (security === "starttls") {
      if (!caps.has("STARTTLS")) {
        throw new Error("SMTP 服务器不支持 STARTTLS，已中止连接以防明文传输密码（如端口为 465 请改用 SMTPS）");
      }
      await session.command("STARTTLS", [220]);
      await session.upgradeToTls({ servername: host, rejectUnauthorized });
      ehlo = await session.command(`EHLO ${ehloHost}`, [250]);
      ({ caps, authMechs } = parseCapabilities(ehlo.lines));
    }

    const user = String(smtp.user || "").trim();
    const pass = String(smtp.pass || "");
    if (user) {
      if (authMechs.has("PLAIN") || authMechs.size === 0) {
        const token = Buffer.from(`\0${user}\0${pass}`, "utf8").toString("base64");
        await session.command(`AUTH PLAIN ${token}`, [235]);
      } else if (authMechs.has("LOGIN")) {
        await session.command("AUTH LOGIN", [334]);
        await session.command(Buffer.from(user, "utf8").toString("base64"), [334]);
        await session.command(Buffer.from(pass, "utf8").toString("base64"), [235]);
      } else {
        throw new Error(`SMTP 服务器认证方式不受支持 (${[...authMechs].join(", ")})`);
      }
    }

    await session.command(`MAIL FROM:<${fromAddress}>`, [250]);
    await session.command(`RCPT TO:<${to.trim()}>`, [250, 251]);
    await session.command("DATA", [354]);

    const mime = buildMimeMessage({
      fromName,
      fromAddress,
      to,
      subject,
      text,
      html,
    });
    await session.writeRaw(`${dotStuff(mime)}\r\n.\r\n`);
    const dataRes = await session.readResponse();
    if (dataRes.code !== 250) {
      throw new Error(`SMTP DATA rejected (${dataRes.code}): ${dataRes.message}`);
    }

    await session.command("QUIT", [221]).catch(() => {});
    return { ok: true, response: dataRes.message };
  } finally {
    session.destroy();
  }
}

export function buildOtpEmail({ portalTitle, email, code, ttlMinutes }) {
  const safeTitle = String(portalTitle || "Magpie Key Portal").replace(/[<>&"]/g, "");
  const subject = `[${safeTitle}] 您的邮箱验证码：${code}`;
  const text = [
    `您好，`,
    ``,
    `您正在通过 ${safeTitle} 验证企业邮箱 (${email}) 以领取或管理个人 Magpie 网关 Key。`,
    ``,
    `本次一次性验证码：${code}`,
    `有效期：${ttlMinutes} 分钟（单次有效，请勿转发给他人）。`,
    ``,
    `如果这不是您本人操作，请直接忽略此邮件。`,
  ].join("\n");

  const html = `<!doctype html>
<html lang="zh-CN">
<body style="margin:0;padding:24px;background:#f6f7f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC',sans-serif;color:#141820;">
  <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e2e6ec;border-radius:12px;padding:28px;">
    <h2 style="margin:0 0 8px;font-size:18px;color:#141820;">${safeTitle}</h2>
    <p style="margin:0 0 18px;font-size:14px;color:#5b6472;line-height:1.6;">
      您正在验证企业邮箱 <strong>${email.replace(/[<>&"]/g, "")}</strong>，请在页面输入以下 6 位一次性验证码：
    </p>
    <div style="text-align:center;margin:20px 0;padding:16px;background:#f1f5f9;border-radius:10px;border:1px dashed #cbd5e1;">
      <span style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:32px;font-weight:700;letter-spacing:8px;color:#2563eb;">${code}</span>
    </div>
    <p style="margin:0;font-size:12.5px;color:#64748b;line-height:1.6;">
      验证码将在 <strong>${ttlMinutes} 分钟</strong> 后失效且仅限单次使用，请勿转发给他人。如非本人操作，请忽略此邮件。
    </p>
  </div>
</body>
</html>`;

  return { subject, text, html };
}
