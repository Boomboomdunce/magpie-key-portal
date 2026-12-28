import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import tls from "node:tls";
import { buildOtpEmail, sendSmtpMail } from "../lib/smtp.mjs";

function generateSelfSignedCert() {
  const dir = mkdtempSync(join(tmpdir(), "magpie-smtp-cert-"));
  const keyPath = join(dir, "key.pem");
  const certPath = join(dir, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-nodes",
      "-subj",
      "/CN=127.0.0.1",
    ],
    { stdio: "ignore" },
  );
  const key = readFileSync(keyPath, "utf8");
  const cert = readFileSync(certPath, "utf8");
  rmSync(dir, { recursive: true, force: true });
  return { key, cert };
}

function createMockSmtpServer({ mode = "smtps", authMode = "PLAIN", advertiseStarttls = true, tlsOpts }) {
  const received = [];

  function attachProtocol(socket, isTls) {
    let buf = "";
    let inData = false;
    let dataBuf = "";
    let loginStep = 0;
    const state = { tls: isTls, authed: false, user: "", pass: "", mailFrom: "", rcptTo: "", rawData: "" };
    socket.write("220 mock.smtp.local ESMTP ready\r\n");

    const onData = (chunk) => {
      buf += chunk.toString("utf8");
      while (true) {
        if (inData) {
          const endIdx = buf.indexOf("\r\n.\r\n");
          if (endIdx === -1) return;
          dataBuf += buf.slice(0, endIdx);
          buf = buf.slice(endIdx + 5);
          inData = false;
          state.rawData = dataBuf;
          received.push({ ...state });
          socket.write("250 2.0.0 OK queued\r\n");
          continue;
        }
        const nl = buf.indexOf("\r\n");
        if (nl === -1) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);

        if (loginStep === 1) {
          state.user = Buffer.from(line, "base64").toString("utf8");
          loginStep = 2;
          socket.write("334 UGFzc3dvcmQ6\r\n");
          continue;
        }
        if (loginStep === 2) {
          state.pass = Buffer.from(line, "base64").toString("utf8");
          loginStep = 0;
          state.authed = true;
          socket.write("235 2.7.0 Auth LOGIN succeeded\r\n");
          continue;
        }

        const upper = line.toUpperCase();
        if (upper.startsWith("EHLO")) {
          const caps = ["250-mock.smtp.local"];
          if (!state.tls && advertiseStarttls) caps.push("250-STARTTLS");
          caps.push(`250 AUTH ${authMode}`);
          socket.write(caps.join("\r\n") + "\r\n");
        } else if (upper === "STARTTLS") {
          socket.write("220 2.0.0 Ready to start TLS\r\n");
          socket.off("data", onData);
          const tlsSock = new tls.TLSSocket(socket, { ...tlsOpts, isServer: true });
          state.tls = true;
          let tbuf = "";
          tlsSock.on("data", (c) => {
            buf = tbuf + c.toString("utf8");
            tbuf = "";
            // Re-run parser on upgraded socket
            onDataTls(tlsSock);
          });
          const onDataTls = (s) => {
            while (true) {
              if (inData) {
                const endIdx = buf.indexOf("\r\n.\r\n");
                if (endIdx === -1) { tbuf = buf; buf = ""; return; }
                dataBuf += buf.slice(0, endIdx);
                buf = buf.slice(endIdx + 5);
                inData = false;
                state.rawData = dataBuf;
                received.push({ ...state });
                s.write("250 2.0.0 OK queued\r\n");
                continue;
              }
              const nl2 = buf.indexOf("\r\n");
              if (nl2 === -1) { tbuf = buf; buf = ""; return; }
              const l2 = buf.slice(0, nl2);
              buf = buf.slice(nl2 + 2);
              if (loginStep === 1) {
                state.user = Buffer.from(l2, "base64").toString("utf8");
                loginStep = 2;
                s.write("334 UGFzc3dvcmQ6\r\n");
                continue;
              }
              if (loginStep === 2) {
                state.pass = Buffer.from(l2, "base64").toString("utf8");
                loginStep = 0;
                state.authed = true;
                s.write("235 2.7.0 Auth LOGIN succeeded\r\n");
                continue;
              }
              const u2 = l2.toUpperCase();
              if (u2.startsWith("EHLO")) {
                s.write(`250-mock.smtp.local\r\n250 AUTH ${authMode}\r\n`);
              } else if (u2 === "AUTH LOGIN") {
                loginStep = 1;
                s.write("334 VXNlcm5hbWU6\r\n");
              } else if (u2.startsWith("AUTH PLAIN ")) {
                const decoded = Buffer.from(l2.slice(11), "base64").toString("utf8").split("\0");
                state.user = decoded[1] || "";
                state.pass = decoded[2] || "";
                state.authed = true;
                s.write("235 2.7.0 Auth PLAIN succeeded\r\n");
              } else if (u2.startsWith("MAIL FROM:")) {
                state.mailFrom = l2.slice(10).trim();
                s.write("250 2.1.0 OK\r\n");
              } else if (u2.startsWith("RCPT TO:")) {
                state.rcptTo = l2.slice(8).trim();
                s.write("250 2.1.5 OK\r\n");
              } else if (u2 === "DATA") {
                inData = true;
                dataBuf = "";
                s.write("354 Start mail input\r\n");
              } else if (u2 === "QUIT") {
                s.write("221 Bye\r\n");
                s.end();
              }
            }
          };
          return;
        } else if (upper.startsWith("AUTH PLAIN ")) {
          const decoded = Buffer.from(line.slice(11), "base64").toString("utf8").split("\0");
          state.user = decoded[1] || "";
          state.pass = decoded[2] || "";
          state.authed = true;
          socket.write("235 2.7.0 Auth PLAIN succeeded\r\n");
        } else if (upper === "AUTH LOGIN") {
          loginStep = 1;
          socket.write("334 VXNlcm5hbWU6\r\n");
        } else if (upper.startsWith("MAIL FROM:")) {
          state.mailFrom = line.slice(10).trim();
          socket.write("250 2.1.0 OK\r\n");
        } else if (upper.startsWith("RCPT TO:")) {
          state.rcptTo = line.slice(8).trim();
          socket.write("250 2.1.5 OK\r\n");
        } else if (upper === "DATA") {
          inData = true;
          dataBuf = "";
          socket.write("354 Start mail input\r\n");
        } else if (upper === "QUIT") {
          socket.write("221 Bye\r\n");
          socket.end();
        } else {
          socket.write("502 Command not implemented\r\n");
        }
      }
    };

    socket.on("data", onData);
  }

  const server =
    mode === "smtps"
      ? tls.createServer(tlsOpts, (sock) => attachProtocol(sock, true))
      : net.createServer((sock) => attachProtocol(sock, false));

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        port: server.address().port,
        received,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

const certPair = generateSelfSignedCert();

test("SMTP 465 SMTPS with AUTH PLAIN sends UTF-8 OTP email", async () => {
  const srv = await createMockSmtpServer({ mode: "smtps", authMode: "PLAIN LOGIN", tlsOpts: certPair });
  try {
    const msg = buildOtpEmail({ portalTitle: "测试门户", email: "alice@example.com", code: "482913", ttlMinutes: 10 });
    const res = await sendSmtpMail({
      smtp: {
        host: "127.0.0.1",
        port: srv.port,
        security: "smtps",
        user: "noreply@example.com",
        pass: "s3cr3t-pass",
        fromName: "测试门户",
        fromAddress: "noreply@example.com",
        rejectUnauthorized: false,
      },
      to: "alice@example.com",
      ...msg,
    });
    assert.equal(res.ok, true);
    assert.equal(srv.received.length, 1);
    const mail = srv.received[0];
    assert.equal(mail.tls, true);
    assert.equal(mail.authed, true);
    assert.equal(mail.user, "noreply@example.com");
    assert.equal(mail.pass, "s3cr3t-pass");
    assert.equal(mail.mailFrom, "<noreply@example.com>");
    assert.equal(mail.rcptTo, "<alice@example.com>");
    assert.match(mail.rawData, /Subject: =\?UTF-8\?B\?/);
    assert.match(mail.rawData, /multipart\/alternative/);
  } finally {
    await srv.close();
  }
});

function spawnNodeStarttlsServer(tlsOpts) {
  return new Promise((resolve, reject) => {
    const script = `
      import net from "node:net";
      import tls from "node:tls";
      const key = process.env.TEST_KEY, cert = process.env.TEST_CERT;
      const srv = net.createServer((sock) => {
        sock.write("220 mock.smtp.local ESMTP ready\\r\\n");
        let step = 0, buf = "", inData = false, user = "", pass = "";
        const handleLine = (s, line) => {
          if (step === 1) { user = Buffer.from(line, "base64").toString("utf8"); step = 2; s.write("334 UGFzc3dvcmQ6\\r\\n"); return; }
          if (step === 2) { pass = Buffer.from(line, "base64").toString("utf8"); step = 0; s.write("235 2.7.0 Auth LOGIN ok\\r\\n"); return; }
          const u = line.toUpperCase();
          if (u.startsWith("EHLO")) s.write(s.encrypted ? "250-mock\\r\\n250 AUTH LOGIN\\r\\n" : "250-mock\\r\\n250-STARTTLS\\r\\n250 AUTH LOGIN\\r\\n");
          else if (u === "STARTTLS") {
            s.write("220 Ready\\r\\n");
            s.removeAllListeners("data");
            const ts = new tls.TLSSocket(s, { key, cert, isServer: true });
            let tb = "";
            ts.on("data", (c) => {
              tb += c.toString("utf8");
              while (true) {
                if (inData) {
                  const i = tb.indexOf("\\r\\n.\\r\\n");
                  if (i < 0) return;
                  tb = tb.slice(i + 5); inData = false;
                  process.stdout.write("DONE:" + JSON.stringify({ tls: true, user, pass }) + "\\n");
                  ts.write("250 OK\\r\\n");
                  continue;
                }
                const nl = tb.indexOf("\\r\\n");
                if (nl < 0) return;
                const l = tb.slice(0, nl); tb = tb.slice(nl + 2);
                handleLine(ts, l);
              }
            });
          } else if (u === "AUTH LOGIN") { step = 1; s.write("334 VXNlcm5hbWU6\\r\\n"); }
          else if (u.startsWith("MAIL FROM:")) s.write("250 OK\\r\\n");
          else if (u.startsWith("RCPT TO:")) s.write("250 OK\\r\\n");
          else if (u === "DATA") { inData = true; s.write("354 Go\\r\\n"); }
          else if (u === "QUIT") { s.write("221 Bye\\r\\n"); s.end(); }
        };
        sock.on("data", (c) => {
          buf += c.toString("utf8");
          let nl;
          while ((nl = buf.indexOf("\\r\\n")) >= 0) {
            const l = buf.slice(0, nl); buf = buf.slice(nl + 2);
            handleLine(sock, l);
          }
        });
      });
      srv.listen(0, "127.0.0.1", () => process.stdout.write("PORT:" + srv.address().port + "\\n"));
    `;
    const child = spawn("node", ["--input-type=module", "-e", script], {
      env: { ...process.env, TEST_KEY: tlsOpts.key, TEST_CERT: tlsOpts.cert },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const received = [];
    let outBuf = "";
    child.stdout.on("data", (chunk) => {
      outBuf += chunk.toString("utf8");
      let nl;
      while ((nl = outBuf.indexOf("\n")) >= 0) {
        const line = outBuf.slice(0, nl).trim();
        outBuf = outBuf.slice(nl + 1);
        if (line.startsWith("PORT:")) {
          resolve({
            port: Number(line.slice(5)),
            received,
            close: () => {
              child.kill();
              return Promise.resolve();
            },
          });
        } else if (line.startsWith("DONE:")) {
          received.push(JSON.parse(line.slice(5)));
        }
      }
    });
    child.once("error", reject);
  });
}

test("SMTP 587 STARTTLS upgrades socket and authenticates via AUTH LOGIN", async () => {
  const srv =
    typeof Bun !== "undefined"
      ? await spawnNodeStarttlsServer(certPair)
      : await createMockSmtpServer({ mode: "starttls", authMode: "LOGIN", advertiseStarttls: true, tlsOpts: certPair });
  try {
    const res = await sendSmtpMail({
      smtp: {
        host: "127.0.0.1",
        port: srv.port,
        security: "starttls",
        user: "mailer@example.com",
        pass: "login-secret",
        fromAddress: "mailer@example.com",
        rejectUnauthorized: false,
      },
      to: "bob@example.com",
      subject: "STARTTLS test",
      text: ".leading dot line\nhello",
      html: "<p>hello</p>",
    });
    assert.equal(res.ok, true);
    assert.equal(srv.received.length, 1);
    assert.equal(srv.received[0].tls, true);
    assert.equal(srv.received[0].user, "mailer@example.com");
    assert.equal(srv.received[0].pass, "login-secret");
  } finally {
    await srv.close();
  }
});

test("SMTP STARTTLS refuses server without STARTTLS capability (no plaintext password leak)", async () => {
  const srv = await createMockSmtpServer({ mode: "starttls", authMode: "PLAIN", advertiseStarttls: false, tlsOpts: certPair });
  try {
    await assert.rejects(
      () =>
        sendSmtpMail({
          smtp: {
            host: "127.0.0.1",
            port: srv.port,
            security: "starttls",
            user: "mailer@example.com",
            pass: "must-not-leak",
            fromAddress: "mailer@example.com",
            rejectUnauthorized: false,
          },
          to: "bob@example.com",
          subject: "Should fail",
          text: "nope",
        }),
      /STARTTLS/,
    );
    assert.equal(srv.received.length, 0);
  } finally {
    await srv.close();
  }
});

test("SMTP rejects CRLF header injection", async () => {
  await assert.rejects(
    () =>
      sendSmtpMail({
        smtp: { host: "127.0.0.1", port: 465, security: "smtps", fromAddress: "a@example.com" },
        to: "bob@example.com\r\nBcc: evil@attacker.test",
        subject: "ok",
        text: "hi",
      }),
    /forbidden line-break/,
  );
});
