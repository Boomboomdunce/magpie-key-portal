import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

const OWNER_FILE = "service-owner.json";
const REGISTRY = Symbol.for("magpie-key-portal.service-lifecycle.v1");

function identityOf() {
  return {
    pid: process.pid,
    controlToken: randomBytes(16).toString("hex"),
    generation: {
      at: Math.floor(performance.timeOrigin + performance.now()),
      nonce: randomBytes(8).toString("hex"),
    },
  };
}

function newerThan(candidate, owner) {
  if (!owner?.generation) return true;
  if (candidate.generation.at !== owner.generation.at) {
    return candidate.generation.at > owner.generation.at;
  }
  return candidate.generation.nonce > owner.generation.nonce;
}

async function readOwner(dataDir) {
  if (!dataDir) return null;
  try {
    return JSON.parse(await fs.readFile(join(dataDir, OWNER_FILE), "utf8"));
  } catch {
    return null;
  }
}

async function writeOwner(dataDir, identity, port, portalPort) {
  if (!dataDir) return;
  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
  const tmp = join(dataDir, `${OWNER_FILE}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  await fs.writeFile(
    tmp,
    JSON.stringify({ ...identity, port, portalPort }) + "\n",
    { mode: 0o600 },
  );
  await fs.rename(tmp, join(dataDir, OWNER_FILE));
}

function askRetire(port, controlToken) {
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/_internal/retire",
        method: "POST",
        headers: { "x-portal-control": controlToken },
        timeout: 1500,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      },
    );
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.end();
  });
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

export function activate({ revision, startServers, options }) {
  const reg = (globalThis[REGISTRY] ||= { current: null });
  if (
    reg.current &&
    reg.current.revision === revision &&
    reg.current.port === options.port &&
    reg.current.portalPort === options.portalPort
  ) {
    return reg.current;
  }
  const previous = reg.current;
  const identity = identityOf();
  let stopped = false;
  let handle = null;

  const entry = {
    revision,
    port: options.port,
    portalPort: options.portalPort,
    identity,
    stop: async () => {
      stopped = true;
      if (handle) {
        const h = handle;
        handle = null;
        await h.close().catch(() => {});
      }
    },
  };
  reg.current = entry;

  (async () => {
    try {
      if (previous) {
        await previous.stop().catch(() => {});
      }
      const existingOwner = await readOwner(options.dataDir);
      if (existingOwner && existingOwner.pid !== process.pid && existingOwner.controlToken && existingOwner.port) {
        if (!newerThan(identity, existingOwner)) return;
        await askRetire(existingOwner.port, existingOwner.controlToken);
        await delay(150);
      }

      for (let attempt = 0; attempt < 8; attempt++) {
        if (stopped || reg.current !== entry) return;
        try {
          handle = await startServers({
            ...options,
            controlToken: identity.controlToken,
            onRetire: () => {
              if (reg.current === entry) reg.current = null;
              entry.stop();
            },
          });
          await writeOwner(options.dataDir, identity, options.port, options.portalPort);
          return;
        } catch (err) {
          if (err?.code === "EADDRINUSE" && attempt < 7) {
            const owner = await readOwner(options.dataDir);
            if (owner?.controlToken && owner?.port) {
              await askRetire(owner.port, owner.controlToken);
            }
            await delay(200 * (attempt + 1));
            continue;
          }
          console.error("[magpie-key-portal] failed to start servers:", err?.message || err);
          return;
        }
      }
    } catch (err) {
      console.error("[magpie-key-portal] lifecycle error:", err?.message || err);
    }
  })();

  return entry;
}
