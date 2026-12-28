import { join } from "node:path";
import { normalizeHttpUrl, normalizePrefix, resolveConfigDir } from "./lib/config.mjs";
import { activate } from "./lib/lifecycle.mjs";
import { startDualServers } from "./lib/runtime.mjs";

const revision = Symbol("magpie-key-portal");

function normalizePort(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : fallback;
}

export default {
  id: "magpie-key-portal",
  server: async (_input, options) => {
    const port = normalizePort(options?.port, 3496);
    const portalPort = normalizePort(options?.portalPort, 3497);
    const portalPrefix = normalizePrefix(options?.portalPrefix, "/_register");
    const hubPrefix = normalizePrefix(options?.hubPrefix, "/_hub");
    const gatewayUrl = normalizeHttpUrl(options?.gatewayUrl) || process.env.MAGPIE_GATEWAY_URL || "http://127.0.0.1:3425";
    const fingerprintUrl = normalizeHttpUrl(options?.fingerprintUrl) || process.env.FINGERPRINT_URL || "http://127.0.0.1:3488";
    const adminKey = typeof options?.adminKey === "string" ? options.adminKey.trim() : process.env.PORTAL_ADMIN_KEY || "";
    const configDir = resolveConfigDir(options?.configDir);
    const dataDir = join(configDir, "key-portal");

    activate({
      revision,
      startServers: startDualServers,
      options: {
        port,
        portalPort,
        portalPrefix,
        hubPrefix,
        gatewayUrl,
        fingerprintUrl,
        adminKey,
        configDir,
        dataDir,
      },
    });
    return {};
  },
};
