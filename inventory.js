// Inventory tab (yard staff): Pinnacle stock # → confirm the car → upload part photos (+ inventory form photo) → "Done — ready for inventory".
// Photos go to the private bucket "inventory" as <stock>/<yyyymmdd-hhmmss>-<n>.jpg; rows in inventory_photos / inventory_batches.
// The Pinnacle chat reads them through progi-sync (invurls / invbatch / invphoto). No VIN beyond the last 4 is ever shown.
// v1.54.0: the upload queue is kept on the phone (IndexedDB) until the server has BOTH the storage object and the
// inventory_photos row, so closing the app mid-upload loses nothing; the "Uploaded photos" grid is read back from the server.
let H; // helpers from app.js: { sb, shell, $, $$, esc, toast }
const S = { stock: "", car: null, lot: "", batch: null, queue: [], running: 0, seq: 0, check: null, server: null, showAll: false, resumed: false };
const BUCKET = "inventory";
const MAX_SIDE = 2400;
const STOCK_RE = /^[A-Z]\d{5,7}$/;   // L261218, old ones like A20552
const LOT_RE = /^[A-Z0-9]{2}-?[A-Z0-9]{4,6}$/;
const GRID_FIRST = 30;               // thumbnails shown before "Show all" (they are full-size photos)

export function renderInventory(helpers) {
  H = helpers;
  H.shell(`<div id="invWrap"></div>`, { title: "Inventory photos" });
  resumeQueue().then(async () => {
    if (!S.stock) {                    // app was closed mid-upload → open that car again
      const p = S.queue.find((x) => x.state !== "done");
      if (p) { await openStock(p.stock).catch(() => {}); return; }
    }
    S.stock ? showCar() : askStock();
  });
}

// Called once when the app starts: picks up photos that were still waiting when the app was closed.
export async function resumeInventory(helpers) {
  H = H || helpers;
  const n = await resumeQueue();
  if (n) H.toast(`${n} photo${n === 1 ? "" : "s"} still waiting to upload — uploading now`, "");
}

const $w = () => H.$("#invWrap");

function askStock(msg = "") {
  const others = pendingOther();
  $w().innerHTML = `
    <section class="card stack">
      <h3>Which car?</h3>
      ${others ? `<div class="note">⏳ ${others} photo(s) still uploading for other cars.</div>` : ""}
      <form id="invFind" class="stack">
        <label class="field"><span>Pinnacle Stock # (e.g. L261218)</span>
          <input name="stock" autocapitalize="characters" autocorrect="off" spellcheck="false" required value="${H.esc(S.stock)}" placeholder="L261218"></label>
        <button class="btn primary" type="submit">Find car</button>
        <p class="err-text">${H.esc(msg)}</p>
      </form>
      <p class="small muted">No Pinnacle stock # yet? Type the Progi lot instead (e.g. MT-A6275).</p>
    </section>`;
  H.$("#invFind").onsubmit = async (e) => {
    e.preventDefault();
    const q = new FormData(e.target).get("stock").toString().trim().toUpperCase().replace(/\s+/g, "");
    if (!STOCK_RE.test(q) && !LOT_RE.test(q)) return askStock("Stock # looks wrong — a letter + 5–7 digits (L261218, A20552), or a Progi lot (MT-A6275).");
    const btn = e.target.querySelector("button"); btn.disabled = true; btn.textContent = "Looking…";
    try { await openStock(q); } catch (err) { askStock(err.message); }
  };
}
const normLot = (q) => (q.includes("-") ? q : q.slice(0, 2) + "-" + q.slice(2));

async function openStock(q) {
  const { data, error } = await H.sb.rpc("inventory_car", { q });
  if (error) throw new Error(error.message);
  S.stock = LOT_RE.test(q) && !STOCK_RE.test(q) ? normLot(q) : q;
  S.car = data?.found ? data : null;
  S.lot = S.car?.progi_lot || (LOT_RE.test(q) && !STOCK_RE.test(q) ? normLot(q) : "");
  S.check = null; S.server = null; S.showAll = false;
  await loadBatch();
  showCar();
}

async function loadBatch() {
  const { data } = await H.sb.from("inventory_batches").select("*").eq("stock", S.stock).maybeSingle();
  S.batch = data || null;
}

function carCard() {
  const c = S.car;
  if (!c) return `<div class="note warnbox">⚠️ Car not linked — <b>${H.esc(S.stock)}</b> is not on the website list. You can still upload; the office will link it.
      <label class="field" style="margin-top:8px"><span>Progi lot (optional, e.g. MT-A6275)</span><input id="invLot" autocapitalize="characters" value="${H.esc(S.lot)}"></label></div>`;
  return `<div style="display:flex;gap:12px;align-items:center">
      ${c.photo ? `<img src="${H.esc(c.photo)}" alt="" style="width:110px;height:82px;object-fit:cover;border-radius:10px;flex:none">` : ""}
      <div class="stack" style="gap:2px"><b>${H.esc([c.year, c.make, c.model, c.trim].filter(Boolean).join(" "))}</b>
        <span class="small muted">${H.esc(c.colour || "")}${c.vin4 ? ` · VIN …${H.esc(c.vin4)}` : ""}</span>
        <span class="small muted">Progi ${H.esc(c.progi_lot || "")}${c.matthews_stock ? ` · Stock ${H.esc(c.matthews_stock)}` : ""}</span></div></div>`;
}

function showCar() {
  const b = S.batch;
  $w().innerHTML = `
    <section class="card stack">
      <button class="linkbtn" id="invBack">‹ Other car</button>
      <h3 style="margin:0">Stock ${H.esc(S.stock)}</h3>
      ${carCard()}
      ${b ? `<p class="small muted">Batch status <b>${H.esc(b.status)}</b></p>` : ""}
    </section>
    <section class="card stack">
      <div class="row2">
        <label class="btn primary" style="text-align:center">📷 Add photos<input id="invPick" type="file" accept="image/*" multiple hidden></label>
        <label class="btn" style="text-align:center">📝 Form photo<input id="invForm" type="file" accept="image/*" multiple hidden></label>
      </div>
      <div id="invProg"></div>
      <div id="invBanner"></div>
      <div id="invList" class="stack"></div>
      <button class="btn primary big" id="invDone">Done — ready for inventory</button>
      <p class="err-text" id="invErr"></p>
    </section>
    <section class="card stack" id="invServer"><div class="muted small">Loading uploaded photos…</div></section>`;
  H.$("#invBack").onclick = () => { S.stock = ""; S.car = null; S.check = null; S.server = null; askStock(); };   // uploads keep running in the background
  H.$("#invPick").onchange = (e) => { add([...e.target.files], "part"); e.target.value = ""; };
  H.$("#invForm").onchange = (e) => { add([...e.target.files], "form"); e.target.value = ""; };
  H.$("#invDone").onclick = done;
  draw();
  loadServer();
}

// ───────────────────────────────────────────── queue (kept in IndexedDB until the server confirmed the photo)
const busy = (stock) => S.queue.some((x) => (!stock || x.stock === stock) && (x.state === "queued" || x.state === "uploading"));
const mine = () => S.queue.filter((x) => x.stock === S.stock);
const pendingOther = () => S.queue.filter((x) => x.stock !== S.stock && x.state !== "done").length;

async function add(files, kind) {
  const lot = curLot();
  for (const f of files) {
    if (!/^image\//.test(f.type) && !/\.(jpe?g|png|heic|heif|webp)$/i.test(f.name)) continue;
    const x = { key: `${Date.now()}-${++S.seq}-${Math.random().toString(36).slice(2, 6)}`, n: S.seq, stock: S.stock, lot, kind, note: "",
      blob: f, path: "", taken: "", state: "queued", tries: 0, url: URL.createObjectURL(f), row: null, err: "" };
    S.queue.push(x);
    await idbPut(x);
  }
  S.check = null;
  draw(); pump();
}

async function resumeQueue() {
  if (S.resumed) return S.queue.filter((x) => x.state !== "done").length;
  S.resumed = true;
  const saved = await idbAll();
  for (const r of saved) {
    if (S.queue.some((x) => x.key === r.key)) continue;
    S.queue.push({ ...r, state: "queued", tries: 0, url: r.blob ? URL.createObjectURL(r.blob) : "", row: null, err: "" });
  }
  if (saved.length) pump();
  return saved.length;
}

function pump() {
  while (S.running < 2) {
    const x = S.queue.find((q) => q.state === "queued");
    if (!x) break;
    S.running++; x.state = "uploading"; draw();
    upload(x).then(() => { x.state = "done"; x.err = ""; return idbDel(x.key); })
      .catch((e) => { x.tries++; x.err = String(e?.message || e).slice(0, 90); x.state = x.tries < 3 ? "queued" : "failed"; })
      .finally(() => {
        S.running--; draw(); pump();
        if (S.stock && !busy(S.stock) && mine().length) verifyAll();
      });
  }
}

function retry(list) {
  list.forEach((x) => { x.state = "queued"; x.tries = 0; x.err = ""; });
  S.check = null; draw(); pump();
}

// ───────────────────────────────────────────── drawing
function draw() {
  const list = H?.$("#invList"); if (!list) return;
  const q = mine();
  const cnt = (k, st) => q.filter((x) => (!k || x.kind === k) && (!st || x.state === st)).length;
  const tot = q.length, ok = cnt(null, "done"), bad = cnt(null, "failed");
  const others = pendingOther();
  // 1) progress bar while anything is uploading
  H.$("#invProg").innerHTML = busy(S.stock) ? `
    <div class="stack" style="gap:4px">
      <b>Uploading ${ok} / ${tot}</b>
      <div style="height:10px;background:#e6eaf0;border-radius:6px;overflow:hidden"><div style="height:100%;width:${tot ? Math.round(ok / tot * 100) : 0}%;background:var(--green)"></div></div>
      <span class="small muted">Part ${cnt("part", "done")} / ${cnt("part")} · Form ${cnt("form", "done")} / ${cnt("form")}${bad ? ` · <b style="color:var(--red)">${bad} failed</b>` : ""}</span>
    </div>` : (tot ? "" : `<p class="small muted">Pick many photos at once from the gallery, or take them with the camera.</p>`)
    + (others ? `<p class="small muted">⏳ ${others} photo(s) for other cars still uploading.</p>` : "");
  // 2) result banner — green only after the server confirmed every file
  const bn = H.$("#invBanner");
  if (!tot || busy(S.stock)) bn.innerHTML = "";
  else if (S.check === "checking") bn.innerHTML = `<div class="note">🔎 Checking the server…</div>`;
  else if (!bad && S.check === "ok") bn.innerHTML = `<div class="note" style="background:var(--green-soft);color:var(--green);border-left:4px solid var(--green);font-weight:700">${ok} of ${tot} uploaded ✓ (${cnt("part")} part, ${cnt("form")} form)</div>`;
  else if (bad) bn.innerHTML = `<button class="note warnbox" id="invRetryAll" style="width:100%;text-align:left;font-weight:700">${ok} of ${tot} — ${bad} failed, tap to retry</button>`;
  else bn.innerHTML = "";
  H.$("#invRetryAll") && (H.$("#invRetryAll").onclick = () => retry(q.filter((x) => x.state === "failed")));
  H.$("#invDone").disabled = busy(S.stock) || cnt(null, "failed") > 0 || (!ok && !(S.server?.length || S.batch?.photo_count > 0));
  // per-photo state
  const label = (x) => x.state === "done" ? "✅ Done" : x.state === "uploading" ? "⏳ Uploading…" : x.state === "failed" ? `❌ Failed — ${H.esc(x.err || "error")}` : "🕓 Queued";
  list.innerHTML = q.map((x) => `
    <div style="display:flex;gap:10px;align-items:center" data-q="${H.esc(x.key)}">
      ${x.url ? `<img src="${x.url}" alt="" style="width:64px;height:64px;object-fit:cover;border-radius:8px;flex:none">` : ""}
      <div class="stack" style="flex:1;gap:4px;min-width:0">
        <span class="small">${x.kind === "form" ? "📝 Form · " : ""}${label(x)}${x.state === "queued" && x.tries ? ` (try ${x.tries + 1})` : ""}</span>
        <input class="invNote" placeholder="Note (optional, e.g. LF door damage)" maxlength="120" value="${H.esc(x.note)}" style="padding:6px 8px;border:1px solid #d5dbe5;border-radius:8px">
      </div>
      ${x.state === "failed" ? `<button class="btn sm" data-retry="${H.esc(x.key)}">Retry</button>` : ""}
    </div>`).join("");
  H.$$("#invList [data-q]").forEach((el) => {
    const x = S.queue.find((q) => q.key === el.dataset.q);
    el.querySelector(".invNote").onchange = async (e) => {
      x.note = e.target.value.trim();
      if (x.row) await H.sb.from("inventory_photos").update({ note: x.note || null }).eq("id", x.row);
      else idbPut(x);
    };
    const rb = el.querySelector("[data-retry]"); if (rb) rb.onclick = () => retry([x]);
  });
}

// ───────────────────────────────────────────── upload (idempotent: safe to repeat after a crash or retry)
const batches = {};
async function ensureBatch(stock, lot) {
  const b = stock === S.stock ? S.batch : batches[stock];
  if (b && b.status !== "done" && b.status !== "ready") return;
  if (!batches["p:" + stock]) batches["p:" + stock] = (async () => {
    const row = { stock, progi_lot: lot || null, status: "uploading", updated_at: new Date().toISOString() };
    const { data, error } = await H.sb.from("inventory_batches").upsert(row, { onConflict: "stock" }).select().single();
    if (error) throw new Error(error.message);
    batches[stock] = data; if (stock === S.stock) S.batch = data;
  })().finally(() => { delete batches["p:" + stock]; });
  return batches["p:" + stock];
}

const curLot = () => (H.$("#invLot")?.value || S.lot || "").trim().toUpperCase() || null;
const fileName = (p) => p.slice(p.lastIndexOf("/") + 1);
async function objectExists(path) {
  const dir = path.slice(0, path.lastIndexOf("/")), name = fileName(path);
  const { data, error } = await H.sb.storage.from(BUCKET).list(dir, { search: name, limit: 10 });
  if (error) throw new Error(error.message);
  return (data || []).some((o) => o.name === name);
}

async function upload(x) {
  await ensureBatch(x.stock, x.lot);
  if (!x.path) {                                              // fix the path once, before the first try, so a retry never makes a second copy
    const taken = await exifTime(x.blob) || new Date(x.blob.lastModified || Date.now());
    x.taken = taken.toISOString();
    x.path = `${x.stock}/${stamp(taken)}-${x.n}${Math.random().toString(36).slice(2, 5)}.jpg`;
    await idbPut(x);
  }
  // already finished on an earlier try?
  const { data: have, error: e1 } = await H.sb.from("inventory_photos").select("id").eq("path", x.path).maybeSingle();
  if (e1) throw new Error(e1.message);
  if (!(await objectExists(x.path))) {
    const blob = await maybeShrink(x.blob);
    const { error: upErr } = await H.sb.storage.from(BUCKET).upload(x.path, blob, { contentType: blob.type || "image/jpeg", upsert: false });
    if (upErr && !/exists|duplicate/i.test(upErr.message)) throw new Error(upErr.message);
  }
  if (have) x.row = have.id;
  else {
    const { data, error } = await H.sb.from("inventory_photos")
      .insert({ stock: x.stock, progi_lot: x.lot, kind: x.kind, path: x.path, note: x.note || null, taken_at: x.taken }).select("id").single();
    if (error) throw new Error(error.message);
    x.row = data.id;
  }
  if (!(await objectExists(x.path))) throw new Error("Not on the server yet");   // confirm before calling it done
}

// Final check for this car: every finished photo must have its row AND its storage object.
async function verifyAll() {
  const q = mine().filter((x) => x.state === "done");
  if (!q.length) return;
  S.check = "checking"; draw();
  try {
    const { data: rows, error } = await H.sb.from("inventory_photos").select("path").eq("stock", S.stock).limit(5000);
    if (error) throw new Error(error.message);
    const rowSet = new Set((rows || []).map((r) => r.path));
    const objSet = new Set();
    for (let off = 0; ; off += 1000) {
      const { data, error: le } = await H.sb.storage.from(BUCKET).list(S.stock, { limit: 1000, offset: off });
      if (le) throw new Error(le.message);
      (data || []).forEach((o) => objSet.add(`${S.stock}/${o.name}`));
      if (!data || data.length < 1000) break;
    }
    let miss = 0;
    for (const x of q) {
      if (rowSet.has(x.path) && objSet.has(x.path)) continue;
      miss++; x.state = "failed"; x.tries = 3; x.err = !rowSet.has(x.path) ? "No record on the server" : "File missing on the server";
      await idbPut(x);
    }
    S.check = miss ? "bad" : "ok";
  } catch (e) { S.check = null; H.$("#invErr") && (H.$("#invErr").textContent = "Couldn't check the server: " + e.message); }
  draw(); loadServer();
}

// ───────────────────────────────────────────── "Uploaded photos" — read back from the server, not the phone
async function loadServer() {
  const box = H.$("#invServer"); if (!box) return;
  const stock = S.stock;
  const { data, error } = await H.sb.from("inventory_photos").select("id, kind, path, note, taken_at, uploaded_at, status, pinnacle_part")
    .eq("stock", stock).order("uploaded_at", { ascending: false }).limit(2000);
  if (stock !== S.stock || !H.$("#invServer")) return;
  if (error) { box.innerHTML = `<div class="err-text">Couldn't load uploaded photos: ${H.esc(error.message)}</div>`; return; }
  S.server = data || [];
  draw();
  if (!S.server.length) { box.innerHTML = `<h3 style="margin:0">Uploaded photos (0)</h3><p class="small muted">Nothing on the server yet for ${H.esc(stock)}.</p>`; return; }
  const shown = S.showAll ? S.server : S.server.slice(0, GRID_FIRST);
  const { data: urls } = await H.sb.storage.from(BUCKET).createSignedUrls(shown.map((r) => r.path), 3600);
  if (stock !== S.stock || !H.$("#invServer")) return;
  const urlBy = Object.fromEntries((urls || []).map((u) => [u.path, u.signedUrl]));
  const nPart = S.server.filter((r) => r.kind === "part").length, nForm = S.server.length - nPart;
  const t = (d) => d ? new Date(d).toLocaleString("en-CA", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "";
  box.innerHTML = `
    <h3 style="margin:0">Uploaded photos (${S.server.length})</h3>
    <p class="small muted">${nPart} part · ${nForm} form · last upload ${H.esc(t(S.server[0].uploaded_at))}</p>
    <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(96px,1fr));gap:8px">
      ${shown.map((r) => `
        <a href="${H.esc(urlBy[r.path] || "#")}" target="_blank" rel="noopener" style="text-decoration:none;color:inherit">
          <div style="position:relative">
            ${urlBy[r.path] ? `<img src="${H.esc(urlBy[r.path])}" loading="lazy" alt="" style="width:100%;aspect-ratio:1;object-fit:cover;border-radius:8px;background:#e6eaf0">` : `<div style="aspect-ratio:1;border-radius:8px;background:#fde8e8"></div>`}
            ${r.kind === "form" ? `<span style="position:absolute;top:4px;left:4px;background:#fff;border-radius:6px;padding:0 4px;font-size:.75rem">📝</span>` : ""}
          </div>
          <div class="small" style="line-height:1.25;margin-top:2px">
            <span class="${r.status === "used" ? "okc" : "muted"}">${H.esc(r.status || "new")}</span> · <span class="muted">${H.esc(t(r.uploaded_at))}</span>
            ${r.pinnacle_part ? `<br><b>${H.esc(r.pinnacle_part)}</b>` : ""}${r.note ? `<br><span class="muted">${H.esc(r.note)}</span>` : ""}
          </div>
        </a>`).join("")}
    </div>
    ${S.server.length > shown.length ? `<button class="btn" id="invAll">Show all ${S.server.length}</button>` : ""}`;
  H.$("#invAll") && (H.$("#invAll").onclick = () => { S.showAll = true; loadServer(); });
}

async function done() {
  const btn = H.$("#invDone"); btn.disabled = true;
  try {
    await ensureBatch(S.stock, curLot());
    const now = new Date().toISOString();
    const { data, error } = await H.sb.from("inventory_batches").update({ status: "ready", ready_at: now, updated_at: now }).eq("stock", S.stock).select().single();
    if (error) throw new Error(error.message);
    S.batch = data;
    H.toast(`Ready for inventory ✓ (${data.photo_count} photos)`, "ok");
    S.queue = S.queue.filter((x) => x.stock !== S.stock || x.state !== "done");
    S.check = null; showCar();
  } catch (e) { H.$("#invErr").textContent = e.message; btn.disabled = false; }
}

// ───────────────────────────────────────────── IndexedDB (best effort — if it is blocked, uploads still work, just not across app restarts)
let dbP = null;
function idb() {
  if (!dbP) dbP = new Promise((res) => {
    try {
      const r = indexedDB.open("mp-inventory", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("q", { keyPath: "key" });
      r.onsuccess = () => res(r.result);
      r.onerror = () => res(null);
    } catch { res(null); }
  });
  return dbP;
}
const rec = (x) => ({ key: x.key, n: x.n, stock: x.stock, lot: x.lot, kind: x.kind, note: x.note, blob: x.blob, path: x.path, taken: x.taken });
async function idbPut(x) {
  const d = await idb(); if (!d) return;
  try { d.transaction("q", "readwrite").objectStore("q").put(rec(x)); } catch { /* full or blocked */ }
}
async function idbDel(key) {
  const d = await idb(); if (!d) return;
  try { d.transaction("q", "readwrite").objectStore("q").delete(key); } catch { /* ignore */ }
}
async function idbAll() {
  const d = await idb(); if (!d) return [];
  return new Promise((res) => {
    try { const r = d.transaction("q").objectStore("q").getAll(); r.onsuccess = () => res(r.result || []); r.onerror = () => res([]); }
    catch { res([]); }
  });
}

// Toronto-style local stamp yyyymmdd-hhmmss (phone's local time)
function stamp(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// Keep the original unless the long side is over 2400 px (then JPEG q 0.9).
async function maybeShrink(file) {
  try {
    const bmp = await createImageBitmap(file);
    const long = Math.max(bmp.width, bmp.height);
    if (long <= MAX_SIDE && /jpe?g/i.test(file.type)) { bmp.close?.(); return file; }
    const k = Math.min(1, MAX_SIDE / long);
    const c = document.createElement("canvas"); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height); bmp.close?.();
    return await new Promise((res) => c.toBlob((b) => res(b || file), "image/jpeg", 0.9));
  } catch { return file; }
}

// EXIF DateTimeOriginal (JPEG only); null when missing.
async function exifTime(file) {
  try {
    const v = new DataView(await file.slice(0, 256 * 1024).arrayBuffer());
    if (v.getUint16(0) !== 0xffd8) return null;
    let o = 2;
    while (o < v.byteLength - 4) {
      const mk = v.getUint16(o), len = v.getUint16(o + 2);
      if (mk === 0xffe1 && v.getUint32(o + 4) === 0x45786966) {
        const t = o + 10, le = v.getUint16(t) === 0x4949;
        const u16 = (p) => v.getUint16(t + p, le), u32 = (p) => v.getUint32(t + p, le);
        const find = (ifd, tag) => { const n = u16(ifd); for (let i = 0; i < n; i++) { const e = ifd + 2 + i * 12; if (u16(e) === tag) return e; } return 0; };
        const ifd0 = u32(4);
        const exifPtr = find(ifd0, 0x8769);
        const dtE = exifPtr ? find(u32(exifPtr + 8), 0x9003) : 0;
        const e = dtE || find(ifd0, 0x0132);
        if (!e) return null;
        const off = u32(e + 8); let s = "";
        for (let i = 0; i < 19; i++) s += String.fromCharCode(v.getUint8(t + off + i));
        const m = s.match(/^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/);
        return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null;
      }
      if ((mk & 0xff00) !== 0xff00) break;
      o += 2 + len;
    }
  } catch { /* no EXIF */ }
  return null;
}
