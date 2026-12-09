// Inventory tab (yard staff): Pinnacle stock # → confirm the car → upload part photos (+ inventory form photo) → "Done — ready for inventory".
// Photos go to the private bucket "inventory" as <stock>/<yyyymmdd-hhmmss>-<n>.jpg; rows in inventory_photos / inventory_batches.
// The Pinnacle chat reads them through progi-sync (invurls / invbatch / invphoto). No VIN beyond the last 4 is ever shown.
let H; // helpers from app.js: { sb, shell, $, $$, esc, toast }
const S = { stock: "", car: null, lot: "", batch: null, queue: [], running: 0, seq: 0 };
const BUCKET = "inventory";
const MAX_SIDE = 2400;
const STOCK_RE = /^[A-Z]\d{5,7}$/;   // L261218, old ones like A20552
const LOT_RE = /^[A-Z0-9]{2}-?[A-Z0-9]{4,6}$/;

export function renderInventory(helpers) {
  H = helpers;
  H.shell(`<div id="invWrap"></div>`, { title: "Inventory photos" });
  S.stock ? showCar() : askStock();
}
const $w = () => H.$("#invWrap");

function askStock(msg = "") {
  $w().innerHTML = `
    <section class="card stack">
      <h3>Which car?</h3>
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
    try {
      const { data, error } = await H.sb.rpc("inventory_car", { q });
      if (error) throw new Error(error.message);
      S.stock = LOT_RE.test(q) && !STOCK_RE.test(q) ? normLot(q) : q;
      S.car = data?.found ? data : null;
      S.lot = S.car?.progi_lot || (LOT_RE.test(q) && !STOCK_RE.test(q) ? normLot(q) : "");
      S.queue = [];
      await loadBatch();
      showCar();
    } catch (err) { askStock(err.message); }
  };
}
const normLot = (q) => (q.includes("-") ? q : q.slice(0, 2) + "-" + q.slice(2));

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
      ${b ? `<p class="small muted">On the server: <b>${b.photo_count}</b> photo(s) · status <b>${H.esc(b.status)}</b></p>` : ""}
    </section>
    <section class="card stack">
      <div class="row2">
        <label class="btn primary" style="text-align:center">📷 Add photos<input id="invPick" type="file" accept="image/*" multiple hidden></label>
        <label class="btn" style="text-align:center">📝 Form photo<input id="invForm" type="file" accept="image/*" hidden></label>
      </div>
      <p class="small muted" id="invSum"></p>
      <div id="invList" class="stack"></div>
      <button class="btn" id="invRetry" hidden>Retry failed uploads</button>
      <button class="btn primary big" id="invDone">Done — ready for inventory</button>
      <p class="err-text" id="invErr"></p>
    </section>`;
  H.$("#invBack").onclick = () => { if (busy() && !confirm("Uploads are still running. Leave anyway?")) return; S.stock = ""; S.car = null; S.queue = []; askStock(); };
  H.$("#invPick").onchange = (e) => { add([...e.target.files], "part"); e.target.value = ""; };
  H.$("#invForm").onchange = (e) => { add([...e.target.files], "form"); e.target.value = ""; };
  H.$("#invRetry").onclick = () => { S.queue.filter((x) => x.state === "failed").forEach((x) => { x.state = "waiting"; x.tries = 0; }); pump(); draw(); };
  H.$("#invDone").onclick = done;
  draw();
}

const busy = () => S.queue.some((x) => x.state === "waiting" || x.state === "uploading");

function add(files, kind) {
  for (const f of files) {
    if (!/^image\//.test(f.type) && !/\.(jpe?g|png|heic|heif|webp)$/i.test(f.name)) continue;
    S.queue.push({ id: ++S.seq, file: f, kind, note: "", state: "waiting", tries: 0, url: URL.createObjectURL(f), row: null, err: "" });
  }
  draw(); pump();
}

function draw() {
  const list = H.$("#invList"); if (!list) return;
  const n = (s) => S.queue.filter((x) => x.state === s).length;
  H.$("#invSum").textContent = S.queue.length ? `${n("done")} of ${S.queue.length} uploaded${n("failed") ? ` · ${n("failed")} failed` : ""}${busy() ? " · uploading…" : ""}` : "Pick many photos at once from the gallery, or take them with the camera.";
  H.$("#invRetry").hidden = !n("failed");
  H.$("#invDone").disabled = busy() || (!S.queue.some((x) => x.state === "done") && !(S.batch?.photo_count > 0));
  list.innerHTML = S.queue.map((x) => `
    <div style="display:flex;gap:10px;align-items:center" data-q="${x.id}">
      <img src="${x.url}" alt="" style="width:64px;height:64px;object-fit:cover;border-radius:8px;flex:none">
      <div class="stack" style="flex:1;gap:4px;min-width:0">
        <span class="small">${x.kind === "form" ? "📝 Form · " : ""}${x.state === "done" ? "✅ Uploaded" : x.state === "uploading" ? "⏳ Uploading…" : x.state === "failed" ? `❌ ${H.esc(x.err || "Failed")}` : "Waiting…"}</span>
        <input class="invNote" placeholder="Note (optional, e.g. LF door damage)" maxlength="120" value="${H.esc(x.note)}" style="padding:6px 8px;border:1px solid #d5dbe5;border-radius:8px">
      </div></div>`).join("");
  H.$$("#invList [data-q]").forEach((el) => {
    const x = S.queue.find((q) => q.id === +el.dataset.q);
    el.querySelector(".invNote").onchange = async (e) => {
      x.note = e.target.value.trim();
      if (x.row) await H.sb.from("inventory_photos").update({ note: x.note || null }).eq("id", x.row);
    };
  });
}

function pump() {
  while (S.running < 2) {
    const x = S.queue.find((q) => q.state === "waiting");
    if (!x) break;
    S.running++; x.state = "uploading"; draw();
    upload(x).then(() => { x.state = "done"; })
      .catch((e) => { x.tries++; x.err = String(e.message || e).slice(0, 80); x.state = x.tries < 3 ? "waiting" : "failed"; })
      .finally(() => { S.running--; draw(); pump(); });
  }
}

let batchP = null;   // one batch upsert at a time (two uploads run in parallel)
async function ensureBatch() {
  if (S.batch && S.batch.status !== "done" && S.batch.status !== "ready") return;
  if (!batchP) batchP = makeBatch().finally(() => { batchP = null; });
  return batchP;
}
async function makeBatch() {
  const lot = (H.$("#invLot")?.value || S.lot || "").trim().toUpperCase() || null;
  const row = { stock: S.stock, progi_lot: lot, status: "uploading", updated_at: new Date().toISOString() };
  const { data, error } = await H.sb.from("inventory_batches").upsert(row, { onConflict: "stock" }).select().single();
  if (error) throw new Error(error.message);
  S.batch = data;
}

async function upload(x) {
  await ensureBatch();
  const taken = await exifTime(x.file) || new Date(x.file.lastModified || Date.now());
  const blob = await maybeShrink(x.file);
  const ts = stamp(taken);
  const path = `${S.stock}/${ts}-${x.id}${Math.random().toString(36).slice(2, 5)}.jpg`;
  const { error: upErr } = await H.sb.storage.from(BUCKET).upload(path, blob, { contentType: blob.type || "image/jpeg", upsert: false });
  if (upErr) throw new Error(upErr.message);
  const lot = (H.$("#invLot")?.value || S.lot || "").trim().toUpperCase() || null;
  const { data, error } = await H.sb.from("inventory_photos")
    .insert({ stock: S.stock, progi_lot: lot, kind: x.kind, path, note: x.note || null, taken_at: taken.toISOString() }).select("id").single();
  if (error) throw new Error(error.message);
  x.row = data.id;
}

async function done() {
  const btn = H.$("#invDone"); btn.disabled = true;
  try {
    await ensureBatch();
    const now = new Date().toISOString();
    const { data, error } = await H.sb.from("inventory_batches").update({ status: "ready", ready_at: now, updated_at: now }).eq("stock", S.stock).select().single();
    if (error) throw new Error(error.message);
    S.batch = data;
    H.toast(`Ready for inventory ✓ (${data.photo_count} photos)`, "ok");
    S.queue = []; showCar();
  } catch (e) { H.$("#invErr").textContent = e.message; btn.disabled = false; }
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
