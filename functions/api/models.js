/* GET /api/models — the runtime model catalog.
 *
 * The frontend and the Telegram bots all read this instead of hardcoding
 * models. Edit the value at KV key "models.json" (bindings: MODELS, CONFIG,
 * or the existing LOGS namespace) and the change lands on the next request.
 * Without a KV override the route serves public/models.json.
 *
 * The `suggestions` array is optional: ids returned by SenseNova's
 * /v1/models endpoint that are not yet in the catalog, refreshed hourly.
 */

import { json } from "../_shared/auth.js";
import { readCatalog, readDiscovery, refreshDiscovery, newSuggestions } from "../_shared/models.js";

export async function onRequestGet(context) {
  const { request, env } = context;

  const { catalog, source } = await readCatalog(env, request);
  if (!catalog) {
    return json({
      error: {
        message: "Model catalog is missing. Add public/models.json, or put a models.json value in KV (binding MODELS, CONFIG or LOGS).",
      },
    }, 500);
  }

  let discovery = await readDiscovery(env);
  if (!discovery && typeof context.waitUntil === "function") context.waitUntil(refreshDiscovery(env));

  return json(
    {
      ...catalog,
      source,
      suggestions: newSuggestions(catalog, discovery),
      discoveredAt: discovery?.at || null,
    },
    200,
    { "Cache-Control": "no-store" },
  );
}
