/* POST /api/generate — proxied to SenseNova /v1/images/{generations|edits}.
 * Auth is enforced by functions/api/_middleware.js.
 * Secrets: SENSENOVA_API_KEY, LOGIN_PASSWORD (Pages env vars).
 */

const UPSTREAM = "https://token.sensenova.ai/v1/images";

import { sessionRole } from "../_shared/auth.js";
import { usedDemo, bumpDemo, bumpGlobal, demoLimit } from "../_shared/quota.js";
import { readCatalog } from "../_shared/models.js";
import { isSizeValid } from "../../shared/catalog.js";

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json" },
  });

export async function onRequestPost(context) {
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

  if (mode === "edit") {
    if (!Array.isArray(body.images) || !body.images.length) {
      return json({ error: { message: "Edit mode requires at least one image." } }, 400);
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

  let upstream;
  try {
    upstream = await fetch(`${UPSTREAM}/${mode === "edit" ? "edits" : "generations"}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.SENSENOVA_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    return json({ error: { message: `Could not reach SenseNova: ${err.message}` } }, 502);
  }

  const text = await upstream.text();
  if (!upstream.ok) {
    let message = `SenseNova returned HTTP ${upstream.status}.`;
    try {
      message = JSON.parse(text)?.error?.message || message;
    } catch { /* non-JSON error body */ }
    return json({ error: { message, code: upstream.status } }, upstream.status === 429 ? 429 : 502);
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return json({ error: { message: "SenseNova returned a non-JSON response." } }, 502);
  }
  if (data?.data?.[0]?.b64_json || data?.data?.[0]?.url) {
    await bumpGlobal(env); // shared budget for the header pill
    if (role === "demo") await bumpDemo(env);
  }
  return json(data);
}
