#!/usr/bin/env node
import { join } from "node:path";
import { normalizeHttpUrl, normalizePrefix, resolveConfigDir } from "../lib/config.mjs";
import { startDualServers } from "../lib/runtime.mjs";

function parsePort(v, fallback) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : fallback;
}

const configDir = resolveConfigDir(process.env.MAGPIE_CONFIG_DIR);
const dataDir = process.env.PORTAL_DATA_DIR || join(configDir, "key-portal");
const port = parsePort(process.env.PORTAL_ADMIN_PORT, 3496);
const portalPort = parsePort(process.env.PORTAL_PUBLIC_PORT, 3497);
const portalPrefix = normalizePrefix(process.env.PORTAL_PREFIX, "/_register");
const hubPrefix = normalizePrefix(process.env.HUB_PREFIX, "/_hub");
const gatewayUrl = normalizeHttpUrl(process.env.MAGPIE_GATEWAY_URL) || "http://127.0.0.1:3425";
const fingerprintUrl = normalizeHttpUrl(process.env.FINGERPRINT_URL) || "http://127.0.0.1:3488";
const adminKey = String(process.env.PORTAL_ADMIN_KEY || "").trim();
const mode = ["both", "admin", "portal"].includes(process.env.PORTAL_MODE) ? process.env.PORTAL_MODE : "both";

const handle = await startDualServers({
  port,
  portalPort,
  portalPrefix,
  hubPrefix,
  gatewayUrl,
  fingerprintUrl,
  adminKey,
  configDir,
  dataDir,
  mode,
});

console.log(
  `[magpie-key-portal] ready (mode=${mode}` +
    (handle.adminPort ? `, admin=http://127.0.0.1:${handle.adminPort}/` : "") +
    (handle.portalPort ? `, portal=http://127.0.0.1:${handle.portalPort}${handle.portalPrefix}/` : "") +
    `)`,
);

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, async () => {
    await handle.close();
    process.exit(0);
  });
}
