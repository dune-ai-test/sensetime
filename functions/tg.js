/* Nova Studio Telegram bot — POST /tg (webhook receiver)
 *
 * Lives in the SAME Pages project as the website, so it reuses
 * SENSENOVA_API_KEY. Not under /api/, so the site's cookie middleware
 * does not apply — Telegram authenticates with a secret header instead.
 *
 * Env vars:
 *   SENSENOVA_API_KEY         (shared with the site)
 *   TELEGRAM_BOT_TOKEN        from @BotFather
 *   TELEGRAM_ALLOWED_IDS      comma-separated numeric Telegram user IDs
 *   TELEGRAM_WEBHOOK_SECRET   any long random string, sent by Telegram as a header
 */

import { log } from "./_shared/log.js";
import { bumpGlobal } from "./_shared/quota.js";
import { readCatalog } from "./_shared/models.js";
import { upstreamErrorMessage } from "../shared/upstream.js";
import {
  defaultsFor, editModelId, helpTags, isSizeValid, modelIdByShort, modelInfo,
} from "../shared/catalog.js";

const UPSTREAM = "https://token.sensenova.ai/v1/images";

/* Per-chat settings. Pages Functions are stateless between isolates, so this
 * memory survives only while an isolate lives (~minutes of traffic); after a
 * reset, defaults apply. [tags] in a message ALWAYS override — most reliable. */
const TTL_MS = 1000 * 60 * 60 * 6;
const CHATS = new Map();

function sanitizeSettings(s, cat) {
  if (!cat.models[s.model]) s.model = cat.default;
  if (!isSizeValid(cat, s.model, s.size)) s.size = "auto";
  return s;
}

function settingsFor(chatId, cat) {
  const hit = CHATS.get(chatId);
  if (hit && Date.now() - hit.ts < TTL_MS) return sanitizeSettings(hit, cat);
  const fresh = { ...defaultsFor(cat), ts: Date.now() };
  CHATS.set(chatId, fresh);
  return fresh;
}

function applySetting(chatId, key, value, cat) {
  const s = settingsFor(chatId, cat);
  if (key === "model") {
    const id = modelIdByShort(cat, value);
    if (id) s.model = id;
    // keep size legal for the new model
    if (!isSizeValid(cat, s.model, s.size)) s.size = "auto";
  } else if (key === "size") {
    s.size = value;
  } else if (key === "format") {
    s.output_format = value;
  } else if (key === "watermark" || key === "extend") {
    s[key === "extend" ? "prompt_extend" : "watermark"] = !s[key === "extend" ? "prompt_extend" : "watermark"];
  }
  s.ts = Date.now();
  return s;
}

const helpText = (cat) => `Nova Studio — SenseNova image bot

Send any text and you get an image back.

Commands (each opens a button menu):
  /model   choose model
  /size    choose size (or /size 2720x1536)
  /format  PNG or JPEG
  /options watermark · prompt rewriting
  /settings show current setup
  /reset   back to defaults
  /id      your numeric id

Per-message tags (always work, even after a bot restart):
  ${helpTags(cat)} [auto] [2048x2048] [jpeg] [png]
  [watermark] [noextend]
e.g.  [${modelInfo(cat, cat.default).short}][2048x2048] neon Tokyo street in the rain

Edit a photo: reply to any photo with an instruction, e.g. "make it snow".`;

/* ---------- entry ---------- */

export async function onRequestPost(context) {
  const { request, env } = context;

  const secret = env.TELEGRAM_WEBHOOK_SECRET || "";
  if (!secret) return new Response("TELEGRAM_WEBHOOK_SECRET is not configured", { status: 500 });
  if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== secret) {
    return new Response("forbidden", { status: 403 });
  }

  let update;
  try {
    update = await request.json();
  } catch {
    return new Response("bad json");
  }

  /* Work happens INSIDE this request (like the website does) — background
   * waitUntil continuations are capped ~30 s and were silently killing slow
   * generations. Telegram gives up waiting after ~60 s and retries, so KV
   * dedupes by update_id: "running" (10 min) then "done" (24 h). Clients
   * disconnecting does not cancel the Worker — the photo still gets sent. */
  const dedupeKey = Number.isInteger(update.update_id) ? `upd-${update.update_id}` : "";
  if (dedupeKey && env.LOGS) {
    const prev = await env.LOGS.get(dedupeKey);
    if (prev) return new Response(`duplicate update ignored (${prev})`);
    await env.LOGS.put(dedupeKey, "running", { expirationTtl: 600 });
  }
  try {
    const { catalog } = await readCatalog(env, request);
    await handleUpdate(update, env, catalog);
    if (dedupeKey && env.LOGS) await env.LOGS.put(dedupeKey, "done", { expirationTtl: 86400 });
  } catch (err) {
    log(env, update?.message?.chat?.id ?? update?.callback_query?.message?.chat?.id ?? "?", "crash", (err.stack || err).toString());
    if (dedupeKey && env.LOGS) await env.LOGS.delete(dedupeKey); // let Telegram's retry re-run it
  }
  return new Response("ok");
}

/* ---------- routing ---------- */

async function handleUpdate(update, env, cat) {
  if (update.callback_query) return handleCallback(update.callback_query, env, cat);

  const msg = update.message || update.channel_post;
  if (!msg?.chat) return;

  const chatId = msg.chat.id;
  const userId = msg.from?.id ?? 0;
  const text = (msg.text || "").trim();
  log(env, chatId, "msg", `${userId}: ${text.slice(0, 120) || (msg.photo || msg.reply_to_message?.photo ? "[photo]" : "[empty]")}`);

  if (!cat) {
    if (text.startsWith("/id")) return send(env, chatId, `Your Telegram id: ${userId}\n(chat id: ${chatId})`);
    return send(env, chatId, "Model catalog unavailable — add public/models.json, or a models.json value in KV (binding MODELS, CONFIG or LOGS).");
  }

  if (/^\/(start|help)/.test(text)) return send(env, chatId, helpText(cat));
  if (text.startsWith("/id")) return send(env, chatId, `Your Telegram id: ${userId}\n(chat id: ${chatId})`);

  const allowed = (env.TELEGRAM_ALLOWED_IDS || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!allowed.length) {
    log(env, chatId, "deny:nolist", `id=${userId}`);
    return send(env, chatId, `The bot has no allowlist configured yet. Your id is ${userId} — set TELEGRAM_ALLOWED_IDS in Cloudflare to unlock generation.`);
  }
  if (!allowed.includes(String(userId))) {
    log(env, chatId, "deny", `id=${userId}`);
    return send(env, chatId, `Not authorized. Your id (${userId}) is not in the allowlist.`);
  }
  if (!env.SENSENOVA_API_KEY) {
    log(env, chatId, "err:noapikey", "");
    return send(env, chatId, "Server is missing SENSENOVA_API_KEY.");
  }

  if (text.startsWith("/")) return handleCommand(env, chatId, text, cat);

  const { tokens, rest } = parseTags(text);
  const replyPhoto = msg.reply_to_message?.photo;

  if (replyPhoto?.length) {
    await editPhoto(env, chatId, replyPhoto, rest || "improve this image", tokens, cat);
  } else if (rest) {
    await generate(env, chatId, rest, tokens, cat);
  } else {
    await send(env, chatId, "Send a prompt (see /start for options).");
  }
}

async function handleCommand(env, chatId, text, cat) {
  const [cmd, arg = ""] = text.split(/\s+/);
  const s = settingsFor(chatId, cat);
  switch (cmd.split("@")[0]) {
    case "/model":
      return send(env, chatId, menuText("model", s, cat), keyboard("model", s, cat));
    case "/size":
      if (arg && /^(\d{3,4})x(\d{3,4})$/i.test(arg)) {
        const size = arg.toLowerCase();
        if (!isSizeValid(cat, s.model, size)) {
          return send(env, chatId, `⚠️ ${size} is not valid for ${modelInfo(cat, s.model).name}.`);
        }
        applySetting(chatId, "size", size, cat);
        return send(env, chatId, `Size set to ${size}.`);
      }
      return send(env, chatId, menuText("size", s, cat), keyboard("size", s, cat));
    case "/format":
      return send(env, chatId, menuText("format", s, cat), keyboard("format", s, cat));
    case "/options":
      return send(env, chatId, menuText("opt", s, cat), keyboard("opt", s, cat));
    case "/settings":
      return send(env, chatId, settingsLine(s, cat));
    case "/reset":
      CHATS.set(chatId, { ...defaultsFor(cat), ts: Date.now() });
      return send(env, chatId, `Defaults restored (${modelInfo(cat, cat.default).name} · auto · png · no watermark · rewrite on).`);
    default:
      return send(env, chatId, "Unknown command. Try /start");
  }
}

/* ---------- inline keyboards ---------- */

async function handleCallback(cb, env, cat) {
  const chatId = cb.message?.chat?.id;
  const userId = cb.from?.id ?? 0;
  const answer = (text, showAlert) => tgJson(env, "answerCallbackQuery", { callback_query_id: cb.id, ...(text ? { text, show_alert: !!showAlert } : {}) });

  if (!chatId) return answer();
  if (!cat) return answer("Model catalog unavailable — check models.json.", true);
  const allowed = (env.TELEGRAM_ALLOWED_IDS || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!allowed.includes(String(userId))) return answer("Not authorized", true);

  const data = cb.data || "";
  log(env, chatId, "cb", `${userId}: ${data}`);
  const [kind, key, value] = data.split(":");
  const s = settingsFor(chatId, cat);

  if (kind === "menu") return editMenu(env, cb, key || "model", s, cat), answer();
  if (kind === "set") applySetting(chatId, key, value, cat);
  else if (kind === "toggle") applySetting(chatId, key, null, cat);
  else if (kind === "reset") CHATS.set(chatId, { ...defaultsFor(cat), ts: Date.now() });
  else return answer();

  const menu = kind === "reset" ? "opt" : settingMenu(key);
  const cur = kind === "reset" ? settingsFor(chatId, cat) : s;
  await Promise.all([
    editMenu(env, cb, menu, cur, cat),
    answer(kind === "toggle" ? `${settingLabel(key)}: ${settingValue(cur, key, cat)}` : settingValue(cur, key, cat)),
  ]);
}

const settingMenu = (key) => ({ model: "model", size: "size", format: "format", watermark: "opt", extend: "opt" }[key] || "model");

async function editMenu(env, cb, menu, s, cat) {
  await tgJson(env, "editMessageText", {
    chat_id: cb.message.chat.id,
    message_id: cb.message.message_id,
    text: menuText(menu, s, cat),
    reply_markup: JSON.stringify(keyboard(menu, s, cat)),
  });
}

function keyboard(menu, s, cat) {
  const on = (v) => (v ? "✓ " : "");
  const rows = [];
  if (menu === "model") {
    const entries = Object.entries(cat.models);
    for (let i = 0; i < entries.length; i += 2) {
      rows.push(entries.slice(i, i + 2).map(([id, m]) => ({
        text: `${on(s.model === id)}${m.name} — ${m.note || m.desc}`,
        callback_data: `set:model:${m.short}`,
      })));
    }
  } else if (menu === "size") {
    const sizes = modelInfo(cat, s.model).sizes;
    for (let i = 0; i < sizes.length; i += 3) {
      rows.push(sizes.slice(i, i + 3).map((sz) => ({
        text: `${on(s.size === sz)}${sz === "auto" ? "Auto" : sz}`,
        callback_data: `set:size:${sz}`,
      })));
    }
  } else if (menu === "format") {
    rows.push(["png", "jpeg"].map((f) => ({
      text: `${on(s.output_format === f)}${f.toUpperCase()}`,
      callback_data: `set:format:${f}`,
    })));
  } else if (menu === "opt") {
    rows.push([
      { text: `${s.watermark ? "✅ Watermark ON" : "⬜ Watermark OFF"}`, callback_data: "toggle:watermark" },
      { text: `${s.prompt_extend ? "✅ Rewrite ON" : "⬜ Rewrite OFF"}`, callback_data: "toggle:extend" },
    ]);
    rows.push([{ text: "♻️ Reset all settings", callback_data: "reset:x" }]);
  }
  return { inline_keyboard: rows };
}

function menuText(menu, s, cat) {
  if (menu === "model") {
    const editId = editModelId(cat);
    const editName = editId ? modelInfo(cat, editId).name : "not supported";
    return `Model (editing uses ${editName}):\n${settingsSummary(s, cat)}`;
  }
  if (menu === "size") return `Size for ${modelInfo(cat, s.model).name}:\nAuto lets the model pick. For a one-off custom size, use /size WxH or [WxH] tags.`;
  if (menu === "format") return `Output format (WebP is available on the website only):\n${settingsSummary(s, cat)}`;
  return `Options:\n${settingsSummary(s, cat)}`;
}

const settingLabel = (key) => ({ model: "Model", size: "Size", format: "Format", watermark: "Watermark", extend: "Rewrite" }[key] || key);
function settingValue(s, key, cat) {
  if (key === "model") return modelInfo(cat, s.model).name;
  if (key === "format") return s.output_format.toUpperCase();
  if (key === "watermark") return s.watermark ? "ON" : "OFF";
  if (key === "extend") return s.prompt_extend ? "ON" : "OFF";
  return s.size;
}
const settingsSummary = (s, cat) =>
  `${settingLabel("model")}: ${settingValue(s, "model", cat)}\n${settingLabel("size")}: ${settingValue(s, "size", cat)}\n${settingLabel("format")}: ${settingValue(s, "format", cat)}\n${settingLabel("watermark")}: ${settingValue(s, "watermark", cat)} · ${settingLabel("extend")}: ${settingValue(s, "extend", cat)}`;
const settingsLine = (s, cat) => `Current settings:\n${settingsSummary(s, cat)}\n\nNote: settings are kept in short-term memory and may reset — [tags] always work.`;

/* ---------- generation & editing ---------- */

function parseTags(text) {
  const tokens = [];
  let rest = text;
  let m;
  while ((m = rest.match(/^\[(\w+)\]\s*/i))) {
    tokens.push(m[1].toLowerCase());
    rest = rest.slice(m[0].length);
  }
  return { tokens, rest: rest.trim() };
}

/* Merge: stored defaults < [tags]. */
function effectiveSettings(chatId, tokens, isEdit, cat) {
  const s = { ...settingsFor(chatId, cat) };
  let note = "";
  for (const t of tokens) {
    const taggedModel = modelIdByShort(cat, t);
    if (taggedModel) s.model = taggedModel;
    else if (t === "jpeg" || t === "jpg") s.output_format = "jpeg";
    else if (t === "png") s.output_format = "png";
    else if (t === "auto") s.size = "auto";
    else if (t === "watermark" || t === "wm") s.watermark = true;
    else if (t === "noextend") s.prompt_extend = false;
    else {
      const sizeMatch = t.match(/^(\d{3,4})x(\d{3,4})$/);
      if (sizeMatch) s.size = `${sizeMatch[1]}x${sizeMatch[2]}`;
      else note = `ignored unknown tag [${t}]`;
    }
  }
  if (isEdit) {
    const id = editModelId(cat); // whichever catalog model supports edits
    if (id) s.model = id;
  }

  if (!isSizeValid(cat, s.model, s.size)) {
    note = `${note ? note + "; " : ""}[${s.size}] invalid for ${modelInfo(cat, s.model).name} — using auto`;
    s.size = "auto";
  }
  return { s, note };
}

async function generate(env, chatId, prompt, tokens, cat) {
  const { s, note } = effectiveSettings(chatId, tokens, false, cat);
  await runImageJob(env, chatId, {
    endpoint: "generations",
    label: `🎨 Generating (${modelInfo(cat, s.model).name} · ${s.size})${note ? " — ⚠️ " + note : ""}`,
    payload: { prompt, s },
  }, cat);
}

async function editPhoto(env, chatId, photoSizes, instruction, tokens, cat) {
  const { s, note } = effectiveSettings(chatId, tokens, true, cat);
  const file = photoSizes[photoSizes.length - 1]; // largest rendition
  const statusMsg = await send(env, chatId, "🖌️ Reading the photo…");
  let dataUrl;
  try {
    dataUrl = await downloadTelegramFile(env, file.file_id);
  } catch (err) {
    await edit(env, chatId, statusMsg, `Could not download that photo: ${err.message}`);
    return;
  }
  await deleteMessage(env, chatId, statusMsg);
  await runImageJob(env, chatId, {
    endpoint: "edits",
    label: `🖌️ Editing (${s.size})${note ? " — ⚠️ " + note : ""}`,
    payload: { prompt: instruction, s, images: [{ image_url: dataUrl }] },
  }, cat);
}

async function runImageJob(env, chatId, { endpoint, label, payload }, cat) {
  const { prompt, s, images } = payload;
  log(env, chatId, "job", `${endpoint} ${s.model} ${s.size} ${s.output_format} wm=${s.watermark} ext=${s.prompt_extend} :: ${prompt.slice(0, 100)}`);
  const status = await send(env, chatId, label);
  const started = Date.now();
  try {
    const res = await fetch(`${UPSTREAM}/${endpoint}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.SENSENOVA_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: s.model,
        prompt,
        size: s.size,
        n: 1,
        output_format: s.output_format,
        response_format: "b64_json",
        watermark: s.watermark,
        prompt_extend: s.prompt_extend,
        ...(typeof modelInfo(cat, s.model).selfCorrection === "boolean" ? { self_correction: modelInfo(cat, s.model).selfCorrection } : {}),
        ...(images ? { images } : {}),
      }),
    });
    const bodyText = await res.text();
    if (!res.ok) {
      const message = upstreamErrorMessage(bodyText, res.status);
      log(env, chatId, "upstream-err", `${res.status}: ${message}`);
      throw new Error(message);
    }
    const item = JSON.parse(bodyText)?.data?.[0];
    if (!item?.b64_json && !item?.url) throw new Error("The API returned no image data.");
    log(env, chatId, "upstream-ok", `${((Date.now() - started) / 1000).toFixed(1)}s, ${item.b64_json ? `${Math.round(item.b64_json.length / 1024)} KB b64` : "cdn url"}`);

    const secs = Math.max(1, Math.round((Date.now() - started) / 1000));
    const mime = `image/${s.output_format}`;
    const info = modelInfo(cat, s.model);
    const tags = [
      `[${info.short}]`,
      `[${s.size}]`,
      `[${s.output_format}]`,
      s.watermark ? "[watermark]" : "",
      s.prompt_extend ? "" : "[noextend]",
      images ? "[edit]" : "",
    ].join("");
    const caption = `${clip(prompt, 700)}\n${tags} ${info.name} · ${secs}s`;
    if (item.b64_json) {
      // Native data-URL decode — the old manual charCodeAt loop over 2M+
      // chars exhausted the Worker's CPU budget and killed the function.
      const bytes = await base64ToBytes(item.b64_json);
      await sendImage(env, chatId, bytes, mime, caption);
      log(env, chatId, "sent", `${Math.round(bytes.byteLength / 1024)} KB via bytes`);
    } else {
      await sendImage(env, chatId, item.url, mime, caption);
      log(env, chatId, "sent", "via url");
    }
    await deleteMessage(env, chatId, status);
    bumpGlobal(env); // bot jobs count toward the same budget pill
  } catch (err) {
    log(env, chatId, "fail", err.message);
    await edit(env, chatId, status, `❌ ${err.message}`);
  }
}

/* ---------- SenseNova / Telegram helpers ---------- */

/* Returns "data:image/jpeg;base64,..." for a Telegram photo file_id. */
async function downloadTelegramFile(env, fileId) {
  const meta = await tgJson(env, "getFile", { file_id: fileId });
  if (!meta.ok) throw new Error(meta.description || "getFile failed");
  const res = await fetch(`https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${meta.result.file_path}`);
  if (!res.ok) throw new Error(`photo download failed (${res.status})`);
  const mime = res.headers.get("Content-Type") || "image/jpeg";
  const bytes = new Uint8Array(await res.arrayBuffer());
  return `data:${mime};base64,${bytesToBase64(bytes)}`;
}

const send = (env, chatId, text, replyMarkup) =>
  tgJson(env, "sendMessage", {
    chat_id: chatId,
    text,
    disable_web_page_preview: true,
    ...(replyMarkup ? { reply_markup: JSON.stringify(replyMarkup) } : {}),
  }).then((r) => r.result?.message_id);

const edit = (env, chatId, messageId, text) =>
  tgJson(env, "editMessageText", { chat_id: chatId, message_id: messageId, text });

const deleteMessage = (env, chatId, messageId) =>
  messageId ? tgJson(env, "deleteMessage", { chat_id: chatId, message_id: messageId }) : Promise.resolve();

/* photo: CDN URL string (Telegram fetches it) or Uint8Array. Always sent as
 * a document — consistent delivery, no 5 MB photo cap, original bytes kept. */
async function sendImage(env, chatId, photo, mime, caption) {
  const asUrl = typeof photo === "string";
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("caption", clip(caption, 1000));
  if (asUrl) form.append("document", photo);
  else form.append("document", new File([photo], fileName(caption, mime.split("/")[1]), { type: mime }));
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendDocument`, { method: "POST", body: form });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new Error(`sendImage failed: ${data.description || res.status}`);
  return data.result;
}

async function tgJson(env, method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return res.json().catch(() => ({ ok: false, description: `Telegram ${method}: HTTP ${res.status}` }));
}

/* ---------- misc utils ---------- */

const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/* nova-prompt-slug-153012.png — meaningful document names (see send-tg.js). */
function fileName(caption, ext) {
  const slug = String(caption || "")
    .split("\n")[0]
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 44)
    .replace(/-+$/, "");
  const stamp = new Date().toISOString().slice(11, 19).replace(/:/g, "");
  return `nova-${slug || "image"}-${stamp}.${ext}`;
}

/* Decode via the runtime's native data-URL handler: fast and CPU-cheap.
 * The previous charCodeAt loop burned ~300 ms on 2 MB images — over the
 * free-plan CPU limit, silently killing the function after upstream-ok. */
async function base64ToBytes(b64) {
  const res = await fetch(`data:application/octet-stream;base64,${b64}`);
  if (!res.ok) throw new Error("base64 decode failed");
  return new Uint8Array(await res.arrayBuffer());
}

function bytesToBase64(bytes) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}
