/* GET /ping — unauthenticated deployment check.
 * Open https://<site>/ping after a deploy: the version and stream mode here
 * tell you whether the edge is running the latest function. No secrets.
 */

import { APP_VERSION } from "../shared/version.js";

export function onRequestGet({ env }) {
  const num = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  return new Response(JSON.stringify({
    app: "nova-studio",
    version: APP_VERSION,
    runtime: "cloudflare",
    stream: "sse",
    streamAfterMs: num(env.GENERATION_STREAM_AFTER_MS, 30 * 1000),
    timeoutMs: num(env.GENERATION_TIMEOUT_MS, 10 * 60 * 1000),
  }), {
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}
