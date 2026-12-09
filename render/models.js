/* Model catalog loader for the Render server and long-poll bot.
 *
 * Source priority:
 *   1. MODELS_JSON environment variable (edit it in the Render dashboard)
 *   2. public/models.json (the repo default)
 *
 * The file is re-read every few seconds, so a redeploy or a local edit shows
 * up without restarting. The env var is the zero-code dashboard knob.
 */

import { readFile } from "node:fs/promises";
import { normalizeManifest } from "../shared/catalog.js";

const FILE = new URL("../public/models.json", import.meta.url);
const TTL_MS = 5000;

let cached = null;
let cachedAt = 0;

export async function loadCatalog() {
  const now = Date.now();
  if (cached && now - cachedAt < TTL_MS) return cached;

  let raw = null;
  if (process.env.MODELS_JSON) {
    try {
      raw = JSON.parse(process.env.MODELS_JSON);
    } catch (err) {
      console.error("MODELS_JSON is not valid JSON:", err.message);
    }
  }
  if (!raw) {
    try {
      raw = JSON.parse(await readFile(FILE, "utf8"));
    } catch (err) {
      console.error("Could not read public/models.json:", err.message);
    }
  }

  cached = normalizeManifest(raw);
  cachedAt = now;
  return cached;
}
