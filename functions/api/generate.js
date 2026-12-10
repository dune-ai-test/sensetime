/* POST /api/generate — proxied to SenseNova /v1/images/{generations|edits}.
 * Auth is enforced by functions/api/_middleware.js.
 * Secrets: SENSENOVA_API_KEY, LOGIN_PASSWORD (Pages env vars).
 *
 * Cloudflare's edge gives an origin 125 s to start its response (Proxy Read
 * Timeout, not configurable below Enterprise). SenseNova image jobs can take
 * several minutes, so once a job passes GENERATION_STREAM_AFTER_MS (default
 * 30 s) we commit to a 200 Server-Sent Events stream immediately:
 *
 *     : <random padding>\n\n          <- forces the edge to flush
 *     : ping\n\n                      <- every 10 s while SenseNova works
 *     data: {"data":[...]}\n\n        <- the real JSON when it finishes
 *
 * SSE is the canonical streaming content type and is not buffered the way a
 * JSON body can be. The default hard cap is 10 minutes.
 */

import { sessionRole } from "../_shared/auth.js";
import { usedDemo, bumpDemo, bumpGlobal, demoLimit } from "../_shared/quota.js";
import { readCatalog } from "../_shared/models.js";
import { isSizeValid } from "../../shared/catalog.js";
import { upstreamErrorMessage } from "../../shared/upstream.js";

const UPSTREAM = "https://token.sensenova.ai/v1/images";
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_STREAM_AFTER_MS = 30 * 1000;
const HEARTBEAT_MS = 10 * 1000;
const FLUSH_BYTES = 8 * 1024;

const SSE_HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  /* no-transform is the documented opt-out from edge body inspection; the
   * random flush comment makes compression buffers release bytes as well. */
  "Cache-Control": "no-cache, no-store, no-transform",
  "X-Accel-Buffering": "no",
  "X-Nova-Stream": "sse",
};

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const positive = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export async function onRequestPost(context) {
  try {
    return await handleGenerate(context);
  } catch (err) {
    return json({ error: { message: `Generation failed: ${err?.message || err}` } }, 500);
  }
}

async function handleGenerate(context) {
  const { request, env } = context;

  if (!env.SENSENOVA_API_KEY) {
    return json({ error: { message: "Server is missing the SENSENOVA_API_KEY environment variable." } }, 500);
  }

  /* Demo sessions share the studio but burn their own capped budget. */
  const role = await sessionRole(request, env);
  if (role === "demo" && (await usedDemo(env)) >= demoLimit(env)) {
    return json({ error: { message: `Demo limit reached (${demoLimit(env)} generations per 5 h window). Try again later or ask the owner for full access.` } }, 429);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: { message: "Request body must be JSON." } }, 400);
  }

  const mode = body.mode === "edit" ? "edit" : "generate";
  const payload = {
    model: String(body.model || ""),
    prompt: String(body.prompt || ""),
    size: body.size || "auto",
    n: 1,
    output_format: ["png", "jpeg", "webp"].includes(body.output_format) ? body.output_format : "png",
    response_format: "b64_json", // never hand out expiring CDN URLs to the browser
    watermark: body.watermark === true,
    prompt_extend: body.prompt_extend !== false,
  };

  if (!payload.model) return json({ error: { message: "model is required." } }, 400);
  if (!payload.prompt.trim()) return json({ error: { message: "prompt is required." } }, 400);

  const { catalog } = await readCatalog(env, request);
  if (!catalog) {
    return json({ error: { message: "Model catalog is unavailable (public/models.json or models.json in KV)." } }, 500);
  }
  const info = catalog.models[payload.model];
  if (!info) {
    return json({ error: { message: `Unknown model "${payload.model}". Add it to the model catalog first.` } }, 400);
  }
  if (!isSizeValid(catalog, payload.model, payload.size)) {
    return json({ error: { message: `Size ${payload.size} is not valid for ${info.name}.` } }, 400);
  }
  if (mode === "edit" && !info.edit) {
    return json({ error: { message: `${info.name} does not support image editing.` } }, 400);
  }
  if (typeof info.selfCorrection === "boolean") payload.self_correction = info.selfCorrection;

  if (mode === "edit") {
    if (!Array.isArray(body.images) || !body.images.length) {
      return json({ error: { message: "Edit mode requires at least one image." } }, 400);
    }
    if (body.images.length > 5) {
      return json({ error: { message: "Up to 5 reference images are supported." } }, 400);
    }
    payload.images = [];
    for (const [i, item] of body.images.entries()) {
      const url = item?.image_url;
      if (typeof url !== "string" || !/^(https:|data:image\/)/.test(url)) {
        return json({ error: { message: `images[${i}].image_url must be an https URL or a data:image/*;base64 URI.` } }, 400);
      }
      payload.images.push({ image_url: url });
    }
  }

  const timeoutMs = positive(env.GENERATION_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
  const streamAfterMs = Math.min(
    positive(env.GENERATION_STREAM_AFTER_MS, DEFAULT_STREAM_AFTER_MS),
    timeoutMs,
  );
  const state = { timedOut: false };
  const abort = new AbortController();
  const deadline = setTimeout(() => {
    state.timedOut = true;
    abort.abort();
  }, timeoutMs);

  const upstreamPromise = fetch(`${UPSTREAM}/${mode === "edit" ? "edits" : "generations"}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.SENSENOVA_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    signal: abort.signal,
  });

  let slowTimer;
  const slow = new Promise((resolve) => {
    slowTimer = setTimeout(() => resolve(null), streamAfterMs);
  });

  let upstream;
  try {
    upstream = await Promise.race([upstreamPromise, slow]);
  } catch (err) {
    clearTimeout(deadline);
    clearTimeout(slowTimer);
    const message = state.timedOut
      ? `SenseNova did not finish within ${Math.max(1, Math.round(timeoutMs / 60000))} minute(s).`
      : `Could not reach SenseNova: ${err.message}`;
    return json({ error: { message } }, 502);
  }

  if (upstream) {
    clearTimeout(slowTimer);
    if (!upstream.ok) {
      clearTimeout(deadline);
      const text = await upstream.text();
      const message = upstreamErrorMessage(text, upstream.status);
      return json({ error: { message, code: upstream.status } }, upstream.status === 429 ? 429 : 502);
    }
    await bumpQuota(env, role);
    return streamBody(upstream, deadline);
  }

  /* The job is taking longer than the proxy read timeout window: commit to a
   * streaming 200 now, then heartbeat until the upstream answers. */
  return new Response(keepAliveStream(upstreamPromise, {
    abort, deadline, state, env, role, timeoutMs,
  }), {
    status: 200,
    headers: SSE_HEADERS,
  });
}

async function bumpQuota(env, role) {
  try {
    await bumpGlobal(env); // shared budget for the header pill
    if (role === "demo") await bumpDemo(env);
  } catch { /* counters are best effort */ }
}

/* Stream a resolved upstream response without buffering it in the Worker. */
function streamBody(upstream, deadline) {
  return new Response(new ReadableStream({
    async start(controller) {
      try {
        if (!upstream.body) throw new Error("SenseNova returned an empty response body.");
        const reader = upstream.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          controller.enqueue(value);
        }
        controller.close();
      } catch (err) {
        try { controller.error(err); } catch { /* already closed */ }
      } finally {
        clearTimeout(deadline);
      }
    },
    cancel() {
      clearTimeout(deadline);
      try { upstream.body?.cancel().catch(() => {}); } catch { /* locked or gone */ }
    },
  }), {
    status: 200,
    headers: {
      "Content-Type": upstream.headers.get("content-type") || "application/json",
      "Cache-Control": "no-store",
    },
  });
}

/* Slow path. The first SSE comment is deliberately incompressible so that
 * compression buffers at the edge have to release bytes right away. */
function keepAliveStream(upstreamPromise, { abort, deadline, state, env, role, timeoutMs }) {
  const encoder = new TextEncoder();
  let active = null;

  return new ReadableStream({
    async start(controller) {
      let resultStarted = false;
      const send = (chunk) => {
        try { controller.enqueue(chunk); return true; }
        catch { return false; } // client went away
      };
      const sendText = (text) => send(encoder.encode(text));
      const beat = setInterval(() => {
        if (!resultStarted) sendText(": ping\n\n");
      }, HEARTBEAT_MS);

      if (!sendText(flushComment())) {
        clearInterval(beat);
        clearTimeout(deadline);
        abort.abort();
        try { controller.close(); } catch { /* already closed */ }
        return;
      }

      try {
        const upstream = await upstreamPromise;
        active = upstream;

        if (!upstream.ok) {
          const text = await upstream.text(); // read before switching to data
          clearInterval(beat);
          resultStarted = true;
          sendText(`data: ${JSON.stringify({
            error: { message: upstreamErrorMessage(text, upstream.status), code: upstream.status },
          })}\n\n`);
        } else {
          await bumpQuota(env, role);
          if (!upstream.body) throw new Error("SenseNova returned an empty response body.");
          const reader = upstream.body.getReader();
          /* Read the first chunk before starting the data frame: if the body
           * fails immediately, the catch below can still send a clean error. */
          const first = await reader.read();
          if (first.done) throw new Error("SenseNova returned an empty response body.");
          clearInterval(beat); // no comments inside the data frame
          resultStarted = true;
          if (sendText("data: ") && send(sanitizeSse(first.value))) {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              if (!send(sanitizeSse(value))) break;
            }
          }
          sendText("\n\n");
        }
        try { controller.close(); } catch { /* already closed */ }
      } catch (err) {
        clearInterval(beat);
        const message = state.timedOut
          ? `SenseNova did not finish within ${Math.max(1, Math.round(timeoutMs / 60000))} minute(s).`
          : abort.signal.aborted
            ? "Generation was canceled."
            : `Could not reach SenseNova: ${err?.message || err}`;
        if (!resultStarted) sendText(`data: ${JSON.stringify({ error: { message } })}\n\n`);
        try { controller.close(); } catch { /* already closed */ }
      } finally {
        clearInterval(beat);
        clearTimeout(deadline);
      }
    },
    cancel() {
      clearTimeout(deadline);
      abort.abort();
      try { active?.body?.cancel().catch(() => {}); } catch { /* locked or gone */ }
    },
  });
}

/* A comment line full of random printable characters. Spaces compress to
 * almost nothing, so random bytes are what force an early flush. */
function flushComment() {
  const bytes = new Uint8Array(FLUSH_BYTES);
  crypto.getRandomValues(bytes);
  let text = "";
  for (let i = 0; i < bytes.length; i++) text += String.fromCharCode(33 + (bytes[i] % 90));
  return `: ${text}\n\n`;
}

/* A raw CR/LF inside an SSE data field would split the frame. SenseNova
 * returns compact JSON, where bare newlines are insignificant whitespace. */
function sanitizeSse(chunk) {
  let found = false;
  for (let i = 0; i < chunk.length; i++) {
    const b = chunk[i];
    if (b === 10 || b === 13) { found = true; break; }
  }
  if (!found) return chunk;
  const out = new Uint8Array(chunk.length);
  for (let i = 0; i < chunk.length; i++) {
    const b = chunk[i];
    out[i] = b === 10 || b === 13 ? 32 : b;
  }
  return out;
}
