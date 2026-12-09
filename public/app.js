/* Nova Studio — frontend. Talks only to same-origin routes:
 *   POST /login  POST /logout  GET /me  GET /api/models  POST /api/generate
 *   GET /api/proxy-image
 *
 * The model catalog is loaded at runtime from /api/models, so adding or
 * removing a model is a config edit (KV key "models.json") — not a code edit.
 */

let CATALOG = null;

const models = () => CATALOG?.models || {};

function modelInfo(id) {
  const hit = models()[id];
  if (hit) return hit;
  return {
    name: String(id || "unknown"),
    short: String(id || "model").replace(/^sensenova-/, ""),
    desc: "",
    note: "",
    edit: false,
    sizes: ["auto"],
  };
}

const $ = (id) => document.getElementById(id);
const el = {
  modelList: $("modelList"), sizeChips: $("sizeChips"), format: $("format"),
  prompt: $("prompt"), promptExtend: $("promptExtend"), watermark: $("watermark"), autoTg: $("autoTg"),
  go: $("go"), goLabel: $("goLabel"), status: $("status"),
  gallery: $("gallery"), empty: $("empty"), count: $("count"), clearAll: $("clearAll"),
  tabGenerate: $("tabGenerate"), tabEdit: $("tabEdit"), editBlock: $("editBlock"),
  dropzone: $("dropzone"), file: $("file"), thumbs: $("thumbs"),
  login: $("login"), loginCard: $("loginCard"), loginForm: $("loginForm"),
  loginLoading: $("loginLoading"), loginBtnLabel: $("loginBtnLabel"),
  password: $("password"), loginBtn: $("loginBtn"), loginErr: $("loginErr"),
  signOut: $("signOut"), quota: $("quota"), lightbox: $("lightbox"), lightboxImg: $("lightboxImg"),
  toasts: $("toasts"),
};

let mode = "generate";
let model = "";
let size = "auto";
let sources = []; // { name, dataUrl }
let imgCount = 0;
let busy = false;

/* ---------- toasts ---------- */

function toast(msg, kind = "", ms = 4200) {
  const t = document.createElement("div");
  t.className = "toast" + (kind ? " " + kind : "");
  t.textContent = msg;
  el.toasts.appendChild(t);
  setTimeout(() => t.remove(), ms);
}

function setHint(text, kind = "") {
  el.status.className = "hint" + (kind ? " " + kind : "");
  el.status.textContent = text;
}

/* ---------- auth ---------- */

async function api(path, opts = {}) {
  const res = await fetch(path, { credentials: "same-origin", ...opts });
  if (res.status === 401 && path !== "/login") {
    showLogin();
    throw new Error("Session expired — sign in again.");
  }
  return res;
}

function showLogin() {
  el.login.classList.remove("hidden");
  el.signOut.hidden = true;
  revealForm();
}

function revealForm() {
  el.loginLoading.hidden = true;
  el.loginForm.hidden = false;
  setTimeout(() => el.password.focus(), 50);
}

async function enterStudio() {
  el.login.classList.add("hidden");
  el.signOut.hidden = false;
  el.loginErr.textContent = "";
  el.password.value = "";
  el.loginForm.hidden = true;
  el.loginLoading.hidden = false; // ready state for a future session check
  await loadCatalog();
  refreshQuota();
}

/* Runtime model catalog (KV-backed). A new model appears everywhere after
 * the "models.json" value is updated — no redeploy of this file. */
async function loadCatalog() {
  el.modelList.textContent = "Loading models…";
  el.sizeChips.innerHTML = "";
  el.go.disabled = true;
  try {
    const res = await api("/api/models");
    const data = await res.json().catch(() => ({}));
    const ids = Object.keys(data?.models || {});
    if (!res.ok || !ids.length) {
      throw new Error(data?.error?.message || "Could not load the model catalog.");
    }
    CATALOG = data;
    model = models()[data.default] ? data.default : ids[0];
    size = modelInfo(model).sizes[0] || "auto";
    el.tabEdit.disabled = !modelInfo(model).edit;
    renderModels();
    renderSizes();
    el.go.disabled = false;
    suggestNewModels(data.suggestions);
  } catch (err) {
    el.modelList.innerHTML = "";
    setHint(err.message, "err");
    toast(err.message, "err");
  }
}

/* SenseNova's /v1/models list, surfaced once per set of unknown ids. */
function suggestNewModels(list) {
  if (!Array.isArray(list) || !list.length) return;
  const key = list.join(",");
  try {
    if (localStorage.getItem("nova.suggested") === key) return;
    localStorage.setItem("nova.suggested", key);
  } catch { /* private mode: still show it */ }
  toast(
    `SenseNova lists ${list.length} model${list.length > 1 ? "s" : ""} not in your catalog: ${list.join(", ")}. Add them to the models.json KV value.`,
    "",
    9000,
  );
}

/* Live budget pill: usage across site + bot in the rolling 5 h window. */
async function refreshQuota() {
  try {
    const res = await fetch("/api/quota", { credentials: "same-origin" });
    if (!res.ok) return;
    const d = await res.json();
    el.quota.textContent = d.role === "demo"
      ? `DEMO ${d.demo.used}/${d.demo.cap} · ${d.windowHours} H`
      : `${d.used}/${d.cap} USED · ${d.windowHours} H`;
  } catch { /* keep whatever was shown */ }
}

el.loginForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (busy) return;
  busy = true;
  el.loginBtn.disabled = true;
  el.loginBtnLabel.textContent = "Checking…";
  el.loginErr.textContent = "";
  try {
    const res = await fetch("/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: el.password.value }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      el.loginErr.textContent = data?.error?.message || "Sign-in failed.";
      el.loginCard.classList.remove("shake");
      void el.loginCard.offsetWidth; // restart animation
      el.loginCard.classList.add("shake");
      return;
    }
    await enterStudio();
  } catch (err) {
    el.loginErr.textContent = String(err.message || err);
  } finally {
    el.loginBtn.disabled = false;
    el.loginBtnLabel.textContent = "Enter studio";
    busy = false;
  }
});

el.signOut.addEventListener("click", async () => {
  await fetch("/logout", { method: "POST", credentials: "same-origin" }).catch(() => {});
  showLogin();
});

/* ---------- composer controls ---------- */

function renderModels() {
  el.modelList.innerHTML = "";
  for (const [id, m] of Object.entries(models())) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "model-row" + (id === model ? " sel" : "");
    const name = document.createElement("b");
    name.textContent = m.name;
    const desc = document.createElement("span");
    desc.textContent = m.desc || m.note || "";
    b.append(name, desc);
    b.addEventListener("click", () => {
      model = id;
      size = modelInfo(id).sizes[0] || "auto";
      if (!m.edit && mode === "edit") setMode("generate");
      renderModels();
      renderSizes();
      el.tabEdit.disabled = !m.edit;
    });
    el.modelList.appendChild(b);
  }
}

function renderSizes() {
  el.sizeChips.innerHTML = "";
  for (const s of modelInfo(model).sizes) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chip" + (s === size ? " on" : "");
    b.textContent = s === "auto" ? "Auto" : s.replace("x", " × ");
    b.addEventListener("click", () => { size = s; renderSizes(); });
    el.sizeChips.appendChild(b);
  }
}

function setMode(m) {
  mode = m;
  el.tabGenerate.classList.toggle("on", m === "generate");
  el.tabEdit.classList.toggle("on", m === "edit");
  el.editBlock.hidden = m !== "edit";
  el.goLabel.textContent = m === "edit" ? "Apply edit" : "Generate image";
  renumberSteps();
  el.prompt.placeholder = m === "edit"
    ? "Instruction for the source image(s), e.g. “remove the background”, “make it snow”…"
    : "e.g. A serene Japanese garden at dusk, stone lanterns glowing, koi pond reflections, cinematic lighting";
}

/* 01, 02, 03… only visible composer sections are numbered. */
function renumberSteps() {
  const labels = document.querySelectorAll(".composer .lab b");
  let n = 0;
  for (const b of labels) {
    if (b.closest(".blk")?.hidden) continue;
    n += 1;
    b.textContent = String(n).padStart(2, "0");
  }
}

el.tabGenerate.addEventListener("click", () => setMode("generate"));
el.tabEdit.addEventListener("click", () => { if (!el.tabEdit.disabled) setMode("edit"); });

/* ---------- source images (edit mode) ---------- */

function addFiles(list) {
  for (const f of list) {
    if (!f.type.startsWith("image/")) continue;
    const r = new FileReader();
    r.onload = () => { sources.push({ name: f.name, dataUrl: r.result }); renderThumbs(); };
    r.readAsDataURL(f);
  }
}

function renderThumbs() {
  el.thumbs.innerHTML = "";
  sources.forEach((s, i) => {
    const wrap = document.createElement("span");
    wrap.className = "thumb";
    const img = document.createElement("img");
    img.src = s.dataUrl;
    img.title = s.name;
    const x = document.createElement("button");
    x.type = "button";
    x.textContent = "×";
    x.addEventListener("click", () => { sources.splice(i, 1); renderThumbs(); });
    wrap.append(img, x);
    el.thumbs.appendChild(wrap);
  });
}

el.dropzone.addEventListener("click", () => el.file.click());
el.file.addEventListener("change", () => addFiles(el.file.files));
el.dropzone.addEventListener("dragover", (e) => { e.preventDefault(); el.dropzone.classList.add("over"); });
el.dropzone.addEventListener("dragleave", () => el.dropzone.classList.remove("over"));
el.dropzone.addEventListener("drop", (e) => {
  e.preventDefault();
  el.dropzone.classList.remove("over");
  addFiles(e.dataTransfer.files);
});

/* ---------- generation ---------- */

async function run() {
  if (busy) return;
  if (!CATALOG) { setHint("Models are still loading — try again in a moment.", "err"); return; }
  if (mode === "edit" && !modelInfo(model).edit) { setHint("This model does not support editing.", "err"); return; }
  const prompt = el.prompt.value.trim();
  if (!prompt) { setHint("Enter a prompt first.", "err"); return; }
  if (mode === "edit" && !sources.length) { setHint("Add at least one source image.", "err"); return; }

  busy = true;
  el.go.disabled = true;
  el.go.insertAdjacentHTML("afterbegin", '<span class="spin"></span>');
  setHint("Rendering…");
  const slot = addSkeleton();
  const t0 = Date.now();
  const tick = setInterval(() => {
    slot.textContent = `Rendering… ${Math.round((Date.now() - t0) / 1000)}s`;
  }, 1000);
  slot.textContent = "Rendering… 0s";

  const req = {
    mode,
    model,
    prompt,
    size,
    n: 1,
    output_format: el.format.value,
    response_format: "b64_json",
    watermark: el.watermark.checked,
    prompt_extend: el.promptExtend.checked,
  };
  if (mode === "edit") req.images = sources.map((s) => ({ image_url: s.dataUrl }));

  try {
    const res = await api("/api/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
    /* Long jobs are streamed as a 200 with heartbeats, so the real error can
     * arrive inside an otherwise successful response. */
    if (data?.error?.message) throw new Error(data.error.message);

    slot.remove();
    const items = data?.data || [];
    if (!items.length) throw new Error("The API returned no images.");
    for (const item of items) {
      const src = item.b64_json
        ? `data:image/${req.output_format === "jpeg" ? "jpeg" : req.output_format};base64,${item.b64_json}`
        : item.url; // legacy path; proxy-image will cover downloads
      addTile(src, req);
    }
    setHint(`Done — ${items.length} image${items.length > 1 ? "s" : ""} added.`, "ok");
    refreshQuota();
  } catch (err) {
    slot.remove();
    const msg = String(err.message || err);
    setHint(msg, "err");
    toast(msg, "err");
  } finally {
    clearInterval(tick);
    busy = false;
    el.go.disabled = false;
    el.go.querySelector(".spin")?.remove();
  }
}

el.go.addEventListener("click", run);
el.prompt.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") run();
});

/* ---------- gallery ---------- */

function refreshCount() {
  imgCount = el.gallery.querySelectorAll(".tile").length;
  el.count.textContent = imgCount ? `${imgCount} image${imgCount > 1 ? "s" : ""}` : "";
  el.clearAll.hidden = !imgCount;
}

function addSkeleton() {
  el.empty?.remove();
  const d = document.createElement("div");
  d.className = "skeleton";
  el.gallery.prepend(d);
  return d;
}

function addTile(src, req) {
  el.empty?.remove();
  const fig = document.createElement("figure");
  fig.className = "tile";

  const holder = document.createElement("div");
  holder.className = "tile-img";
  const img = document.createElement("img");
  img.src = src;
  img.loading = "lazy";
  img.addEventListener("click", () => openLightbox(src));
  holder.appendChild(img);

  const actions = document.createElement("div");
  actions.className = "tile-actions";

  const tgBtn = mkBtn("telegram");
  tgBtn.addEventListener("click", () => sendToTg(tgBtn, src, req));
  const dl = mkBtn("download");
  dl.addEventListener("click", () => download(src, req));
  const reuse = mkBtn("reuse prompt");
  reuse.addEventListener("click", () => { el.prompt.value = req.prompt; el.prompt.focus(); });

  actions.append(dl, tgBtn, reuse);
  if (modelInfo(req.model).edit) {
    const use = mkBtn("use as source");
    use.addEventListener("click", async () => {
      sources.push({ name: "gallery image", dataUrl: await toDataUrl(src) });
      renderThumbs();
      setMode("edit");
      toast("Added to Edit sources.");
    });
    actions.appendChild(use); // complete 2×2
  } else {
    const zoom = mkBtn("zoom");
    zoom.addEventListener("click", () => openLightbox(src));
    actions.appendChild(zoom); // fill fourth cell
  }

  const foot = document.createElement("figcaption");
  foot.className = "tile-foot";
  const p = document.createElement("p");
  p.textContent = req.prompt;
  p.title = req.prompt;
  const meta = document.createElement("div");
  meta.className = "tile-meta";
  const metaModel = document.createElement("span");
  metaModel.className = "m";
  metaModel.textContent = modelInfo(req.model).name;
  const metaSize = document.createElement("span");
  metaSize.className = "m";
  metaSize.textContent = req.size;
  const metaTime = document.createElement("time");
  metaTime.textContent = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  meta.append(metaModel, metaSize);
  if (req.mode === "edit") {
    const metaEdit = document.createElement("span");
    metaEdit.className = "m";
    metaEdit.textContent = "edit";
    meta.append(metaEdit);
  }
  meta.append(metaTime);
  foot.append(p, meta);

  if (el.autoTg.checked) scheduleAutoSend(tgBtn, src, req);
  fig.append(holder, foot, actions);
  el.gallery.prepend(fig);
  refreshCount();
}

function mkBtn(text) {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = text;
  return b;
}

async function toDataUrl(src) {
  if (src.startsWith("data:")) return src;
  const blob = await (await api("/api/proxy-image?url=" + encodeURIComponent(src))).blob();
  return new Promise((res) => {
    const r = new FileReader();
    r.onload = () => res(r.result);
    r.readAsDataURL(blob);
  });
}

/* ---------- send to telegram ---------- */

function tgCaption(req) {
  const tags = [
    `[${modelInfo(req.model).short}]`,
    `[${req.size}]`,
    `[${req.output_format}]`,
    req.watermark ? "[watermark]" : "",
    req.prompt_extend ? "" : "[noextend]",
    req.mode === "edit" ? "[edit]" : "",
  ].join("");
  return `${req.prompt}\n${tags} ${req.model.replace(/^sensenova-/, "")}`;
}

async function sendToTg(btn, src, req) {
  if (btn.disabled || btn.dataset.sending === "1") return;
  if (btn.dataset.sent === "1") return; // auto-send already delivered it
  btn.dataset.sending = "1";
  btn.disabled = true;
  btn.textContent = "Sending…";
  try {
    const dataUrl = await toDataUrl(src);
    const res = await api("/api/send-tg", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dataUrl, caption: tgCaption(req) }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
    toast(`Sent to Telegram (${data.via}${data.kb ? ` · ${data.kb} KB` : ""}).`);
    btn.dataset.sent = "1";
    btn.textContent = "sent ✓";
    btn.classList.add("ok");
    setTimeout(() => { btn.textContent = "telegram"; btn.classList.remove("ok"); }, 3000);
  } catch (err) {
    toast(err.message, "err");
    btn.textContent = "telegram";
  } finally {
    btn.disabled = false;
    btn.dataset.sending = "";
  }
}

/* 10 s countdown on the tile's telegram button before auto-sending.
 * Cancelled silently if the send already happened or is in flight. */
function scheduleAutoSend(btn, src, req) {
  let n = 10;
  const iv = setInterval(() => {
    n -= 1;
    if (n <= 0) {
      clearInterval(iv);
      if (btn.dataset.sent !== "1") sendToTg(btn, src, req);
      return;
    }
    if (btn.dataset.sent !== "1" && !btn.disabled) btn.textContent = `auto-send in ${n}s`;
  }, 1000);
}

async function download(src, req) {
  try {
    const blob = src.startsWith("data:")
      ? await (await fetch(src)).blob()
      : await (await api("/api/proxy-image?url=" + encodeURIComponent(src))).blob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `nova-${Date.now()}.${req.output_format}`;
    a.click();
    URL.revokeObjectURL(a.href);
  } catch (err) {
    toast(err.message, "err");
  }
}

el.clearAll.addEventListener("click", () => {
  el.gallery.querySelectorAll(".tile").forEach((t) => t.remove());
  if (!el.gallery.children.length) location.reload();
  refreshCount();
});

/* ---------- lightbox ---------- */

function openLightbox(src) {
  el.lightboxImg.src = src;
  el.lightbox.classList.add("open");
}
el.lightbox.addEventListener("click", () => el.lightbox.classList.remove("open"));
addEventListener("keydown", (e) => { if (e.key === "Escape") el.lightbox.classList.remove("open"); });

/* ---------- init ---------- */

(async function init() {
  setMode("generate");
  try {
    el.autoTg.checked = localStorage.getItem("nova.autoTg") === "1";
    el.autoTg.addEventListener("change", () => {
      try { localStorage.setItem("nova.autoTg", el.autoTg.checked ? "1" : "0"); } catch {}
      toast(el.autoTg.checked ? "Auto-send ON — new images go to Telegram 10 s after they appear." : "Auto-send OFF.");
    });
  } catch {}
  try {
    const res = await fetch("/me", { credentials: "same-origin" });
    const data = await res.json().catch(() => ({}));
    if (data?.signedIn) await enterStudio();
    else showLogin();
  } catch {
    showLogin(); // can't reach the server; make them sign in anyway
  }
})();
