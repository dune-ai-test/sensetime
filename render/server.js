/* Nova Studio — single-server build for Render (Web Service).
 * Serves the static frontend AND mirrors the Cloudflare Pages routes:
 *   POST /login            -> verify shared password, set session cookie
 *   POST /logout           -> clear cookie
 *   GET  /me               -> { signedIn }
 *   GET  /api/models       -> runtime model catalog                     (auth required)
 *   POST /api/generate     -> SenseNova /v1/images/{generations|edits}  (auth required)
 *   GET  /api/proxy-image  -> safe passthrough of sensenova CDN images   (auth required)
 * Env: SENSENOVA_API_KEY, LOGIN_PASSWORD, optional MODELS_JSON. Zero npm dependencies.
 */

import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHmac, timingSafeEqual, randomBytes } from "node:crypto";
import { loadCatalog } from "./models.js";
import { isSizeValid } from "../shared/catalog.js";
import { upstreamErrorMessage } from "../shared/upstream.js";
import { APP_VERSION } from "../shared/version.js";

const ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)));
const PUBLIC_DIR = join(ROOT, "..", "public");
const UPSTREAM = "https://token.sensenova.ai/v1/images";
const PORT = process.env.PORT || 8787;
const KEY = process.env.SENSENOVA_API_KEY || "";
const PASSWORD = process.env.LOGIN_PASSWORD || "";
const SESSION_COOKIE = "nova_session";
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_STREAM_AFTER_MS = 30 * 1000;
const HEARTBEAT_MS = 10 * 1000;

const hmac = (pwd) => createHmac("sha256", String(pwd)).update("nova-session-v1").digest("hex");

function sessionOk(req) {
  if (!PASSWORD) return false;
  const header = req.headers.cookie || "";
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1 || part.slice(0, eq).trim() !== SESSION_COOKIE) continue;
    const given = Buffer.from(part.slice(eq + 1).trim());
    const want = Buffer.from(hmac(PASSWORD));
    return given.length === want.length && timingSafeEqual(given, want);
  }
  return false;
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
};

const sendJson = (res, status, obj, extraHeaders = {}) => {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body), ...extraHeaders });
  res.end(body);
};

const positive = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

const timeoutMessage = (ms) =>
  `SenseNova did not finish within ${Math.max(1, Math.round(ms / 60000))} minute(s).`;

const sessionCookie = (token, maxAge) =>
  `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

async function handleLogin(req, res) {
  if (!PASSWORD) return sendJson(res, 500, { error: { message: "Server is missing the LOGIN_PASSWORD environment variable." } });
  let body;
  try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { error: { message: e.message } }); }
  const given = Buffer.from(String(body.password || ""));
  const want = Buffer.from(PASSWORD);
  if (given.length === want.length && timingSafeEqual(given, want)) {
    return sendJson(res, 200, { ok: true }, { "Set-Cookie": sessionCookie(hmac(PASSWORD), 60 * 60 * 24 * 30) });
  }
  return sendJson(res, 401, { error: { message: "Incorrect password." } });
}

const readJsonBody = (req) =>
  new Promise((fulfill, reject) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
      if (raw.length > 30_000_000) reject(new Error("Body too large.")); // base64 images get big
    });
    req.on("end", () => {
      try { fulfill(JSON.parse(raw || "{}")); }
      catch { reject(new Error("Request body must be JSON.")); }
    });
    req.on("error", reject);
  });

async function handleModels(res) {
  const catalog = await loadCatalog();
  if (!catalog) {
    return sendJson(res, 500, { error: { message: "Model catalog is missing (public/models.json or MODELS_JSON)." } });
  }
  return sendJson(res, 200, {
    ...catalog,
    source: process.env.MODELS_JSON ? "env" : "file",
    suggestions: [],
  }, { "Cache-Control": "no-store" });
}

async function handleGenerate(req, res) {
  if (!KEY) return sendJson(res, 500, { error: { message: "Server is missing the SENSENOVA_API_KEY environment variable." } });

  let body;
  try { body = await readJsonBody(req); }
  catch (e) { return sendJson(res, 400, { error: { message: e.message } }); }

  const mode = body.mode === "edit" ? "edit" : "generate";
  const payload = {
    model: String(body.model || ""),
    prompt: String(body.prompt || ""),
    size: body.size || "auto",
    n: 1,
    output_format: ["png", "jpeg", "webp"].includes(body.output_format) ? body.output_format : "png",
    response_format: "b64_json",
    watermark: body.watermark === true,
    prompt_extend: body.prompt_extend !== false,
  };

  if (!payload.model) return sendJson(res, 400, { error: { message: "model is required." } });
  if (!payload.prompt.trim()) return sendJson(res, 400, { error: { message: "prompt is required." } });

  const catalog = await loadCatalog();
  if (!catalog) {
    return sendJson(res, 500, { error: { message: "Model catalog is unavailable (public/models.json or MODELS_JSON)." } });
  }
  const info = catalog.models[payload.model];
  if (!info) {
    return sendJson(res, 400, { error: { message: `Unknown model "${payload.model}". Add it to the model catalog first.` } });
  }
  if (!isSizeValid(catalog, payload.model, payload.size)) {
    return sendJson(res, 400, { error: { message: `Size ${payload.size} is not valid for ${info.name}.` } });
  }
  if (mode === "edit" && !info.edit) {
    return sendJson(res, 400, { error: { message: `${info.name} does not support image editing.` } });
  }
  if (typeof info.selfCorrection === "boolean") payload.self_correction = info.selfCorrection;

  if (mode === "edit") {
    if (!Array.isArray(body.images) || !body.images.length) {
      return sendJson(res, 400, { error: { message: "Edit mode requires at least one image." } });
    }
    if (body.images.length > 5) {
      return sendJson(res, 400, { error: { message: "Up to 5 reference images are supported." } });
    }
    payload.images = [];
    for (const [i, item] of body.images.entries()) {
      const url = item?.image_url;
      if (typeof url !== "string" || !/^(https:|data:image\/)/.test(url)) {
        return sendJson(res, 400, { error: { message: `images[${i}].image_url must be an https URL or a data:image/*;base64 URI.` } });
      }
      payload.images.push({ image_url: url });
    }
  }

  const timeoutMs = positive(process.env.GENERATION_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
  const streamAfterMs = Math.min(
    positive(process.env.GENERATION_STREAM_AFTER_MS, DEFAULT_STREAM_AFTER_MS),
    timeoutMs,
  );
  const state = { timedOut: false };
  const abort = new AbortController();
  const deadline = setTimeout(() => {
    state.timedOut = true;
    abort.abort();
  }, timeoutMs);
  res.on("close", () => {
    if (!res.writableEnded) abort.abort();
  });

  const upstreamPromise = fetch(`${UPSTREAM}/${mode === "edit" ? "edits" : "generations"}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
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
  } catch (e) {
    clearTimeout(deadline);
    clearTimeout(slowTimer);
    return sendJson(res, 502, {
      error: { message: state.timedOut ? timeoutMessage(timeoutMs) : `Could not reach SenseNova: ${e.message}` },
    });
  }

  if (upstream) {
    clearTimeout(slowTimer);
    if (!upstream.ok) {
      clearTimeout(deadline);
      const text = await upstream.text();
      return sendJson(res, upstream.status === 429 ? 429 : 502, {
        error: { message: upstreamErrorMessage(text, upstream.status), code: upstream.status },
      });
    }
    if (res.destroyed) {
      clearTimeout(deadline);
      return;
    }
    res.writeHead(200, {
      "Content-Type": upstream.headers.get("content-type") || "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    await pipeUpstream(upstream, res, deadline);
    return;
  }

  /* Same proxy workaround as the Cloudflare function: commit to an SSE
   * stream and keep it alive until SenseNova answers. */
  if (res.destroyed) {
    clearTimeout(deadline);
    return;
  }
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-store, no-transform",
    "X-Accel-Buffering": "no",
    "X-Nova-Stream": "sse",
  });
  if (!res.destroyed) res.write(`: ${randomBytes(8192).toString("base64")}\n\n`);

  let resultStarted = false;
  const beat = setInterval(() => {
    if (!resultStarted && !res.destroyed) res.write(": ping\n\n");
  }, HEARTBEAT_MS);

  try {
    const up = await upstreamPromise;
    if (!up.ok) {
      const text = await up.text();
      clearInterval(beat);
      resultStarted = true;
      if (!res.destroyed) {
        res.end(`data: ${JSON.stringify({
          error: { message: upstreamErrorMessage(text, up.status), code: up.status },
        })}\n\n`);
      }
    } else {
      if (!up.body) throw new Error("SenseNova returned an empty response body.");
      const text = await up.text(); // buffered here; Render has the memory
      clearInterval(beat);
      resultStarted = true;
      if (!res.destroyed) res.end(`data: ${text.replace(/[\r\n]/g, " ")}\n\n`);
    }
  } catch (e) {
    clearInterval(beat);
    if (!resultStarted) {
      const message = state.timedOut
        ? timeoutMessage(timeoutMs)
        : abort.signal.aborted
          ? "Generation was canceled."
          : `Could not reach SenseNova: ${e.message}`;
      if (!res.destroyed) res.end(`data: ${JSON.stringify({ error: { message } })}\n\n`);
    } else {
      res.destroy();
    }
  } finally {
    clearInterval(beat);
    clearTimeout(deadline);
  }
}

/* Stream the upstream body to the client without buffering it. pipeline()
 * handles backpressure and ends the response. */
async function pipeUpstream(upstream, res, deadline) {
  try {
    if (!upstream.body) throw new Error("SenseNova returned an empty response body.");
    await pipeline(Readable.fromWeb(upstream.body), res);
  } catch (e) {
    if (res.destroyed) return;
    if (!res.headersSent) {
      sendJson(res, 502, { error: { message: e.message } });
      return;
    }
    if (!res.writableEnded) res.destroy(e);
  } finally {
    clearTimeout(deadline);
  }
}

async function handleProxyImage(req, res, url) {
  const target = url.searchParams.get("url");
  if (!target) return sendJson(res, 400, { error: { message: "Missing ?url=" } });
  let parsed;
  try { parsed = new URL(target); }
  catch { return sendJson(res, 400, { error: { message: "Invalid URL." } }); }
  if (!/(^|\.)sensenova\.(ai|dev|cn)$/.test(parsed.hostname)) {
    return sendJson(res, 400, { error: { message: "Only sensenova CDN URLs are allowed." } });
  }
  try {
    const upstream = await fetch(parsed.toString());
    if (!upstream.ok) return sendJson(res, 502, { error: { message: `Upstream returned ${upstream.status}.` } });
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.writeHead(200, {
      "Content-Type": upstream.headers.get("content-type") || "image/png",
      "Content-Length": buf.length,
      "Cache-Control": "public, max-age=60",
    });
    res.end(buf);
  } catch (e) {
    sendJson(res, 502, { error: { message: `Fetch failed: ${e.message}` } });
  }
}

async function serveStatic(res, pathname) {
  const file = pathname === "/" ? "/index.html" : pathname;
  const abs = normalize(join(PUBLIC_DIR, file));
  if (!abs.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end("Forbidden"); }
  try {
    const info = await stat(abs);
    if (info.isDirectory()) throw new Error("dir");
    const data = await readFile(abs);
    res.writeHead(200, { "Content-Type": MIME[extname(abs)] || "application/octet-stream" });
    res.end(data);
  } catch {
    try {
      const data = await readFile(join(PUBLIC_DIR, "index.html"));
      res.writeHead(200, { "Content-Type": MIME[".html"] });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end("Not found");
    }
  }
}

createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
  if (p === "/ping") {
    return sendJson(res, 200, {
      app: "nova-studio",
      version: APP_VERSION,
      runtime: "node",
      stream: "sse",
      streamAfterMs: positive(process.env.GENERATION_STREAM_AFTER_MS, DEFAULT_STREAM_AFTER_MS),
      timeoutMs: positive(process.env.GENERATION_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
    }, { "Cache-Control": "no-store" });
  }

  if (p === "/login" && req.method === "POST") return handleLogin(req, res);
  if (p === "/logout" && req.method === "POST") return sendJson(res, 200, { ok: true }, { "Set-Cookie": sessionCookie("", 0) });
  if (p === "/me") return sendJson(res, 200, { signedIn: sessionOk(req) });

  if (p.startsWith("/api/")) {
    if (!sessionOk(req)) return sendJson(res, 401, { error: { message: "Not signed in.", code: 401 } });
    if (p === "/api/models" && req.method === "GET") return handleModels(res);
    if (p === "/api/generate" && req.method === "POST") return handleGenerate(req, res);
    if (p === "/api/proxy-image" && req.method === "GET") return handleProxyImage(req, res, url);
    return sendJson(res, 404, { error: { message: "Unknown API route." } });
  }
  return serveStatic(res, decodeURIComponent(p));
}).listen(PORT, () => console.log(`Nova Studio on http://localhost:${PORT}`));
