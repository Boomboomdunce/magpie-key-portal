import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";

/**
 * fetch for Magpie and the other services this plugin drives. Node's own fetch sends Sec-Fetch-Mode, which
 * marks a request as a web page's, and Magpie's management API refuses those; node:http sends what it is told.
 * Fails as fetch does (TypeError with a cause, or the signal's reason). Redirects aren't followed, so a key
 * is never carried to another address.
 */
export function localFetch(url, { method = "GET", headers = {}, body, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const target = new URL(url);
    // A connection of its own: a kept one the server has since closed would fail a request that isn't retried
    const req = (target.protocol === "https:" ? https : http).request(target, { method, headers, agent: false });
    let res = null;
    const abort = () => {
      reject(signal.reason);
      (res || req).destroy(signal.reason);
    };
    const done = () => signal?.removeEventListener("abort", abort);
    signal?.addEventListener("abort", abort, { once: true });
    req.on("error", (err) => {
      done();
      reject(new TypeError("fetch failed", { cause: err }));
    });
    req.on("response", (incoming) => {
      res = incoming;
      res.on("close", done);
      const received = new Headers();
      for (let i = 0; i < res.rawHeaders.length; i += 2) received.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
      const empty = res.statusCode === 204 || res.statusCode === 304;
      if (empty) res.resume();
      resolve(new Response(empty ? null : Readable.toWeb(res), { status: res.statusCode, headers: received }));
    });
    req.end(body);
  });
}
