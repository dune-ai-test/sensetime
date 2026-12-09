/* Loads the model catalog inside Cloudflare Pages Functions.
 *
 * Source priority:
 *   1. KV key "models.json" in the MODELS (or CONFIG, or legacy LOGS) namespace
 *   2. the static asset /models.json (public/models.json)
 *
 * The KV override is what makes model changes a dashboard edit: update the
 * value, and both the site (/api/models) and the Telegram webhook (/tg) pick
 * it up on the next request. Nothing model-specific lives in the code.
 */

import { normalizeManifest } from "../../shared/catalog.js";

export const CATALOG_KEY = "models.json";
const DISCOVERY_KEY = "models.discovery";
const DISCOVERY_TTL = 3600;
const UPSTREAM_MODELS = "https://token.sensenova.ai/v1/models";

const storesFor = (env) => [env.MODELS, env.CONFIG, env.LOGS].filter(Boolean);
const storeFor = (env) => storesFor(env)[0] || null;

export async function readCatalog(env, request) {
  /* Check every candidate binding, not just the first one that exists: a
   * dedicated MODELS namespace may be bound before the key is created while
   * the catalog still lives in LOGS. */
  for (const store of storesFor(env)) {
    try {
      const raw = await store.get(CATALOG_KEY);
      if (raw) {
        const catalog = normalizeManifest(JSON.parse(raw));
        if (catalog) return { catalog, source: "kv" };
      }
    } catch { /* malformed KV value: try the next binding / the asset */ }
  }

  if (request && env.ASSETS) {
    try {
      const url = new URL("/models.json", request.url).toString();
      const res = await env.ASSETS.fetch(url);
      if (res.ok) {
        const catalog = normalizeManifest(await res.json());
        if (catalog) return { catalog, source: "asset" };
      }
    } catch { /* assets binding unavailable */ }
  }

  return { catalog: null, source: "missing" };
}

/* Optional upstream discovery. Results are cached in KV for an hour so a page
 * load never waits on SenseNova; the first load fills the cache in the
 * background and the next one shows suggestions. */
export async function readDiscovery(env) {
  for (const store of storesFor(env)) {
    try {
      const raw = await store.get(DISCOVERY_KEY);
      if (raw) return JSON.parse(raw);
    } catch { /* try the next binding */ }
  }
  return null;
}

export async function refreshDiscovery(env) {
  if (["off", "0", "false"].includes(String(env.MODEL_DISCOVERY || "").toLowerCase())) return null;
  if (!env.SENSENOVA_API_KEY) return null;
  const store = storeFor(env);
  if (!store) return null;

  const remember = async (payload, ttl) => {
    try { await store.put(DISCOVERY_KEY, JSON.stringify(payload), { expirationTtl: ttl }); } catch { /* best effort */ }
    return null;
  };

  try {
    const res = await fetch(UPSTREAM_MODELS, {
      headers: { Authorization: `Bearer ${env.SENSENOVA_API_KEY}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return remember({ at: Date.now(), ids: [], failed: res.status }, 600);
    const data = await res.json();
    const rows = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
    const ids = [...new Set(
      rows
        .map((m) => (typeof m === "string" ? m : m?.id || m?.model || m?.name))
        .filter((v) => typeof v === "string" && v.trim())
        .map((v) => v.trim()),
    )].slice(0, 200);
    const payload = { at: Date.now(), ids };
    await remember(payload, DISCOVERY_TTL);
    return payload;
  } catch {
    return remember({ at: Date.now(), ids: [], failed: true }, 600);
  }
}

export function newSuggestions(catalog, discovery) {
  if (!catalog || !Array.isArray(discovery?.ids)) return [];
  return [...new Set(discovery.ids)].filter((id) => !catalog.models[id]);
}
