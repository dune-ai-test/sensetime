/* Model catalog helpers shared by the Cloudflare Functions and the Render
 * server/bot. The catalog itself is data (public/models.json, a KV value, or
 * MODELS_JSON) — this module only normalizes it and answers the questions the
 * UI and bots ask: which models exist, which one edits, is a size legal, what
 * tag does a model use.
 */

const SIZE_RE = /^\d{3,4}x\d{3,4}$/;
const MAX_MODELS = 24;
const MAX_SIZES = 24;
const MAX_ID = 120;

/* Tags with a fixed meaning may not double as model shortcuts. */
const RESERVED_SHORTS = new Set([
  "auto", "jpeg", "jpg", "png", "webp", "watermark", "wm", "noextend", "edit",
]);

const str = (v, fallback = "", max = 200) =>
  typeof v === "string" ? v.trim().slice(0, max) : fallback;

const int = (v, fallback, min, max) => {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

function slug(v, fallback) {
  const s = String(v || "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 20);
  return s || fallback;
}

const DEFAULT_RULE = { step: 32, min: 512, max: 4096, maxRatio: 3 };

function normalizeModel(id, raw, index, usedShorts) {
  const m = raw && typeof raw === "object" ? raw : {};

  const sizes = [];
  if (Array.isArray(m.sizes)) {
    for (const item of m.sizes) {
      const size = String(item || "").toLowerCase().trim();
      if ((size === "auto" || SIZE_RE.test(size)) && !sizes.includes(size)) sizes.push(size);
      if (sizes.length >= MAX_SIZES) break;
    }
  }
  if (!sizes.includes("auto")) sizes.unshift("auto");

  const base = slug(m.short || id.replace(/^sensenova-/, ""), `m${index + 1}`);
  let short = base;
  let n = 2;
  while (usedShorts.has(short) || RESERVED_SHORTS.has(short)) {
    short = `${base}${n}`.slice(0, 20);
    n += 1;
  }
  usedShorts.add(short);

  const sizeMode = ["flex", "fixed", "any"].includes(m.sizeMode) ? m.sizeMode : "fixed";
  const rule = m.sizeRule && typeof m.sizeRule === "object" ? m.sizeRule : {};
  const desc = str(m.desc, "", 160);
  const note = str(m.note, "", 100);

  return {
    name: str(m.name, id, 60),
    short,
    desc: desc || note,
    note: note || desc,
    edit: m.edit === true,
    /* null = leave the API default alone; true/false = send self_correction. */
    selfCorrection: typeof m.selfCorrection === "boolean" ? m.selfCorrection : null,
    sizes,
    sizeMode,
    sizeRule: {
      step: int(rule.step, DEFAULT_RULE.step, 1, 1024),
      min: int(rule.min, DEFAULT_RULE.min, 16, 16384),
      max: int(rule.max, DEFAULT_RULE.max, 16, 16384),
      maxRatio: int(rule.maxRatio, DEFAULT_RULE.maxRatio, 1, 100),
    },
  };
}

/* Returns a clean catalog, or null when there is nothing usable. Accepts the
 * raw JSON from models.json / KV / MODELS_JSON (extra fields are ignored). */
export function normalizeManifest(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const input = src.models && typeof src.models === "object" ? src.models : {};
  const models = {};
  const usedShorts = new Set();

  let index = 0;
  for (const [rawId, value] of Object.entries(input)) {
    if (index >= MAX_MODELS) break;
    const id = String(rawId || "").trim();
    if (!id || id.length > MAX_ID) continue;
    if (!/^[a-z0-9][a-z0-9._:-]*$/i.test(id)) continue;
    models[id] = normalizeModel(id, value, index, usedShorts);
    index += 1;
  }

  const ids = Object.keys(models);
  if (!ids.length) return null;

  let def = str(src.default, "", MAX_ID + 1);
  if (!models[def]) def = ids[0];

  let editModel = str(src.editModel, "", MAX_ID + 1);
  if (!models[editModel]?.edit) editModel = ids.find((id) => models[id].edit) || "";

  return {
    version: int(src.version, 1, 1, 999),
    default: def,
    editModel,
    models,
  };
}

export function modelInfo(catalog, id) {
  const hit = catalog?.models?.[id];
  if (hit) return hit;
  return {
    name: String(id || "unknown"),
    short: slug(id, "model"),
    desc: "",
    note: "",
    edit: false,
    selfCorrection: null,
    sizes: ["auto"],
    sizeMode: "fixed",
    sizeRule: { ...DEFAULT_RULE },
  };
}

export function editModelId(catalog) {
  if (catalog?.editModel && catalog.models?.[catalog.editModel]?.edit) return catalog.editModel;
  return Object.keys(catalog?.models || {}).find((id) => catalog.models[id].edit) || "";
}

/* Maps a per-message tag like [lite] or a callback value back to the id. */
export function modelIdByShort(catalog, short) {
  const wanted = String(short || "").toLowerCase();
  if (!wanted) return "";
  for (const [id, m] of Object.entries(catalog?.models || {})) {
    if (m.short === wanted) return id;
  }
  return "";
}

export function isSizeValid(catalog, modelId, size) {
  const m = modelInfo(catalog, modelId);
  const value = String(size || "").toLowerCase().trim();
  if (value === "auto") return true;
  if (!SIZE_RE.test(value)) return false;
  if (m.sizes.includes(value)) return true;
  if (m.sizeMode === "fixed") return false;
  if (m.sizeMode === "any") return true;

  const [w, h] = value.split("x").map(Number);
  const r = m.sizeRule;
  return (
    w >= r.min && h >= r.min &&
    w <= r.max && h <= r.max &&
    w % r.step === 0 && h % r.step === 0 &&
    w / h <= r.maxRatio && h / w <= r.maxRatio
  );
}

export function defaultsFor(catalog) {
  return {
    model: catalog.default,
    size: "auto",
    output_format: "png",
    watermark: false,
    prompt_extend: true,
  };
}

/* "[lite] [fast]" — the tag line in /start help. */
export function helpTags(catalog) {
  return Object.values(catalog?.models || {}).map((m) => `[${m.short}]`).join(" ");
}
