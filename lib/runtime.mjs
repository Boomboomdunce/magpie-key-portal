import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAdminServer } from "./admin-server.mjs";
import { ConfigStore, normalizePrefix } from "./config.mjs";
import { PortalDB } from "./db.mjs";
import { HubService } from "./hub-service.mjs";
import { MagpieAdminClient } from "./magpie-api.mjs";
import { MonitorService } from "./monitor-service.mjs";
import { PortalCore } from "./portal-core.mjs";
import { createPortalServer } from "./portal-server.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_UI_DIR = join(__dirname, "..", "ui");

function trackSockets(server) {
  const sockets = new Set();
  server.on("connection", (sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
  });
  return sockets;
}

function listenServer(server, port, host = "127.0.0.1") {
  server.__portalSockets = trackSockets(server);
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

function closeServer(server) {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, 800);
    timer.unref?.();
    try {
      server.close(finish);
      server.closeAllConnections?.();
      for (const sock of server.__portalSockets || []) {
        try { sock.destroy(); } catch { /* ignore */ }
      }
    } catch {
      finish();
    }
  });
}

export async function startDualServers({
  port = 3496,
  portalPort = 3497,
  portalPrefix = "/_register",
  gatewayUrl = "http://127.0.0.1:3425",
  fingerprintUrl = "http://127.0.0.1:3488",
  adminKey = "",
  configDir,
  dataDir,
  dbPath,
  uiDir = DEFAULT_UI_DIR,
  mode = "both", // "both" | "admin" | "portal"
  controlToken = "",
  onRetire,
  sendMail,
  feishuEndpoints,
  fetchImpl,
  fingerprintClient,
  disableMonitorTimer = false,
}) {
  const prefix = normalizePrefix(portalPrefix, "/_register");
  const resolvedConfigDir = configDir || dirname(dataDir);
  const configStore = new ConfigStore(dataDir, { gatewayUrl, adminKey, fingerprintUrl });
  const db = await PortalDB.open(dbPath || join(dataDir, "portal.db"));
  const magpie = new MagpieAdminClient(() => configStore.get());
  const hubService = new HubService({
    configDir: resolvedConfigDir,
    dataDir,
    archiveDir: join(dataDir, "archive"),
    getConfig: () => configStore.get(),
  });
  const core = new PortalCore({
    configStore,
    db,
    magpie,
    hubService,
    sendMail,
    feishuEndpoints,
    fetchImpl,
  });
  core.pinKnownFeishuTenant();
  const monitorService = new MonitorService({
    core,
    hubService,
    sendMail,
    fingerprintClient,
  });

  let adminServer = null;
  let portalServer = null;
  const ports = { adminPort: port, portalPort };
  let actualAdminPort = 0;
  let actualPortalPort = 0;

  try {
    if (mode === "both" || mode === "admin") {
      adminServer = createAdminServer({
        core,
        hubService,
        monitorService,
        uiDir,
        ports,
        adminPort: port,
        portalPort,
        portalPrefix: prefix,
        controlToken,
        onRetire,
      });
      actualAdminPort = await listenServer(adminServer, port, "127.0.0.1");
      ports.adminPort = actualAdminPort;
    }

    if (mode === "both" || mode === "portal") {
      portalServer = createPortalServer({
        core,
        uiDir,
        portalPrefix: prefix,
      });
      actualPortalPort = await listenServer(portalServer, portalPort, "127.0.0.1");
      ports.portalPort = actualPortalPort;
    }
  } catch (err) {
    monitorService.stop();
    await closeServer(adminServer);
    await closeServer(portalServer);
    db.close();
    throw err;
  }

  if (!disableMonitorTimer) {
    monitorService.start();
  }

  // Periodic cleanup of expired OTPs / sessions / rate buckets every 15 minutes
  const pruneTimer = setInterval(() => {
    try {
      db.pruneExpired();
    } catch { /* ignore */ }
  }, 15 * 60_000);
  pruneTimer.unref?.();

  // A blocked member's key that Magpie failed to turn off is tried again until it is off
  const offTimer = setInterval(() => {
    core.retryPendingKeyDisables().catch((err) => {
      console.error("[magpie-key-portal] turning off blocked members' keys failed:", err?.message || err);
    });
  }, 60_000);
  offTimer.unref?.();

  return {
    adminServer,
    portalServer,
    adminPort: actualAdminPort,
    portalPort: actualPortalPort,
    portalPrefix: prefix,
    configStore,
    db,
    core,
    hubService,
    monitorService,
    close: async () => {
      monitorService.stop();
      clearInterval(pruneTimer);
      clearInterval(offTimer);
      await Promise.all([closeServer(adminServer), closeServer(portalServer)]);
      db.close();
    },
  };
}
