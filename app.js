import { SUPABASE_URL, SUPABASE_ANON_KEY, LOGIN_DOMAIN } from "./config.js";
import { outbox } from "./queue.js";
import { renderEbay } from "./ebay.js";
import { renderInventory } from "./inventory.js";
import { compressPhoto, scanInvoice, rotateCanvas, buildPdf, thumb, preloadPdf, loadImage, plainCanvas } from "./scan.js";

// ─────────────────────────────────────────────────────────────── constants
const VERSION = "1.52.1";
const TZ = "America/Toronto";
const BUCKET = "pickups";
const VEHICLE_TYPES = ["Car", "SUV", "Pickup", "Van", "Truck", "Motorcycle", "Other"];
const PAY_TYPES = [
  ["cash", "Cash"], ["etransfer", "E-Transfer"], ["cheque", "Cheque"], ["credit_card", "Credit Card"],
];
const PAY_LABEL = Object.fromEntries(PAY_TYPES);
const EXTRAS = [["D", "Dry run"], ["HT", "Heavy tow"], ["L", "Labor"], ["T", "Retow"], ["O", "Other fee"]];
const DRIVES = ["FWD", "RWD", "AWD", "4WD"];
// most common car colours first; swatch shown on each button
const COLORS = [["White", "#ffffff"], ["Black", "#111111"], ["Grey", "#7b8189"], ["Silver", "#c9ced6"], ["Blue", "#2f6fd6"],
  ["Dark Blue", "#1d2f5e"], ["Red", "#d32f2f"], ["Burgundy", "#7a1f2b"], ["Green", "#2e7d32"], ["Brown", "#6d4c33"],
  ["Beige", "#d8c7a3"], ["Gold", "#c9a227"], ["Yellow", "#f2d230"], ["Orange", "#ef7d1a"], ["Purple", "#6a3d9a"], ["Other", ""]];
const OTHER = "__other";
// Progi "Vehicle" section
const AIRBAGS = ["Driver steering wheel", "Passenger dashboard", "Driver side seat", "Passenger side seat", "Driver knees", "Passenger knees", "Driver curtain", "Passenger curtain", "Rear left seat side", "Rear right seat side"];
const EQUIPMENT = ["Air conditioning", "Sunroof"];
const BROKEN = ["Engine", "Transmission", "Transfer case", "Dashboard"];
const MISSING = ["Radio", "Catalyst"];
const PROGI_MIN_PHOTOS = 12;
const VPIC = "https://vpic.nhtsa.dot.gov/api/vehicles/";
const MAKES_RAW = ["Acura","Alfa Romeo","Audi","BMW","Buick","Cadillac","Chevrolet","Chrysler","Dodge","Fiat","Ford","Genesis","GMC","Honda","Hyundai","Infiniti","Jaguar","Jeep","Kia","Land Rover","Lexus","Lincoln","Mazda","Mercedes-Benz","Mini","Mitsubishi","Nissan","Polestar","Pontiac","Porsche","Ram","Saturn","Smart","Subaru","Suzuki","Tesla","Toyota","Volkswagen","Volvo","Harley-Davidson","Yamaha","Kawasaki","Freightliner","International","Hino","Isuzu","Scion","Mercury","Oldsmobile","Hummer","Maserati","Bentley","Land Rover","Rivian"];
const MAKES = [...new Set(MAKES_RAW)].sort((a, b) => a.localeCompare(b));

// ─────────────────────────────────────────────────────────────── tiny helpers
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = (n) => (n == null || n === "" ? "" : "$" + Number(n).toLocaleString("en-CA", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() :
  "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) => (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const fmtDay = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });
const fmtTime = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, hour: "numeric", minute: "2-digit" });
const fmtShort = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, month: "short", day: "numeric" });
const dayKey = (d) => fmtDay.format(new Date(d)); // YYYY-MM-DD in Toronto
const isToday = (d) => dayKey(d) === dayKey(new Date());
const whenLabel = (d) => !d || isNaN(new Date(d)) ? "—" : (isToday(d) ? "Today " : fmtShort.format(new Date(d)) + ", ") + fmtTime.format(new Date(d));

function tzOffsetMin(date) {
  const p = new Intl.DateTimeFormat("en-US", { timeZone: TZ, timeZoneName: "shortOffset" }).formatToParts(date);
  const m = (p.find((x) => x.type === "timeZoneName")?.value || "GMT-5").match(/GMT([+-]\d+)(?::(\d+))?/);
  return m ? Number(m[1]) * 60 + Math.sign(Number(m[1])) * Number(m[2] || 0) : -300;
}
/** Toronto midnight at the start of a YYYY-MM-DD day (plus `addDays`), as an ISO string */
function torontoDayStart(ymd, addDays = 0) {
  const [y, mo, d] = ymd.split("-").map(Number);
  const guess = new Date(Date.UTC(y, mo - 1, d + addDays));
  return new Date(guess.getTime() - tzOffsetMin(guess) * 60000).toISOString();
}
/** Toronto midnight `daysAgo` days back, as an ISO string */
function torontoMidnight(daysAgo = 0) {
  const [y, mo, d] = dayKey(new Date()).split("-").map(Number);
  const guess = new Date(Date.UTC(y, mo - 1, d - daysAgo));
  return new Date(guess.getTime() - tzOffsetMin(guess) * 60000).toISOString();
}

function titleMake(s) {
  const t = String(s || "").trim();
  const known = MAKES.find((m) => m.toLowerCase() === t.toLowerCase());
  if (known) return known;
  return t === t.toUpperCase() ? t.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()) : t.replace(/\b\w/g, (c) => c.toUpperCase());
}

// ── VIN + vehicle lists (NHTSA vPIC: free, no key) ──────────────────
const VIN_RE = /^[A-HJ-NPR-Z0-9]{17}$/;
function vinCheckOk(vin) {
  const map = { A:1,B:2,C:3,D:4,E:5,F:6,G:7,H:8,J:1,K:2,L:3,M:4,N:5,P:7,R:9,S:2,T:3,U:4,V:5,W:6,X:7,Y:8,Z:9 };
  const w = [8,7,6,5,4,3,2,10,0,9,8,7,6,5,4,3,2];
  let sum = 0;
  for (let i = 0; i < 17; i++) { const c = vin[i]; sum += (/\d/.test(c) ? +c : map[c]) * w[i]; }
  const r = sum % 11;
  return vin[8] === (r === 10 ? "X" : String(r));
}
async function vpic(path) {
  if (window.__VPIC_MOCK__) return window.__VPIC_MOCK__(path);
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 8000);
  try {
    const res = await fetch(VPIC + path + (path.includes("?") ? "&" : "?") + "format=json", { signal: ctl.signal });
    if (!res.ok) throw new Error("Vehicle lookup failed");
    return (await res.json()).Results || [];
  } finally { clearTimeout(t); }
}
function mapDrive(d) {
  d = String(d || "").toUpperCase();
  if (!d) return "";
  if (d.startsWith("AWD") || d.includes("ALL-WHEEL") || d.includes("ALL WHEEL")) return "AWD";
  if (d.startsWith("4WD") || d.includes("4X4") || d.includes("4-WHEEL") || d.includes("4WD")) return "4WD";
  if (d.startsWith("FWD") || d.includes("FRONT")) return "FWD";
  if (d.startsWith("RWD") || d.includes("REAR")) return "RWD";
  if (d.includes("4X2") || d.includes("2WD")) return "2WD"; // front or rear not stated: driver picks
  return "";
}
function mapType(vt, body) {
  vt = String(vt || "").toUpperCase(); body = String(body || "").toUpperCase();
  if (vt.includes("MOTORCYCLE")) return "Motorcycle";
  if (body.includes("PICKUP")) return "Pickup";
  if (body.includes("VAN")) return "Van";
  if (body.includes("SPORT UTILITY") || body.includes("CROSSOVER") || vt.includes("MULTIPURPOSE")) return "SUV";
  if (vt.includes("TRUCK") || vt.includes("BUS") || vt.includes("INCOMPLETE")) return "Truck";
  if (vt.includes("PASSENGER")) return "Car";
  return "";
}
// When NHTSA leaves gaps (common for Canadian-built cars) we fill from the model name.
const SUV_RE = /\b(rav4|cr-?v|hr-?v|rogue|murano|pathfinder|armada|kicks|qashqai|juke|escape|edge|explorer|expedition|bronco|ecosport|flex|equinox|traverse|tahoe|suburban|blazer|trax|trailblazer|terrain|acadia|yukon|envision|encore|enclave|tucson|santa fe|kona|palisade|venue|ioniq 5|sportage|sorento|telluride|seltos|niro|soul|cx-?\d+|cx-30|forester|outback|crosstrek|ascent|xv|highlander|4runner|sequoia|venza|c-hr|corolla cross|land cruiser|pilot|passport|cherokee|grand cherokee|compass|renegade|wrangler|durango|journey|nitro|patriot|liberty|outlander|rvr|eclipse cross|tiguan|atlas|taos|touareg|q[3578]|x[1-7]|gl[abcse]|ml|gle|glk|nx|rx|ux|gx|lx|rdx|mdx|qx\d+|xt[456]|escalade|srx|navigator|aviator|nautilus|corsair|mkx|mkc|model [yx]|macan|cayenne|range rover|discovery|evoque|velar|countryman|xc\d0|f-pace|e-pace|stelvio|mustang mach-e|ev9|ex30|bz4x)\b/i;
const PICKUP_RE = /\b(f-?150|f-?250|f-?350|ranger|maverick|silverado|colorado|sierra|canyon|ram|1500|2500|3500|tacoma|tundra|frontier|titan|ridgeline|gladiator|santa cruz|cybertruck|dakota)\b/i;
const VAN_RE = /\b(odyssey|sienna|caravan|grand caravan|pacifica|voyager|transit|e-?series|econoline|sprinter|metris|express|savana|promaster|nv200|nv\d+|carnival|sedona|quest|town (and|&) country|routan|kona electric van)\b/i;
const RWD_RE = /\b(mustang|camaro|corvette|challenger|charger|300|magnum|genesis|g70|g80|g90|is|gs|ls|rc|lc|q50|q60|q70|g37|ats|cts|ct4|ct5|3 series|4 series|5 series|[2-8]\d\di|c-?class|e-?class|s-?class|c\d{3}|e\d{3}|mx-5|miata|86|brz|gr86|supra|370z|350z|stinger|model s|model 3|transit|sprinter|express|savana|promaster)\b/i;
function typeFromModel(model) {
  if (PICKUP_RE.test(model)) return "Pickup";
  if (VAN_RE.test(model)) return "Van";
  if (SUV_RE.test(model)) return "SUV";
  return "";
}
/** "2WD/4x2" from NHTSA → FWD or RWD by model (pickups, vans, sports & luxury sedans are RWD; the rest FWD) */
function resolve2wd(model, type) {
  if (type === "Pickup" || type === "Truck" || RWD_RE.test(model)) return "RWD";
  return "FWD";
}

async function decodeVin(vin) {
  const r = (await vpic("DecodeVinValues/" + vin))[0] || {};
  if (!r.Make && !r.Model) throw new Error("No vehicle found for this VIN — check it for typos");
  const model = (r.Model || "").trim();
  const guessed = [];
  let vehicle_type = mapType(r.VehicleType, r.BodyClass);
  if (!vehicle_type || vehicle_type === "Car") { const t = typeFromModel(model); if (t) { if (!vehicle_type) guessed.push("type"); vehicle_type = t; } }
  if (!vehicle_type && model) { vehicle_type = "Car"; guessed.push("type"); }
  let drive_raw = mapDrive(r.DriveType);
  if (drive_raw === "2WD") { drive_raw = resolve2wd(model, vehicle_type); guessed.push("drive"); }
  let transmission = /manual/i.test(r.TransmissionStyle || "") ? "Manual" : /auto|cvt|dual|direct drive/i.test(r.TransmissionStyle || "") ? "Automatic" : "";
  if (!transmission && /electric/i.test(r.FuelTypePrimary || "")) transmission = "Automatic";
  if (!transmission) { transmission = "Automatic"; guessed.push("transmission"); }
  return { guessed,
    year: r.ModelYear || "", make: titleMake(r.Make), model,
    drive_raw, vehicle_type,
    body: r.BodyClass || "", trim: r.Trim || "",
    transmission,
    specs: {
      trim: [r.Trim, r.Series].filter(Boolean).join(" "), body: r.BodyClass || "", fuel: r.FuelTypePrimary || "",
      liters: r.DisplacementL ? (+r.DisplacementL).toFixed(1) : "", cylinders: r.EngineCylinders || "",
      transmission: r.TransmissionStyle || "", speeds: r.TransmissionSpeeds || "", turbo: r.Turbo || "", drive: r.DriveType || "",
    },
  };
}
async function modelsFor(make, year) {
  make = String(make || "").trim(); if (!make) return [];
  const key = `mp-models:${make.toLowerCase()}:${year || ""}`;
  try { const c = JSON.parse(localStorage.getItem(key) || "null"); if (c) return c; } catch { /* ignore */ }
  if (!navigator.onLine) return [];
  const path = year && +year >= 1981 ? `GetModelsForMakeYear/make/${encodeURIComponent(make)}/modelyear/${year}` : `GetModelsForMake/${encodeURIComponent(make)}`;
  const list = [...new Set((await vpic(path)).map((m) => String(m.Model_Name || "").trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  try { localStorage.setItem(key, JSON.stringify(list)); } catch { /* full */ }
  return list;
}
let zxingPromise;
function loadZxing() {
  if (window.ZXing) return Promise.resolve(window.ZXing);
  zxingPromise ||= new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://cdn.jsdelivr.net/npm/@zxing/library@0.20.0/umd/index.min.js";
    s.onload = () => (window.ZXing ? resolve(window.ZXing) : reject(new Error("Scanner didn't load")));
    s.onerror = () => { zxingPromise = null; reject(new Error("Scanner needs internet the first time")); };
    document.head.appendChild(s);
  });
  return zxingPromise;
}
/** Pull a 17-character VIN out of whatever a barcode holds */
function extractVin(text) {
  let t = String(text || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (t.length === 18 && t[0] === "I") t = t.slice(1); // door-frame Code 39 often has a leading "I"
  const all = t.match(/[A-HJ-NPR-Z0-9]{17}/g) || [];
  return all.find(vinCheckOk) || all[0] || "";
}
// whole picture plus zoomed, overlapping parts so small windshield VIN text stays readable (same as the shop POS)
function shrinkJpeg(c, max) { const k = Math.min(1, max / Math.max(c.width, c.height)); if (k >= 1) return c.toDataURL("image/jpeg", 0.82); const d = document.createElement("canvas"); d.width = Math.round(c.width * k); d.height = Math.round(c.height * k); d.getContext("2d").drawImage(c, 0, 0, d.width, d.height); return d.toDataURL("image/jpeg", 0.82); }
function vinTiles(c) {
  const out = [shrinkJpeg(c, 1568)], W = c.width, H = c.height; if (Math.max(W, H) < 1400) return out;
  const g = Math.max(W, H) >= 2400 ? 3 : 2, f = g === 3 ? 0.42 : 0.55, step = (1 - f) / (g - 1), px = g === 3 ? 1200 : 1568;
  for (let r = 0; r < g; r++) for (let q = 0; q < g; q++) { const t = document.createElement("canvas"), w = Math.round(W * f), h = Math.round(H * f); t.width = w; t.height = h; t.getContext("2d").drawImage(c, Math.round(W * step * q), Math.round(H * step * r), w, h, 0, 0, w, h); out.push(shrinkJpeg(t, px)); }
  return out;
}
/** AI reads the VIN text from a picture. Resolves with [{v, ok, fixed}] or throws with a message. */
async function aiReadVin(canvas) {
  if (!navigator.onLine) throw new Error("The AI reader needs internet. Type the VIN instead.");
  const r = await adminCall({ action: "vinRead", images: vinTiles(canvas) });
  if (r?.off) throw new Error("The AI VIN reader isn't switched on yet (owner: add the key in Supabase).");
  if (r?.error) throw new Error(r.error);
  return r?.list || [];
}
const loadPhoto = (file) => loadImage(file);
function rot90(c) { const r = document.createElement("canvas"); r.width = c.height; r.height = c.width; const x = r.getContext("2d"); x.translate(r.width, 0); x.rotate(Math.PI / 2); x.drawImage(c, 0, 0); return r; }

/** Opens a full-screen camera scanner. Resolves with a VIN, or "" if cancelled. */
function scanVinBarcode() {
  return new Promise((resolve) => {
    const ov = document.createElement("div");
    ov.className = "scanov";
    ov.innerHTML = `<div class="scanbox">
        <video playsinline muted autoplay></video><div class="scanline"></div>
      </div>
      <p class="scanmsg" id="scanMsg">Starting camera…</p>
      <p class="scantip">Aim at the VIN barcode on the driver door frame. No barcode (windshield plate, ownership)? Tap <b>Read VIN numbers (AI)</b>.</p>
      <div class="vinpicks" id="vinPicks" hidden></div>
      <div class="btnrow center-row">
        <button type="button" class="btn primary" id="aiBtn">🔍 Read VIN numbers (AI)</button>
        <label class="btn filebtn">📷 Take a photo<input type="file" accept="image/*" capture="environment" hidden></label>
        <button type="button" class="btn ghost light" data-close>Cancel</button>
      </div>`;
    document.body.appendChild(ov);
    const video = ov.querySelector("video"), msg = ov.querySelector("#scanMsg"), picks = ov.querySelector("#vinPicks");
    let reader = null, stream = null, done = false, ZX = null, hints = null;
    const finish = (vin) => {
      if (done) return; done = true;
      try { reader?.reset(); } catch { /* ignore */ }
      try { (stream || video.srcObject)?.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
      ov.remove(); resolve(vin);
    };
    ov.querySelector("[data-close]").onclick = () => finish("");

    const showPicks = (list) => {
      if (list.length === 1 && list[0].ok && !list[0].fixed) { navigator.vibrate?.(80); return finish(list[0].v); }
      msg.textContent = list[0].ok ? "Found it. Tap the VIN to use it." : "Check the VIN carefully, then tap it:";
      picks.innerHTML = list.map((c) => `<button type="button" class="btn" data-v="${c.v}">${c.v}${c.fixed ? " ✓?" : c.ok ? " ✓" : ""}</button>`).join("");
      picks.hidden = false;
    };
    picks.onclick = (e) => { const b = e.target.closest("[data-v]"); if (b) finish(b.dataset.v); };
    const runAi = async (canvas) => {
      picks.hidden = true; msg.textContent = "Reading the VIN… (a few seconds)";
      try {
        const list = await aiReadVin(canvas);
        if (done) return;
        if (!list.length) { msg.textContent = "No VIN found. Get closer so the VIN fills the screen, avoid glare, and try again."; return; }
        showPicks(list);
      } catch (err) { if (!done) msg.textContent = err.message; }
    };
    ov.querySelector("#aiBtn").onclick = () => {
      if (!video.videoWidth) { msg.textContent = "Camera isn't on — use Take a photo instead."; return; }
      const c = document.createElement("canvas"); c.width = video.videoWidth; c.height = video.videoHeight;
      c.getContext("2d").drawImage(video, 0, 0); runAi(c);
    };
    // photo: barcode first (either way round), then the AI reads the printed VIN
    ov.querySelector("input[type=file]").onchange = async (e) => {
      const file = e.target.files[0]; e.target.value = ""; if (!file) return;
      msg.textContent = "Reading photo…"; picks.hidden = true;
      let img;
      try { img = await loadPhoto(file); } catch { msg.textContent = "Couldn't open that photo."; return; }
      const k = Math.min(1, 3600 / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement("canvas"); c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      if (ZX) for (const t of [c, rot90(c)]) {
        try {
          const rd = new ZX.MultiFormatReader(); rd.setHints(hints);
          const vin = extractVin(rd.decode(new ZX.BinaryBitmap(new ZX.HybridBinarizer(new ZX.HTMLCanvasElementLuminanceSource(t)))).getText());
          if (vin) return finish(vin);
        } catch { /* no barcode in this one */ }
      }
      runAi(c);
    };

    // camera on its own, so the AI button works even if the barcode reader can't load
    (async () => {
      if (!navigator.mediaDevices?.getUserMedia) { msg.textContent = "Live camera isn't available here — take a photo instead."; return; }
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } } });
        if (done) { stream.getTracks().forEach((t) => t.stop()); return; }
        video.srcObject = stream; await video.play().catch(() => {});
        msg.textContent = "Looking for a barcode…";
      } catch { msg.textContent = "Camera is blocked — allow it in Settings, or take a photo instead."; return; }
      try {
        ZX = await loadZxing();
        hints = new Map();
        hints.set(ZX.DecodeHintType.POSSIBLE_FORMATS, [ZX.BarcodeFormat.CODE_39, ZX.BarcodeFormat.CODE_128, ZX.BarcodeFormat.DATA_MATRIX, ZX.BarcodeFormat.QR_CODE, ZX.BarcodeFormat.PDF_417]);
        hints.set(ZX.DecodeHintType.TRY_HARDER, true);
        if (done) return;
        reader = new ZX.BrowserMultiFormatReader(hints, 250);
        reader.decodeFromStream(stream, video, (res) => {
          if (!res || done) return;
          const vin = extractVin(res.getText());
          if (vin) { navigator.vibrate?.(80); finish(vin); }
          else msg.textContent = "That barcode isn't a VIN — try the other one, or Read VIN numbers (AI).";
        }).catch(() => {});
      } catch { if (!done) msg.textContent = "Barcode reader didn't load — use Read VIN numbers (AI)."; }
    })();
  });
}

/** datetime-local value for a date, in the phone's own time */
function localInputValue(d) {
  const x = new Date(d); const p = (n) => String(n).padStart(2, "0");
  return `${x.getFullYear()}-${p(x.getMonth() + 1)}-${p(x.getDate())}T${p(x.getHours())}:${p(x.getMinutes())}`;
}

function toast(msg, kind = "") {
  const el = document.createElement("div");
  el.className = "toast " + kind;
  el.textContent = msg;
  $("#toasts").appendChild(el);
  setTimeout(() => el.classList.add("out"), 3200);
  setTimeout(() => el.remove(), 3700);
}

// ─────────────────────────────────────────────────────────────── supabase
let sb;
async function client() {
  if (sb) return sb;
  const mod = window.__SUPABASE_MODULE__ || (await import("https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm"));
  sb = mod.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, storageKey: "mp-auth" },
  });
  return sb;
}
async function signedUrl(path, downloadName) {
  const { data, error } = await sb.storage.from(BUCKET).createSignedUrl(path, 3600, downloadName ? { download: downloadName } : undefined);
  if (error) throw error;
  return data.signedUrl;
}
async function adminCall(body) {
  const { data, error } = await sb.functions.invoke("admin", { body });
  if (error) {
    let msg = error.message;
    try { msg = (await error.context.json()).error || msg; } catch { /* keep */ }
    throw new Error(msg);
  }
  if (data?.error) throw new Error(data.error);
  return data;
}

// ─────────────────────────────────────────────────────────────── state
const S = {
  user: null,          // auth user
  me: null,            // profile row
  view: "home",
  drivers: [],         // owner: all profiles
  suggestions: JSON.parse(localStorage.getItem("mp-sugg") || "[]"),
  shops: JSON.parse(localStorage.getItem("mp-shops-all") || "[]"),
  filters: { range: "7", from: "", to: "", driver: "", pay: "", progi: "", pickedProgi: "notsub", q: "", sort: "picked_up_at", asc: false },
  dashTab: "board",
  list: [],
  outboxCount: 0,
};
const isOwner = () => S.me?.role === "owner";
const isManager = () => isOwner() || !!S.me?.can_manage;        // e.g. Amir: edits every driver's open files
const maySend = (p) => isOwner() || !p || p.driver_id === S.user?.id;   // only the owner sends another driver's file

// ─────────────────────────────────────────────────────────────── boot
async function boot() {
  $("#app").innerHTML = `<div class="center muted">Loading…</div>`;
  try { await client(); } catch {
    $("#app").innerHTML = `<div class="center"><p>Can't reach the server. Check your internet and reload.</p><button class="btn" onclick="location.reload()">Reload</button></div>`;
    return;
  }
  if (SUPABASE_URL.includes("YOUR-PROJECT")) {
    $("#app").innerHTML = `<div class="center"><h2>Setup needed</h2><p>Put your Supabase URL and key in <b>config.js</b>.</p></div>`;
    return;
  }
  const { data } = await sb.auth.getSession();
  S.user = data.session?.user || null;
  if (!S.user) return renderLogin();
  await loadMe();
  if (!S.me) return renderLogin();
  window.addEventListener("online", () => { updateNet(); syncOutbox(); });
  window.addEventListener("offline", updateNet);
  setInterval(syncOutbox, 60000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) { syncOutbox(); autoSyncJobs(); } });
  setInterval(() => autoSyncJobs(), 5 * 60 * 1000);
  setTimeout(() => autoSyncJobs(), 4000);
  preloadPdf();
  go(isOwner() ? "dash" : "home");
  if (isOwner()) window.MP = { importPicked, enrichPicked, syncFormDone, sb, signedUrl, version: VERSION, importJobs, refreshJobs }; // used when Claude fills Progi from this browser
  syncOutbox();
  if (navigator.onLine) refreshSuggestions();
}

async function loadMe() {
  const cached = JSON.parse(localStorage.getItem("mp-me") || "null");
  if (cached?.id === S.user.id) S.me = cached;
  if (!navigator.onLine && S.me) return;
  const { data, error } = await sb.from("profiles").select("*").eq("id", S.user.id).maybeSingle();
  if (error && S.me) return; // offline-ish: keep cached
  if (!data || !data.active) {
    await sb.auth.signOut();
    S.user = S.me = null;
    localStorage.removeItem("mp-me");
    toast(data ? "Your account is turned off. Ask the owner." : "No profile for this login. Ask the owner.", "err");
    return;
  }
  S.me = data;
  localStorage.setItem("mp-me", JSON.stringify(data));
}

async function refreshSuggestions() {
  const { data } = await sb.rpc("vehicle_suggestions");
  if (data) { S.suggestions = data; localStorage.setItem("mp-sugg", JSON.stringify(data)); }
}

// ─────────────────────────────────────────────────────────────── login
function renderLogin() {
  document.body.dataset.view = "login";
  $("#app").innerHTML = `
  <div class="login">
    <img class="login-logo" src="logo.png" alt="Matthews Auto Parts & Tires"><div class="brand-big"><div><h1>Matthews Pickups</h1><p class="muted">Driver sign in</p></div></div>
    <form id="loginForm" class="card stack" autocomplete="on">
      <label class="field"><span>Username</span>
        <input name="u" autocapitalize="none" autocorrect="off" spellcheck="false" autocomplete="username" required></label>
      <label class="field"><span>Password</span>
        <input name="p" type="password" autocomplete="current-password" required></label>
      <p class="err-text" id="loginErr"></p>
      <button class="btn primary big" type="submit">Sign in</button>
    </form>
    <p class="muted small center">v${VERSION}</p>
  </div>`;
  $("#loginForm").onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const u = String(fd.get("u")).trim().toLowerCase();
    const btn = e.target.querySelector("button");
    btn.disabled = true; btn.textContent = "Signing in…";
    const { data, error } = await sb.auth.signInWithPassword({ email: u.includes("@") ? u : `${u}@${LOGIN_DOMAIN}`, password: String(fd.get("p")) });
    if (error) {
      $("#loginErr").textContent = /invalid/i.test(error.message) ? "Wrong username or password" : /banned/i.test(error.message) ? "This account is turned off" : error.message;
      btn.disabled = false; btn.textContent = "Sign in";
      return;
    }
    S.user = data.user;
    await loadMe();
    if (S.me) boot(); else { btn.disabled = false; btn.textContent = "Sign in"; }
  };
}

async function logout() {
  const pending = (await outbox.all()).filter((i) => i.uid === S.user.id).length;
  if (pending && !confirm(`${pending} pickup(s) are not sent yet. They will stay on this phone and send after you sign in again. Sign out?`)) return;
  await sb.auth.signOut();
  localStorage.removeItem("mp-me");
  location.reload();
}

// ─────────────────────────────────────────────────────────────── shell
const NAV_ICON = (() => {
  const svg = (d) => `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const dashIcon = '<rect x="3" y="3" width="7" height="9" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/><rect x="14" y="12" width="7" height="9" rx="1.5"/><rect x="3" y="16" width="7" height="5" rx="1.5"/>';
  return {
    home: svg(dashIcon),
    dash: svg('<rect x="3" y="3" width="7" height="9" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/><rect x="14" y="12" width="7" height="9" rx="1.5"/><rect x="3" y="16" width="7" height="5" rx="1.5"/>'),
    home_old: svg('<path d="M3 11l9-7 9 7"/><path d="M5 10v10h14V10"/>'),
    jobs: svg('<path d="M3 16V7a1 1 0 0 1 1-1h10v10"/><path d="M14 9h4l3 4v3h-7"/><circle cx="7" cy="17" r="2"/><circle cx="17" cy="17" r="2"/>'),
    yard: svg('<rect x="3" y="7" width="18" height="13" rx="2"/><circle cx="12" cy="13.5" r="3.5"/><path d="M8 7l1.5-3h5L16 7"/>'),
    form: svg('<circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/>'),
    drops: svg('<path d="M2 17V6h11v11"/><path d="M13 10h4l4 4v3h-8"/><circle cx="6" cy="18" r="2"/><circle cx="17" cy="18" r="2"/><path d="M5 10h5M7.5 7.5 10 10l-2.5 2.5"/>'),
    inv: svg('<rect x="3" y="6" width="18" height="14" rx="2"/><circle cx="12" cy="13" r="3.5"/><path d="M8 6l1.5-2.5h5L16 6"/><path d="M18 3v4M16 5h4"/>'),
    ebay: svg('<path d="M3 7h18l-1.5 12a2 2 0 0 1-2 1.8H6.5a2 2 0 0 1-2-1.8z"/><path d="M8 7a4 4 0 0 1 8 0"/><path d="M9 13h6"/>'),
    drivers: svg('<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><circle cx="17.5" cy="9" r="2.5"/><path d="M16 14.5a5 5 0 0 1 5.5 5"/>'),
  };
})();
function shell(inner, { title = "", back = null } = {}) {
  const tabs = isOwner()
    ? [["dash", "Dashboard"], ["jobs", "To pick up"], ["form", "New pickup"], ["inv", "Inventory"], ["ebay", "eBay"], ["drivers", "Drivers"]]
    : [["home", "Files"], ["jobs", "To pick up"], ["drops", "Drop-off"], ["form", "New pickup"], ["inv", "Inventory"]];
  $("#app").innerHTML = `
    <header class="top">
      ${back ? `<button class="iconbtn" id="backBtn" aria-label="Back">‹</button>` : ""}<img class="toplogo" src="logo.png" alt="Matthews">
      <div class="top-title">${esc(title || "Matthews Pickups")}<small>${esc(S.me.full_name)}${isOwner() ? " · Owner" : ""}</small></div>
      <span class="net" id="net"></span>
      <button class="btn sm signout" id="menuBtn">Sign out</button>
    </header>
    <div id="outboxBar"></div>
    <main class="main">${inner}</main>
    ${back ? "" : `<nav class="tabs">${tabs.map(([v, l]) => `<button data-go="${v}" class="${S.view === v ? "on" : ""}">${NAV_ICON[v] || ""}<span>${l}</span></button>`).join("")}</nav>`}`;
  $("#menuBtn").onclick = logout;
  if (back) $("#backBtn").onclick = back;
  $$("[data-go]").forEach((b) => (b.onclick = () => go(b.dataset.go)));
  updateNet();
  renderOutboxBar();
}
function updateNet() {
  const el = $("#net");
  if (el) { el.textContent = navigator.onLine ? "" : "Offline"; el.className = "net" + (navigator.onLine ? "" : " off"); }
}

function go(view, arg) {
  // owner: "Pickup sheet" opens Progi's own full sheet (with its Download PDF); drivers get the app's sheet without notes
  if (view === "sheet" && isOwner() && !S.sheetInApp) return openProgiSheet(arg);
  S.view = view;
  document.body.dataset.view = view;
  window.scrollTo(0, 0);
  if (view === "home") return renderBoard();          // drivers get the same board as the office
  if (view === "form") { const run = () => renderForm(null, arg ? { job: arg } : {}); return isOwner() && !S.drivers.length ? loadDrivers().then(run) : run(); }
  if (view === "jobs") return renderJobs();
  if (view === "yard") { shell(`<div id="pickedWrap"></div>`, { title: "Cars in the yard" }); return renderPickedTab($("#pickedWrap")); }
  if (view === "dash") return renderDash();
  if (view === "drivers") return renderDrivers();
  if (view === "detail") return renderDetail(arg);
  if (view === "sheet") return renderSheet(arg);
  if (view === "drop") return renderDropForm(arg);
  if (view === "drops") return renderDrop();
  if (view === "inv") return renderInventory({ sb, shell, $, $$, esc, toast });
  if (view === "ebay") return isOwner() ? renderEbay({ sb, shell, $, $$, esc, toast }) : renderJobs();
}

// ─────────────────────────────────────────────────────────────── outbox sync
let syncing = false;
async function renderOutboxBar() {
  const items = (await outbox.all()).filter((i) => i.uid === S.user?.id);
  S.outboxCount = items.length;
  const bar = $("#outboxBar");
  if (!bar) return;
  if (!items.length) { bar.innerHTML = ""; return; }
  const err = items.find((i) => i.lastError);
  bar.innerHTML = `<div class="outbox ${err ? "warn" : ""}">
    <span>${syncing ? "Sending…" : `${items.length} pickup${items.length > 1 ? "s" : ""} waiting to send`}${err && !syncing ? ` — ${esc(err.lastError)}` : ""}</span>
    <button class="btn sm" id="sendNow" ${syncing || !navigator.onLine ? "disabled" : ""}>Send now</button></div>`;
  const b = $("#sendNow");
  if (b) b.onclick = () => syncOutbox(true);
}

async function syncOutbox(manual = false) {
  if (syncing || !S.user) return;
  if (!navigator.onLine) { if (manual) toast("No internet right now", "err"); return; }
  const items = (await outbox.all()).filter((i) => i.uid === S.user.id);
  if (!items.length) return;
  syncing = true; renderOutboxBar();
  let sent = 0;
  for (const it of items) {
    try {
      await sendItem(it);
      await outbox.remove(it.client_id);
      sent++;
    } catch (e) {
      it.lastError = /jwt|token|auth/i.test(e.message) ? "sign in again" : (e.message || "failed").slice(0, 80);
      it.tries = (it.tries || 0) + 1;
      await outbox.put(it);
    }
  }
  syncing = false;
  await renderOutboxBar();
  if (sent) {
    toast(`${sent} pickup${sent > 1 ? "s" : ""} sent ✓`, "ok");
    if (S.view === "home") renderBoard();
    if (S.view === "dash") loadDash();
  }
}

async function sendItem(it) {
  const base = `${it.folder || it.uid}/${it.client_id}/`;
  const row = { ...it.row };
  if (it.invoice) {
    const path = base + "invoice.pdf";
    const { error } = await sb.storage.from(BUCKET).upload(path, it.invoice, { contentType: "application/pdf", upsert: true });
    if (error) throw error;
    row.invoice_path = path;
  }
  row.photo_paths = [];
  for (let i = 0; i < (it.photos || []).length; i++) {
    const path = base + `photo-${String(i + 1).padStart(2, "0")}.jpg`;
    const { error } = await sb.storage.from(BUCKET).upload(path, it.photos[i], { contentType: "image/jpeg", upsert: true });
    if (error) throw error;
    row.photo_paths.push(path);
  }
  const { error } = await sb.from("pickups").upsert(row, { onConflict: "client_id", ignoreDuplicates: true });
  if (error) throw error;
}

// ─────────────────────────────────────────────────────────────── driver home
// driver home: same look as the office board — stage pills, search, one card per car
const HSTAGES = [
  ["all", "All", "st-grey"],
  ["photos", "Needs photos", "st-red"],
  ["finish", "Finish file", "st-blue"],
  ["sent", "Sent to office", "st-purple"],
  ["done", "Done", "st-green"],
];
const HSTAGE = Object.fromEntries(HSTAGES.map(([k, l, c]) => [k, { label: l, cls: c }]));
function homeStage(p) {
  if (p._local) return "sent";
  if (p.progi_status === "submitted") return "done";
  if (p.progi_status === "queued") return "sent";
  if (!(p.photo_paths || []).length) return "photos";
  return "finish";
}
function homeCard(p) {
  const st = HSTAGE[p.stage];
  const veh = [p.year, p.make, p.model].filter(Boolean).join(" ");
  const n = (p.photo_paths || []).length;
  const miss = p.stage === "finish" || p.stage === "photos" ? fileMissing({ app: p }) : [];
  const chips = [`<span class="schip ${st.cls}">${esc(p._local ? "Waiting to send" : st.label)}</span>`];
  if (p.burned) chips.push(`<span class="schip st-red">🔥 Burned</span>`);
  return `<article class="fcard ${st.cls}">
    <div class="fhead"><b class="mono">${esc(p.file_number)}</b><span class="fveh">${esc(veh || "—")}${p.color ? ` <span class="muted">· ${esc(p.color)}</span>` : ""}</span></div>
    <div class="fchips">${chips.join("")}</div>
    <div class="fline">Picked up <b>${esc(dayKey(p.picked_up_at || p.recorded_at || Date.now()))}</b>${p.shop_name ? ` · ${esc(p.shop_name)}` : ""}</div>
    <div class="fline">${p.paid ? `<b>${money(p.amount)}</b> ${esc(PAY_LABEL[p.payment_type] || "")}` : "No payment"} · 📷 ${n}${p.invoice_path ? " · 🧾 invoice" : ""}</div>
    ${miss.length ? `<div class="fline missing">Missing: ${miss.map(esc).join(" · ")}</div>` : ""}
    ${p._local ? "" : `<div class="facts"><button class="btn ${["photos", "finish"].includes(p.stage) ? "primary" : "ghost"} sm" data-open="${p.id}">${p.stage === "photos" ? "📷 Add photos →" : p.stage === "finish" ? "Finish file →" : "Open"}</button></div>`}
  </article>`;
}
async function renderHome() {
  const hf = (S.home ||= { stage: "all", q: "" });
  shell(`
    <div class="board">
      <button class="btn primary huge" data-go="form">＋ New Pickup</button>
      <div class="bpills" id="hPills">${HSTAGES.map(([k, l, c]) => `<button class="bpill ${c}" data-st="${k}"><span class="bl">${esc(l)}</span><b data-n="${k}">·</b></button>`).join("")}</div>
      <div class="bsearch"><input id="hQ" type="search" placeholder="Search file #, car, VIN, shop…"><button class="btn ghost sm" id="hRefresh" title="Refresh">↻</button></div>
      <div id="mine" class="fgrid"><div class="muted">Loading…</div></div>
    </div>`, { title: "My pickups" });
  $$("[data-go]").forEach((b) => (b.onclick = () => go(b.dataset.go)));
  $("#hQ").value = hf.q;
  let all = [];
  const load = async () => {
    const local = (await outbox.all()).filter((i) => i.uid === S.user.id);
    let rows = [];
    if (navigator.onLine) {
      const { data, error } = await sb.from("pickups").select("*").eq("driver_id", S.user.id).order("picked_up_at", { ascending: false }).limit(200);
      if (!error) rows = data;
    }
    const pend = local.map((i) => ({ ...i.row, _local: true, invoice_path: i.invoice ? 1 : null, photo_paths: i.photos || [] }));
    all = [...pend, ...rows].map((p) => ({ ...p, stage: homeStage(p),
      search: [p.file_number, p.year, p.make, p.model, p.color, p.vin, p.shop_name].join(" ").toLowerCase().replace(/[^a-z0-9]/g, "") }));
    draw();
  };
  const order = { photos: 0, finish: 1, sent: 2, done: 3 };
  const draw = () => {
    const el = $("#mine"); if (!el) return;
    const words = normSearch(hf.q);
    const match = (p) => !words.length || words.every((w) => p.search.includes(w));
    const counts = {}; let active = 0;
    for (const p of all) if (match(p)) { counts[p.stage] = (counts[p.stage] || 0) + 1; if (p.stage !== "done") active++; }
    $$("#hPills [data-n]").forEach((b) => (b.textContent = b.dataset.n === "all" ? active : counts[b.dataset.n] || 0));
    $$("#hPills .bpill").forEach((b) => b.classList.toggle("on", b.dataset.st === hf.stage));
    const list = all.filter((p) => match(p) && (hf.stage === "all" ? (words.length || p.stage !== "done") : p.stage === hf.stage))
      .sort((x, y) => (hf.stage === "all" ? order[x.stage] - order[y.stage] : 0) || String(y.picked_up_at || "").localeCompare(String(x.picked_up_at || "")));
    el.innerHTML = list.length ? list.map(homeCard).join("")
      : `<div class="empty">${hf.q ? "Nothing matches your search." : !all.length ? "No pickups yet." + (navigator.onLine ? "" : " (Offline — only pickups on this phone show.)") : "Nothing here 👍"}</div>`;
    $$("[data-open]", el).forEach((c) => (c.onclick = () => go("detail", c.dataset.open)));
  };
  $("#hPills").onclick = (e) => { const b = e.target.closest("[data-st]"); if (!b) return; hf.stage = b.dataset.st; draw(); };
  let t; $("#hQ").oninput = (e) => { clearTimeout(t); t = setTimeout(() => { hf.q = e.target.value.trim(); draw(); }, 200); };
  $("#hRefresh").onclick = load;
  await load();
}

function cardHtml(p) {
  const veh = [p.year, p.make, p.model].filter(Boolean).join(" ");
  return `<div class="pcard" ${p._local ? "" : `data-open="${p.id}"`} role="button">
    <div class="pcard-top"><b class="fileno">${esc(p.file_number)}</b>
      ${p._local ? `<span class="pill amber">Waiting to send</span>` : progiPill(p)}${p.draft ? ` <span class="pill red">Draft — finish it</span>` : ""}</div>
    <div>${esc(veh)} <span class="muted">· ${esc([p.color, p.vehicle_type, p.drive_type].filter(Boolean).join(" · "))}</span>${p.burned ? ` <span class="pill red">Burned</span>` : ""}</div>
    <div class="muted small">${whenLabel(p.picked_up_at || p.recorded_at)}${p.shop_name ? " · " + esc(p.shop_name) : ""}</div>
    <div class="pcard-bot">
      ${p.paid ? `<b>${money(p.amount)}</b> <span class="muted">${PAY_LABEL[p.payment_type] || ""}</span>` : `<span class="muted">No payment</span>`}
      <span class="icons">${p.invoice_path ? "📄" : ""} ${p.photo_paths?.length ? "📷" + p.photo_paths.length : ""}</span>
    </div></div>`;
}
const progiPill = (p) => p.progi_status === "submitted" ? `<span class="pill green">Progi ✓</span>`
  : p.progi_status === "queued" ? `<span class="pill amber">📤 Progi queue</span>` : `<span class="pill">Progi pending</span>`;

// ─────────────────────────────────────────────────────────────── pickup form
/**
 * existing: a pickups row when editing, or null for a new pickup.
 * Returns nothing; on save navigates away.
 */
function renderForm(existing, opts = {}) {
  const edit = !!existing;
  const canSend = edit && !["queued", "submitted"].includes(existing.progi_status) && maySend(existing);
  const f = {
    file_number: existing?.file_number || "",
    driver_id: existing?.driver_id || "",
    picked_up_at: localInputValue(existing?.picked_up_at || existing?.recorded_at || new Date()),
    vin: existing?.vin || "",
    drive_type: existing?.drive_type || "",
    vehicle_type: existing?.vehicle_type || "",
    year: existing?.year || "",
    make: existing?.make || "",
    model: existing?.model || "",
    color: existing?.color || "",
    burned: existing?.burned || false,
    vehicle_specs: existing?.vehicle_specs || null,
    transmission: existing?.transmission || "",
    transmission_speeds: existing?.transmission_speeds != null ? String(existing.transmission_speeds) : "",
    odometer: existing?.odometer ?? "",
    odometer_unit: existing?.odometer_unit || "km",
    odometer_unreadable: existing?.odometer_unreadable || false,
    keys_qty: existing?.keys_qty != null ? String(existing.keys_qty) : "",
    remote_locking: existing?.remote_locking ?? "",
    wheels_good: existing?.wheels_good != null ? String(existing.wheels_good) : "",
    airbags: [...(existing?.airbags || [])],
    equipment: [...(existing?.equipment || [])],
    broken_parts: [...(existing?.broken_parts || [])],
    missing_parts: [...(existing?.missing_parts || [])],
    missing_other: existing?.missing_other || "",
    windows_open: existing?.windows_open || "",
    shop_name: existing?.shop_name || "",
    paid: existing ? existing.paid : null,
    amount: existing?.amount ?? "",
    hst_included: existing ? existing.hst_included !== false : true,
    payment_type: existing?.payment_type || "",
    card_last4: existing?.card_last4 || "",
    cheque_number: existing?.cheque_number || "",
    cheque_date: existing?.cheque_date || dayKey(new Date()),
    extras: [...(existing?.extras || [])],
    notes: existing?.notes || "",
  };
  const pages = [];       // {canvas, rot, src}
  let pdfFile = null;     // a PDF the driver picked instead of scanning
  const photos = [];      // {blob, url}
  let removePhotos = new Set(); // existing paths to remove (owner/driver edit)
  let removeInvoice = false;    // the invoice already on file is deleted when saving

  const target = opts.mount || null;
  const html = `
  <form id="pf" class="stack form" novalidate>
    ${edit ? "" : `<p class="muted small">Fill in and tap Save. Works without internet — it sends later.</p>`}
    ${isOwner() ? `<label class="field ownerpick"><span>Picked up by (driver) *</span>
      <select name="driver_id" id="selDriver"><option value="">Pick the driver…</option>
        ${S.drivers.filter((d) => d.active || d.id === f.driver_id).map((d) => `<option value="${d.id}">${esc(d.full_name)}${d.role === "owner" ? " (me)" : ""}${d.active ? "" : " (off)"}</option>`).join("")}
      </select><em class="hint">Counts in this driver's pickups.</em></label>` : ""}
    <label class="field"><span>File Number *</span>
      <input name="file_number" class="mono upper" placeholder="MT-A6342" list="dlJobs" autocapitalize="characters" autocorrect="off" spellcheck="false" value="${esc(f.file_number)}">
      <datalist id="dlJobs"></datalist>
      <em class="hint" id="dupWarn"></em></label>
    <div id="jobBox" class="jobbox" hidden></div>

    <label class="field"><span>Pickup date &amp; time *</span>
      <input name="picked_up_at" type="datetime-local" value="${esc(f.picked_up_at)}"></label>

    <div class="field"><span>VIN <em class="muted">(optional — fills the vehicle for you)</em></span>
      <button type="button" class="btn big dark wide" id="vinScanBtn">▥ Scan VIN barcode</button>
      <div class="vinrow">
        <input name="vin" class="mono upper" maxlength="17" placeholder="17 characters" autocapitalize="characters" autocorrect="off" spellcheck="false" value="${esc(f.vin)}">
        <button type="button" class="btn" id="vinBtn">Decode</button>
      </div>
      <em class="hint" id="vinMsg"></em></div>

    <div class="field"><span>Vehicle Type *</span>
      <div class="chips" data-chips="vehicle_type">${VEHICLE_TYPES.map((t) => `<button type="button" data-val="${t}">${t}</button>`).join("")}</div></div>

    <div class="row3 selrow">
      <label class="field"><span>Year</span><select name="year" id="selYear"></select></label>
      <div class="field"><span>Make *</span><select id="selMake" aria-label="Make"></select>
        <input name="make" placeholder="Type the make" autocomplete="off" value="${esc(f.make)}" hidden></div>
      <div class="field"><span>Model *</span><select id="selModel" aria-label="Model"></select>
        <input name="model" placeholder="Type the model" autocomplete="off" value="${esc(f.model)}" hidden></div>
    </div>
    <em class="hint" id="modelHint"></em>

    <div class="row2">
      <div class="field"><span>Burned?</span>
        <div class="chips two" data-chips="burned"><button type="button" data-val="false">No</button><button type="button" data-val="true">🔥 Yes</button></div></div>
    </div>
    <div class="field"><span>Colour *</span>
      <div class="chips colors" data-chips="color">${[...COLORS, ...(f.color && !COLORS.some(([c]) => c === f.color) ? [[f.color, ""]] : [])]
        .map(([c, hex]) => `<button type="button" data-val="${esc(c)}">${hex ? `<i class="sw" style="background:${hex}"></i>` : ""}${esc(c)}</button>`).join("")}</div></div>

    <div class="field"><span>Drive</span>
      <div class="chips" data-chips="drive_type">${DRIVES.map((t) => `<button type="button" data-val="${t}">${t}</button>`).join("")}</div></div>

    <label class="field"><span>Picked up from (shop)</span><input name="shop_name" list="dlShop" placeholder="Shop name" value="${esc(f.shop_name)}"></label>
    <datalist id="dlShop"></datalist>

    <div class="field"><span>Paid the shop? *</span>
      <div class="chips two" data-chips="paid"><button type="button" data-val="true">Yes, paid</button><button type="button" data-val="false">No payment</button></div></div>

    <div id="paidBox" class="paidbox stack">
      <label class="field"><span>Amount ($) *</span><input name="amount" inputmode="decimal" placeholder="0.00" value="${esc(f.amount)}"></label>
      <div class="field"><span>Is HST in that amount?</span>
        <div class="chips two" data-chips="hst_included"><button type="button" data-val="true">Includes HST</button><button type="button" data-val="false">Before HST</button></div></div>
      <div class="field"><span>Payment Type *</span>
        <div class="chips" data-chips="payment_type">${PAY_TYPES.map(([v, l]) => `<button type="button" data-val="${v}">${l}</button>`).join("")}</div></div>
      <label class="field" id="last4Box"><span>Card last 4 digits</span><input name="card_last4" inputmode="numeric" maxlength="4" placeholder="1234" value="${esc(f.card_last4)}"></label>
      <div class="row2" id="chequeBox">
        <label class="field"><span>Cheque # *</span><input name="cheque_number" inputmode="numeric" maxlength="20" placeholder="001234" value="${esc(f.cheque_number)}"></label>
        <label class="field"><span>Cheque date *</span><input name="cheque_date" type="date" value="${esc(f.cheque_date)}"></label>
      </div>

      <div class="field dropzone" id="invDrop" data-drop="Drop the invoice here"><span>Shop Invoice ${edit ? "" : "*"}</span>
        <div id="invExisting"></div>
        <div id="pages" class="pages"></div>
        <div class="btnrow">
          <label class="btn big dark filebtn">📄 <span id="scanLbl">Scan Invoice</span><input type="file" accept="image/*" capture="environment" id="scanIn" hidden></label>
          <label class="btn ghost filebtn">Upload file (PDF / photo)<input type="file" accept="application/pdf,image/*,.heic,.heif" id="pdfIn" hidden></label>
        </div>
        <div class="dropbox deskonly" data-for="pdfIn">⬆ <b>Drop the invoice here</b>, or click to browse<small>PDF · JPG · PNG · HEIC</small></div>
        <em class="hint">Lay the invoice flat, fill the screen, take one photo per page.</em>
      </div>
    </div>

    <div class="field"><span>Extra charges <em class="muted">(optional)</em></span>
      <div class="chips" data-chips="extras" data-multi>${EXTRAS.map(([v, l]) => `<button type="button" data-val="${v}">${l} <small>${v}</small></button>`).join("")}</div></div>

    <details class="cond" id="condBox" ${edit ? "" : "open"}>
      <summary>Vehicle condition <em class="muted">(for Progi)</em></summary>
      <div class="stack">
        <div class="row2">
          <label class="field"><span>Odometer</span><input name="odometer" inputmode="numeric" maxlength="7" placeholder="123456" value="${esc(f.odometer)}"></label>
          <div class="field"><span>&nbsp;</span>
            <div class="chips" data-chips="odometer_unit"><button type="button" data-val="km">km</button><button type="button" data-val="mi">Miles</button></div></div>
        </div>
        <div class="chips" data-chips="odometer_unreadable"><button type="button" data-val="true">Can't read odometer</button></div>
        <div class="field"><span>Transmission</span>
          <div class="chips two" data-chips="transmission"><button type="button" data-val="Automatic">Automatic</button><button type="button" data-val="Manual">Manual</button></div></div>
        <div class="field" id="speedsBox"><span>Speeds (gears)</span>
          <div class="chips" data-chips="transmission_speeds">${["1", "2", "3", "4", "5", "6", "7", "8"].map((n) => `<button type="button" data-val="${n}">${n}</button>`).join("")}</div></div>
        <div class="row2">
          <div class="field"><span>Keys</span>
            <div class="chips" data-chips="keys_qty">${["0", "1", "2", "3"].map((n) => `<button type="button" data-val="${n}">${n === "3" ? "3+" : n}</button>`).join("")}</div></div>
          <div class="field"><span>Remote / fob</span>
            <div class="chips two" data-chips="remote_locking"><button type="button" data-val="true">Yes</button><button type="button" data-val="false">No</button></div></div>
        </div>
        <div class="field"><span>Wheels in good condition</span>
          <div class="chips" data-chips="wheels_good">${["0", "1", "2", "3", "4"].map((n) => `<button type="button" data-val="${n}">${n}</button>`).join("")}</div></div>
        <div class="field"><span>Windows open or broken?</span>
          <div class="chips" data-chips="windows_open"><button type="button" data-val="yes">Yes</button><button type="button" data-val="no">No</button><button type="button" data-val="unknown">Unknown</button></div></div>
        <div class="field"><span>Deployed airbags <em class="muted">(tap all that apply)</em></span>
          <div class="chips small" data-chips="airbags" data-multi>${AIRBAGS.map((a) => `<button type="button" data-val="${a}">${a}</button>`).join("")}</div></div>
        <div class="field"><span>Equipment</span>
          <div class="chips small" data-chips="equipment" data-multi>${EQUIPMENT.map((a) => `<button type="button" data-val="${a}">${a}</button>`).join("")}</div></div>
        <div class="field"><span>Broken parts</span>
          <div class="chips small" data-chips="broken_parts" data-multi>${BROKEN.map((a) => `<button type="button" data-val="${a}">${a}</button>`).join("")}</div></div>
        <div class="field"><span>Missing parts</span>
          <div class="chips small" data-chips="missing_parts" data-multi>${MISSING.map((a) => `<button type="button" data-val="${a}">${a}</button>`).join("")}</div>
          <input name="missing_other" placeholder="Other missing parts" value="${esc(f.missing_other)}" style="margin-top:8px"></div>
      </div>
    </details>

    <div class="field dropzone" id="photoDrop" data-drop="Drop photos here"><span>Vehicle Photos <em class="muted" id="photoCount"></em></span>
      <em class="hint">4 corners · damage close-up · inside (passenger door open) · engine (if hood opens) · VIN · keys · odometer (if it turns on)</em>
      <div id="photoGrid" class="photos"></div>
      <div class="btnrow">
        <label class="btn filebtn">📷 Take photo<input type="file" accept="image/*" capture="environment" id="camIn" hidden></label>
        <label class="btn ghost filebtn">From gallery<input type="file" accept="image/*,.heic,.heif" multiple id="galIn" hidden></label>
      </div>
      <div class="dropbox deskonly" data-for="galIn">⬆ <b>Drop photos here</b>, or click to browse<small>JPG · PNG · HEIC — many at once</small></div></div>

    <label class="field"><span>Notes</span><textarea name="notes" rows="2" placeholder="Anything the office should know">${esc(f.notes)}</textarea></label>

    <p class="err-text" id="formErr"></p>
    <div class="savebar">${canSend ? `<button class="btn primary big" type="button" id="sendBtn">📤 Save &amp; send to Progi</button>` : ""}<button class="btn ${canSend ? "" : "primary big"}" type="submit" id="saveBtn">${edit ? (canSend ? "💾 Save only" : "Save changes") : "Save Pickup"}</button>
      ${!edit || existing.draft ? `<button class="btn ghost" type="button" id="draftBtn">💾 Save draft — finish later</button>` : ""}</div>
  </form>`;

  if (target) target.innerHTML = html;
  else shell(html, { title: edit ? "Edit " + existing.file_number : "New pickup", back: edit ? () => go("detail", existing.id) : null });
  const form = $("#pf");

  const sd = $("#selDriver");
  if (sd) { sd.value = f.driver_id; sd.onchange = (e) => { f.driver_id = e.target.value; e.target.closest(".field").classList.remove("bad"); }; }

  // chips
  const setChips = () => {
    $$("[data-chips]", form).forEach((g) => {
      const key = g.dataset.chips;
      $$("button", g).forEach((b) => {
        const v = b.dataset.val;
        const on = g.hasAttribute("data-multi") ? f[key].includes(v) : String(f[key]) === v;
        b.classList.toggle("on", on);
        b.setAttribute("aria-pressed", on);
      });
    });
    $("#paidBox").hidden = f.paid !== true;
    $("#last4Box").hidden = f.payment_type !== "credit_card";
    $("#chequeBox").hidden = f.payment_type !== "cheque";
    $("#speedsBox").hidden = f.transmission !== "Manual";
  };
  $$("[data-chips]", form).forEach((g) => {
    g.onclick = (e) => {
      const b = e.target.closest("button"); if (!b) return;
      const key = g.dataset.chips, v = b.dataset.val;
      if (g.hasAttribute("data-multi")) f[key] = f[key].includes(v) ? f[key].filter((x) => x !== v) : [...f[key], v];
      else if (["drive_type", "odometer_unreadable", "transmission", "transmission_speeds", "remote_locking", "windows_open", "keys_qty", "wheels_good"].includes(key) && String(f[key]) === v) f[key] = key === "odometer_unreadable" ? false : "";
      else f[key] = v === "true" ? true : v === "false" ? false : v;
      setChips();
    };
  });
  setChips();

  // inputs
  const clearBad = (el) => el?.closest(".field")?.classList.remove("bad");
  form.addEventListener("click", (e) => { if (e.target.closest("[data-chips]")) clearBad(e.target); });
  form.addEventListener("change", (e) => clearBad(e.target));
  form.addEventListener("input", (e) => {
    clearBad(e.target);
    const n = e.target.name; if (!n || !(n in f)) return;
    let v = e.target.value;
    if (n === "file_number") { v = v.toUpperCase().replace(/\s+/g, ""); e.target.value = v; }
    if (n === "vin") { v = v.toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/[IOQ]/g, (c) => ({ I: "1", O: "0", Q: "0" }[c])); e.target.value = v; f.vin = v; if (v.length === 17) runDecode(); else $("#vinMsg").textContent = v ? `${v.length}/17` : ""; }
    if (n === "year" || n === "card_last4" || n === "odometer") { v = v.replace(/\D/g, ""); e.target.value = v; }
    if (n === "amount") { v = v.replace(/[^\d.]/g, ""); e.target.value = v; }
    f[n] = v;
    if (n === "year") { clearTimeout(modelTimer); modelTimer = setTimeout(fillModels, 400); }
  });
  let modelTimer;

  // suggestions
  // ── year / make / model pickers (no typing unless "Other")
  const selYear = $("#selYear"), selMake = $("#selMake"), selModel = $("#selModel");
  const makeIn = form.make, modelIn = form.model;
  const opt = (v, l, sel) => `<option value="${esc(v)}"${sel ? " selected" : ""}>${esc(l)}</option>`;
  const renderYears = () => {
    const ys = []; for (let y = new Date().getFullYear() + 1; y >= 1980; y--) ys.push(String(y));
    if (f.year && !ys.includes(String(f.year))) ys.push(String(f.year));
    selYear.innerHTML = opt("", "Year", !f.year) + ys.map((y) => opt(y, y, String(f.year) === y)).join("");
  };
  let makeOther = false, modelOther = false;
  const renderMakes = () => {
    const cur = MAKES.find((m) => m.toLowerCase() === (f.make || "").toLowerCase());
    makeOther = !!f.make && !cur;            // a make that isn't in the list is typed
    makeIn.hidden = !makeOther;
    selMake.innerHTML = opt("", "Pick make", !f.make) + MAKES.map((m) => opt(m, m, m === cur)).join("") + opt(OTHER, "Other / not listed", makeOther);
    if (cur) f.make = cur;
  };
  let modelsReq = 0;
  const fillModels = async () => {
    const req = ++modelsReq, hint = $("#modelHint");
    hint.textContent = "";
    if (makeOther) {                          // typed make → typed model
      selModel.innerHTML = opt(OTHER, "Type the model ↓", true); selModel.disabled = true;
      modelOther = true; modelIn.hidden = false; return;
    }
    if (!f.make) {
      selModel.innerHTML = opt("", "Pick make first", true); selModel.disabled = true;
      modelOther = false; modelIn.hidden = true; return;
    }
    selModel.disabled = false;
    selModel.innerHTML = opt("", "Loading models…", true);
    const mk = f.make.toLowerCase();
    const past = S.suggestions.filter((x) => x.make.toLowerCase() === mk).map((x) => x.model);
    let api = [], failed = false;
    try { api = await modelsFor(f.make, f.year); } catch { failed = true; }
    if (req !== modelsReq) return;
    let models = [...new Set([...api, ...past])].sort((a, b) => a.localeCompare(b));
    let selected = "";
    if (f.model && !modelOther) {
      selected = models.find((m) => m.toLowerCase() === f.model.toLowerCase()) || "";
      if (!selected) { models = [f.model, ...models]; selected = f.model; } // e.g. decoded model not in the list
    }
    if (!models.length) modelOther = true;
    modelIn.hidden = !modelOther;
    selModel.innerHTML = opt("", models.length ? "Pick model" : "No list — type ↓", !selected && !modelOther)
      + models.map((m) => opt(m, m, m === selected)).join("") + opt(OTHER, "Other / not listed", modelOther);
    if (failed && !models.length) hint.textContent = "Couldn't load the model list (no internet?) — type the model.";
  };
  selYear.onchange = () => { f.year = selYear.value; clearBad(selYear); fillModels(); };
  selMake.onchange = () => {
    clearBad(selMake);
    makeOther = selMake.value === OTHER;
    f.make = makeOther ? "" : selMake.value; makeIn.value = f.make; makeIn.hidden = !makeOther;
    f.model = ""; modelIn.value = ""; modelOther = false;
    fillModels();
    if (makeOther) makeIn.focus();
  };
  selModel.onchange = () => {
    clearBad(selModel);
    modelOther = selModel.value === OTHER;
    f.model = modelOther ? "" : selModel.value; modelIn.value = f.model; modelIn.hidden = !modelOther;
    if (modelOther) modelIn.focus();
  };
  /** put a decoded / saved vehicle into the pickers */
  const syncVehicle = () => {
    modelOther = false;
    makeIn.value = f.make; modelIn.value = f.model;
    renderYears(); renderMakes(); fillModels();
  };

  // VIN decode
  const runDecode = async () => {
    const vin = f.vin, msg = $("#vinMsg");
    if (!VIN_RE.test(vin)) { msg.textContent = "A VIN is 17 letters/numbers (no I, O or Q)."; msg.className = "hint warn"; return; }
    if (!navigator.onLine) { msg.textContent = "No internet — fill the vehicle in by hand. The VIN is still saved."; msg.className = "hint"; return; }
    msg.textContent = "Looking up…"; msg.className = "hint";
    try {
      const d = await decodeVin(vin);
      if (d.year) f.year = String(d.year);
      if (d.make) f.make = d.make;
      if (d.model) f.model = d.model;
      if (DRIVES.includes(d.drive_raw)) f.drive_type = d.drive_raw;
      if (d.transmission) f.transmission = d.transmission;
      if (d.specs?.speeds && +d.specs.speeds >= 1 && +d.specs.speeds <= 8) f.transmission_speeds = String(+d.specs.speeds);
      f.vehicle_specs = d.specs;
      if (d.vehicle_type) f.vehicle_type = d.vehicle_type;
      setChips(); syncVehicle();
      [selYear, selMake, selModel].forEach(clearBad);
      const g = d.guessed || [];
      msg.textContent = `✓ Filled: ${[d.year, d.make, d.model, d.trim].filter(Boolean).join(" ")} · ${[d.vehicle_type, d.drive_raw || "drive not listed — tap it below", d.transmission].filter(Boolean).join(" · ")}`
        + (g.length ? ` (best guess: ${g.join(", ")} — check)` : "")
        + (vinCheckOk(vin) ? "" : " — check digit doesn't match, double-check the VIN");
      msg.className = "hint ok";
    } catch (err) {
      msg.textContent = err.name === "AbortError" ? "Lookup timed out — fill the vehicle in by hand." : err.message;
      msg.className = "hint warn";
    }
  };
  $("#vinBtn").onclick = runDecode;
  $("#vinScanBtn").onclick = async () => {
    const vin = await scanVinBarcode();
    if (!vin) return;
    f.vin = vin; form.vin.value = vin; clearBad(form.vin);
    runDecode();
  };
  syncVehicle();
  const shops = JSON.parse(localStorage.getItem("mp-shops") || "[]");
  const allShops = () => [...new Set([...shops, ...(S.shops || [])])];
  const fillShops = () => { const dl = $("#dlShop"); if (dl) dl.innerHTML = allShops().map((m) => `<option value="${esc(m)}">`).join(""); };
  fillShops();
  if (navigator.onLine && !S.shopsLoaded) sb.rpc("shop_names").then(({ data }) => { if (data) { S.shops = data.map((r) => r.shop_name); S.shopsLoaded = true; try { localStorage.setItem("mp-shops-all", JSON.stringify(S.shops)); } catch { /* full */ } fillShops(); } });

  // duplicate file number warning
  const dupCheck = async () => {
    const fn = f.file_number.trim();
    const w = $("#dupWarn");
    if (fn.length < 3) { w.textContent = ""; return; }
    const local = (await outbox.all()).some((i) => i.row.file_number === fn && i.client_id !== existing?.client_id);
    let msg = local ? "⚠ Already saved on this phone (waiting to send)." : "";
    if (!msg && navigator.onLine) {
      const { data } = await sb.rpc("file_number_check", { fn, exclude_id: existing?.id || null });
      const r = data?.[0];
      if (r?.times) msg = `⚠ Already recorded${r.times > 1 ? " " + r.times + " times" : ""} — last ${fmtShort.format(new Date(r.last_recorded))}${r.last_driver ? " by " + r.last_driver : ""}. Check before saving.`;
    }
    w.textContent = msg;
    w.classList.toggle("warn", !!msg);
  };
  form.file_number.addEventListener("blur", dupCheck);
  if (edit) dupCheck();

  // Progi "to pick up" list: pick a file number -> vehicle, VIN, shop filled in
  const jobBox = $("#jobBox");
  const showJob = (j) => { jobBox.hidden = !j; jobBox.innerHTML = j ? jobCard(j, { compact: true }) : ""; };
  const applyJob = (j) => {
    if (!j || edit) return;
    f.file_number = j.file_number; form.file_number.value = j.file_number;
    if (!f.shop_name && j.shop_name) { f.shop_name = j.shop_name; form.shop_name.value = j.shop_name; }
    if (j.year && !f.year) f.year = String(j.year);
    if (j.make && !f.make) f.make = titleMake(j.make);
    if (j.model && !f.model) f.model = j.model;
    syncVehicle();
    if (j.vin && VIN_RE.test(j.vin) && !f.vin) { f.vin = j.vin; form.vin.value = j.vin; runDecode(); }
    showJob(j); clearBad(form.file_number); dupCheck();
  };
  if (!edit) {
    loadJobs().then(() => {
      const dl = $("#dlJobs");
      if (dl) dl.innerHTML = openJobs().map((j) => `<option value="${esc(j.file_number)}">${esc([j.year, j.make, j.model].filter(Boolean).join(" "))}${j.shop_name ? " · " + esc(j.shop_name) : ""}</option>`).join("");
      if (opts.job) {
        const j = (S.jobs || []).find((x) => x.file_number === opts.job);
        if (j) applyJob(j);
        else sb.from("progi_jobs").select("*").eq("file_number", opts.job).maybeSingle().then(({ data }) => {
          if (!data) { f.file_number = opts.job; form.file_number.value = opts.job; return; }
          applyJob(data);
          if (data.picked_date) {          // already picked up per Progi: use Progi's date
            f.picked_up_at = localInputValue(new Date(new Date(torontoDayStart(data.picked_date)).getTime() + 12 * 3600e3));
            form.picked_up_at.value = f.picked_up_at;
          }
          if (data.odometer && !f.odometer) { f.odometer = String(data.odometer); form.odometer.value = f.odometer; }
        });
      }
    }).catch(() => {});
    form.file_number.addEventListener("change", () => {
      const j = (S.jobs || []).find((x) => x.file_number === f.file_number);
      if (j) applyJob(j); else showJob(null);
    });
  }

  // invoice: existing
  const renderExistingInv = () => {
    const box = $("#invExisting");
    if (!edit || !existing.invoice_path || pages.length || pdfFile) { box.innerHTML = ""; return; }
    if (removeInvoice) {
      box.innerHTML = `<div class="hint warnbox">🗑 The invoice on file will be deleted when you save.
        <button type="button" class="btn ghost sm" data-undoinv>Undo</button></div>`;
      box.querySelector("[data-undoinv]").onclick = () => { removeInvoice = false; renderExistingInv(); };
      return;
    }
    box.innerHTML = `<div class="hint ok">✓ Invoice on file${existing.invoice_pages ? ` (${existing.invoice_pages} page${existing.invoice_pages > 1 ? "s" : ""})` : ""}. Scan again to replace it.
      <button type="button" class="btn ghost sm" data-openinv>📄 Open</button> <button type="button" class="btn ghost sm" data-delinv>🗑 Delete</button></div>`;
    box.querySelector("[data-openinv]").onclick = () => openPdf(() => signedUrl(existing.invoice_path));
    box.querySelector("[data-delinv]").onclick = () => { removeInvoice = true; renderExistingInv(); };
  };
  renderExistingInv();
  if (edit && existing.invoice_purged_at && !existing.invoice_path) $("#invExisting").innerHTML = `<div class="hint">Invoice file was auto-deleted ${fmtShort.format(new Date(existing.invoice_purged_at))}.</div>`;

  // invoice: scanning
  const renderPages = () => {
    $("#pages").innerHTML = pdfFile
      ? `<div class="pdfchip"><button type="button" class="linkbtn" data-openpdf>📄 ${esc(pdfFile.name)}</button> <button type="button" class="x" data-rmpdf>×</button></div>`
      : pages.map((p, i) => `<div class="page"><img src="${p.thumb}" alt="Page ${i + 1}" data-view="${i}"><span class="pg">${i + 1}</span>
          <div class="pagebtns"><button type="button" data-rot="${i}" aria-label="Rotate">⟳</button><button type="button" data-rm="${i}" aria-label="Remove">×</button></div></div>`).join("")
        + (pages.length ? `<div class="btnrow scanview"><button type="button" class="btn ghost sm" data-view="0">👁 View scan</button><button type="button" class="btn ghost sm" data-openpdf>📄 Open PDF</button></div>` : "");
    $("#scanLbl").textContent = pages.length ? "Add page" : "Scan Invoice";
    renderExistingInv();
  };
  $("#pages").onclick = (e) => {
    const rot = e.target.closest("[data-rot]"), rm = e.target.closest("[data-rm]");
    if (e.target.closest("[data-rmpdf]")) { pdfFile = null; renderPages(); return; }
    const vw = e.target.closest("[data-view]");
    if (vw) { viewScan(pages.map((p) => p.canvas), +vw.dataset.view); return; }
    if (e.target.closest("[data-openpdf]")) { openPdf(() => pdfFile || buildPdf(pages.map((p) => p.canvas), "Invoice")); return; }
    if (rot) { const p = pages[+rot.dataset.rot]; p.rot = (p.rot + 1) % 4; p.canvas = rotateCanvas(p.src, p.rot); p.thumb = thumb(p.canvas); renderPages(); }
    if (rm) { pages.splice(+rm.dataset.rm, 1); renderPages(); }
  };
  $("#scanIn").onchange = async (e) => {
    const file = e.target.files[0]; e.target.value = "";
    if (!file) return;
    pdfFile = null;
    const lbl = $("#scanLbl"); lbl.textContent = "Processing…";
    try {
      const src = await scanInvoice(file);
      pages.push({ src, rot: 0, canvas: src, thumb: thumb(src) });
    } catch (err) { toast(err.message, "err"); }
    renderPages();
  };
  $("#pdfIn").multiple = true;
  const addInvoiceFiles = async (files) => {
    if (!files.length) return;
    const pdf = files.find((x) => x.type === "application/pdf" || /\.pdf$/i.test(x.name));
    if (pdf) {
      if (pdf.size > 15 * 1024 * 1024) return toast("PDF is too big (max 15 MB)", "err");
      pages.length = 0; pdfFile = pdf; renderPages(); return;
    }
    pdfFile = null; $("#scanLbl").textContent = "Processing…";      // photos of the invoice (JPG, PNG, HEIC)
    for (const file of files) {
      try { const src = await scanInvoice(file); pages.push({ src, rot: 0, canvas: src, thumb: thumb(src) }); }
      catch (err) { toast(err.message, "err"); }
    }
    renderPages();
  };
  $("#pdfIn").onchange = (e) => { const files = [...e.target.files]; e.target.value = ""; addInvoiceFiles(files); };

  // photos
  const renderPhotos = () => {
    const ex = (edit ? existing.photo_paths || [] : []).filter((p) => !removePhotos.has(p));
    $("#photoGrid").innerHTML =
      ex.map((p) => `<div class="ph" data-path="${esc(p)}"><div class="phload"></div><button type="button" class="x" data-rmex="${esc(p)}">×</button></div>`).join("") +
      photos.map((p, i) => `<div class="ph"><img src="${p.url}" alt=""><button type="button" class="x" data-rmph="${i}">×</button></div>`).join("");
    if (ex.length) loadThumbs($("#photoGrid"));
    const n = ex.length + photos.length, pc = $("#photoCount");
    if (pc) { pc.textContent = `${n}/${PROGI_MIN_PHOTOS} for Progi`; pc.classList.toggle("okc", n >= PROGI_MIN_PHOTOS); }
  };
  $("#photoGrid").onclick = (e) => {
    const a = e.target.closest("[data-rmph]"), b = e.target.closest("[data-rmex]");
    if (a) { URL.revokeObjectURL(photos[+a.dataset.rmph].url); photos.splice(+a.dataset.rmph, 1); renderPhotos(); }
    if (b) { removePhotos.add(b.dataset.rmex); renderPhotos(); }
  };
  const addPhotos = async (files) => {
    for (const file of files) {
      try {
        const blob = await compressPhoto(file);
        photos.push({ blob, url: URL.createObjectURL(blob) });
        renderPhotos();
      } catch (err) { toast(err.message, "err"); }
    }
  };
  $("#camIn").onchange = (e) => { const fs = [...e.target.files]; e.target.value = ""; addPhotos(fs); };
  $("#galIn").onchange = (e) => { const fs = [...e.target.files]; e.target.value = ""; addPhotos(fs); };
  // drag & drop from Finder / desktop / Photos
  const isImg = (f) => /^image\//.test(f.type) || /\.(jpe?g|png|heic|heif|webp)$/i.test(f.name);
  const isPdf = (f) => f.type === "application/pdf" || /\.pdf$/i.test(f.name);
  dropZone($("#photoDrop"), (fs) => {
    const imgs = fs.filter(isImg);
    if (!imgs.length) return toast(fs.some(isPdf) ? "That's a PDF — drop it on Shop Invoice" : "Only photos can go here", "err");
    addPhotos(imgs);
  });
  dropZone($("#invDrop"), (fs) => {
    const ok = fs.filter((f) => isImg(f) || isPdf(f));
    if (!ok.length) return toast("Drop a PDF or a photo of the invoice", "err");
    addInvoiceFiles(ok);
  });
  $$(".dropbox[data-for]").forEach((b) => (b.onclick = () => $("#" + b.dataset.for).click()));
  renderPhotos();

  // save (a draft only needs the file number; the rest can be finished later)
  let asDraft = false, sendAfter = false;
  const sb2 = $("#sendBtn");
  if (sb2) sb2.onclick = () => { sendAfter = true; form.requestSubmit ? form.requestSubmit() : form.onsubmit(new Event("submit")); };
  if ($("#draftBtn")) $("#draftBtn").onclick = () => { asDraft = true; form.requestSubmit ? form.requestSubmit() : form.onsubmit(new Event("submit")); };
  form.onsubmit = async (e) => {
    e.preventDefault();
    const draft = asDraft; asDraft = false;
    const send = sendAfter && !draft; sendAfter = false;
    if (draft) {
      if (!f.vehicle_type) f.vehicle_type = typeFromModel(f.model) || "Car";
      if (!f.make.trim() || !f.model.trim()) { $("#formErr").textContent = "A draft needs at least make and model"; return; }
      if (!f.picked_up_at) f.picked_up_at = localInputValue(new Date());
      if (isOwner() && !f.driver_id) f.driver_id = S.user.id;
      if (f.paid === null) f.paid = false;
    }
    const errs = [];
    if (f.file_number.trim().length < 2) errs.push(["file_number", "File Number is required"]);
    const pickedAt = f.picked_up_at ? new Date(f.picked_up_at) : null;
    if (!pickedAt || isNaN(pickedAt)) errs.push(["picked_up_at", "Enter the pickup date and time"]);
    else if (pickedAt > new Date(Date.now() + 15 * 60000)) errs.push(["picked_up_at", "Pickup time is in the future"]);
    if (f.vin && !VIN_RE.test(f.vin)) errs.push(["vin", "VIN must be 17 characters (or leave it empty)"]);
    if (!f.vehicle_type) errs.push(["vehicle_type", "Pick a vehicle type"]);
    if (f.year && (+f.year < 1950 || +f.year > new Date().getFullYear() + 2)) errs.push(["year", "Year looks wrong"]);
    if (!f.make.trim()) errs.push(["make", "Make is required"]);
    if (!f.model.trim()) errs.push(["model", "Model is required"]);
    if (!f.color) errs.push(["color", "Pick the colour"]);
    if (isOwner() && !f.driver_id) errs.push(["driver_id", "Pick which driver picked it up"]);
    if (f.paid === null) errs.push(["paid", "Was the shop paid? Tap Yes or No"]);
    if (f.paid) {
      if (!(+f.amount > 0)) errs.push(["amount", "Enter the amount paid"]);
      if (!f.payment_type) errs.push(["payment_type", "Pick a payment type"]);
      const hasInv = pages.length || pdfFile || (edit && existing.invoice_path && !removeInvoice);
      if (!hasInv && !edit) errs.push(["scanIn", "Scan the shop invoice"]);
    }
    if (f.card_last4 && !/^\d{4}$/.test(f.card_last4)) errs.push(["card_last4", "Card: exactly 4 digits"]);
    if (f.paid && f.payment_type === "cheque") {
      if (!f.cheque_number.trim()) errs.push(["cheque_number", "Enter the cheque number"]);
      if (!f.cheque_date) errs.push(["cheque_date", "Pick the cheque date"]);
    }
    $$(".bad", form).forEach((x) => x.classList.remove("bad"));
    if (draft) errs.splice(0, errs.length, ...errs.filter(([k]) => ["file_number", "vin", "year", "card_last4"].includes(k)));
    if (errs.length) {
      $("#formErr").textContent = errs.map((x) => x[1]).join(" · ");
      errs.forEach(([k]) => (form.querySelector(`[name="${k}"]`) || form.querySelector(`[data-chips="${k}"]`) || $("#" + k))?.closest(".field")?.classList.add("bad"));
      form.querySelector(".bad")?.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }
    $("#formErr").textContent = "";
    if (send) {
      const nPh = (existing.photo_paths || []).filter((p) => !removePhotos.has(p)).length + photos.length;
      if (nPh < PROGI_MIN_PHOTOS && !confirm(`Only ${nPh} photos (Progi needs ${PROGI_MIN_PHOTOS}). Send anyway?`)) return;
    }
    const btn = send ? $("#sendBtn") : $("#saveBtn"); btn.disabled = true; btn.textContent = send ? "Sending…" : "Saving…";

    const row = {
      file_number: f.file_number.trim().toUpperCase(),
      picked_up_at: new Date(f.picked_up_at).toISOString(),
      vin: f.vin || null,
      drive_type: f.drive_type || null,
      vehicle_type: f.vehicle_type,
      year: f.year ? +f.year : null,
      make: titleMake(f.make),
      color: f.color,
      burned: !!f.burned,
      vehicle_specs: f.vehicle_specs,
      transmission: f.transmission || null,
      transmission_speeds: f.transmission === "Manual" && f.transmission_speeds ? +f.transmission_speeds : null,
      odometer: f.odometer_unreadable || f.odometer === "" ? null : +f.odometer,
      odometer_unit: f.odometer_unit,
      odometer_unreadable: !!f.odometer_unreadable,
      keys_qty: f.keys_qty === "" ? null : +f.keys_qty,
      remote_locking: f.remote_locking === "" ? null : f.remote_locking === true || f.remote_locking === "true",
      wheels_good: f.wheels_good === "" ? null : +f.wheels_good,
      airbags: f.airbags, equipment: f.equipment, broken_parts: f.broken_parts, missing_parts: f.missing_parts,
      missing_other: f.missing_other.trim() || null,
      windows_open: f.windows_open || null,
      model: f.model.trim(),
      shop_name: (() => { const t = f.shop_name.trim().replace(/\s+/g, " "); if (!t) return null; return allShops().find((x) => x.toLowerCase() === t.toLowerCase()) || t; })(),
      paid: !!f.paid,
      amount: f.paid ? Math.round(+f.amount * 100) / 100 : null,
      hst_included: f.paid ? !!f.hst_included : null,
      payment_type: f.paid ? f.payment_type : null,
      card_last4: f.paid && f.payment_type === "credit_card" && f.card_last4 ? f.card_last4 : null,
      cheque_number: f.paid && f.payment_type === "cheque" ? f.cheque_number.trim() : null,
      cheque_date: f.paid && f.payment_type === "cheque" ? f.cheque_date : null,
      extras: f.extras,
      notes: f.notes.trim() || null,
      draft,
      ...(send ? { progi_status: "queued" } : {}),
      ...(isOwner() && f.driver_id ? { driver_id: f.driver_id } : {}),
    };
    if (draft && row.paid && !(row.amount > 0 && row.payment_type)) {   // payment not filled yet
      Object.assign(row, { paid: false, amount: null, hst_included: null, payment_type: null, card_last4: null, cheque_number: null, cheque_date: null });
    }
    if (row.shop_name) localStorage.setItem("mp-shops", JSON.stringify([row.shop_name, ...shops.filter((s) => s !== row.shop_name)].slice(0, 80)));

    try {
      let invoiceBlob = null;
      if (pdfFile) invoiceBlob = pdfFile;
      else if (pages.length) invoiceBlob = await buildPdf(pages.map((p) => p.canvas), row.file_number);
      const invoicePages = pdfFile ? 1 : pages.length;

      if (!edit) {
        // same file number already saved (on this phone or on the server) → never make a second copy
        const fnU = row.file_number;
        let dupMsg = (await outbox.all()).some((i) => (i.row.file_number || "").toUpperCase() === fnU)
          ? `${fnU} is already saved on this phone and still sending — wait, then open it from the list to add photos.` : "";
        if (!dupMsg && navigator.onLine) {
          const { data } = await sb.rpc("file_number_check", { fn: fnU, exclude_id: null });
          if (data?.[0]?.times) dupMsg = `${fnU} already exists — open it from the list and add the photos there.`;
        }
        if (dupMsg && !(isOwner() && confirm(dupMsg + "\n\nSave a second copy anyway?"))) throw new Error("⚠ " + dupMsg);
        const client_id = uuid();
        await outbox.put({
          client_id, uid: S.user.id, folder: row.driver_id || S.user.id, created: Date.now(),
          row: { ...row, client_id, recorded_at: new Date().toISOString(), invoice_pages: invoicePages },
          invoice: invoiceBlob, photos: photos.map((p) => p.blob),
        });
        photos.forEach((p) => URL.revokeObjectURL(p.url));
        toast(navigator.onLine ? "Saved — sending…" : "Saved on phone — will send when online", "ok");
        go(isOwner() ? "dash" : "home");
        syncOutbox();
        return;
      }

      // editing: goes straight to the server
      if (!navigator.onLine) throw new Error("Editing needs internet");
      const folder = `${existing.driver_id}/${existing.client_id}/`;
      if (invoiceBlob) {
        const path = existing.invoice_path || folder + "invoice.pdf";
        const { error } = await sb.storage.from(BUCKET).upload(path, invoiceBlob, { contentType: "application/pdf", upsert: true });
        if (error) throw error;
        row.invoice_path = path; row.invoice_pages = invoicePages;
      } else if (removeInvoice && existing.invoice_path) {
        row.invoice_path = null; row.invoice_pages = null;
      }
      let paths = (existing.photo_paths || []).filter((p) => !removePhotos.has(p));
      for (let i = 0; i < photos.length; i++) {
        const path = folder + `photo-${Date.now().toString(36)}-${i + 1}.jpg`;
        const { error } = await sb.storage.from(BUCKET).upload(path, photos[i].blob, { contentType: "image/jpeg", upsert: true });
        if (error) throw error;
        paths.push(path);
      }
      row.photo_paths = paths;
      const { data, error } = await sb.from("pickups").update(row).eq("id", existing.id).select();
      if (error) throw error;
      if (!data?.length) throw new Error(isOwner() ? "Not saved" : "Can only edit today's pickups");
      if (removePhotos.size && isOwner()) await sb.storage.from(BUCKET).remove([...removePhotos]);
      if (row.invoice_path === null && existing.invoice_path) await sb.storage.from(BUCKET).remove([existing.invoice_path]);
      // already in Progi: put the new invoice there too and take the old one out (owner only)
      const inProgi = existing.progi_status === "submitted" || existing.progi_status === "done";
      if (invoiceBlob && inProgi && isOwner() && !send) {
        toast("Saved ✓ — replacing the invoice in Progi…", "ok");
        try {
          const { data: ss } = await sb.auth.getSession();
          const r = await fetch(SYNC_FN, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + ss.session.access_token },
            body: JSON.stringify({ action: "replaceinvoice", file_number: existing.file_number }) });
          const j = await r.json().catch(() => ({}));
          if (!r.ok || j.error) throw new Error(j.error || "Progi " + r.status);
          toast(`Invoice replaced in Progi ✓${j.removed ? ` (old one removed)` : ""}`, "ok");
        } catch (e2) { toast("Saved in the app, but Progi still has the old invoice: " + e2.message, "err"); }
      } else if (row.invoice_path === null && inProgi) {
        toast("Deleted in the app — Progi still has its copy", "err");
      } else
      toast(send ? "Saved ✓ — sent to the Progi queue" : "Saved ✓", "ok");
      opts.onSaved ? opts.onSaved() : go(isOwner() ? "dash" : "home");
    } catch (err) {
      $("#formErr").textContent = err.message || "Could not save";
      btn.disabled = false; btn.textContent = send ? "📤 Save & send to Progi" : edit ? (canSend ? "💾 Save only" : "Save changes") : "Save Pickup";
    }
  };
}

async function loadThumbs(root) {
  const nodes = $$("[data-path]", root);
  if (!nodes.length) return;
  const { data } = await sb.storage.from(BUCKET).createSignedUrls(nodes.map((n) => n.dataset.path), 3600);
  (data || []).forEach((d, i) => {
    if (!d.signedUrl) return;
    const n = nodes[i];
    const img = document.createElement("img");
    img.src = d.signedUrl; img.alt = "";
    n.querySelector(".phload")?.replaceWith(img);
  });
}

/** Lets files be dragged from the computer onto an element. */
function dropZone(el, onFiles) {
  if (!el) return;
  let depth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
  el.addEventListener("dragenter", (e) => { if (!hasFiles(e)) return; e.preventDefault(); depth++; el.classList.add("dragon"); });
  el.addEventListener("dragover", (e) => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = "copy"; });
  el.addEventListener("dragleave", () => { if (--depth <= 0) { depth = 0; el.classList.remove("dragon"); } });
  el.addEventListener("drop", (e) => {
    e.preventDefault(); e.stopPropagation(); depth = 0; el.classList.remove("dragon");
    const fs = [...(e.dataTransfer?.files || [])];
    if (fs.length) onFiles(fs);
    else toast("Couldn't read that — save the file to the computer first, then drag it from Finder", "err");
  });
}
// a file dropped outside a drop area must not open in the tab (and lose the form)
window.addEventListener("dragover", (e) => { if ([...(e.dataTransfer?.types || [])].includes("Files")) e.preventDefault(); });
window.addEventListener("drop", (e) => { if ([...(e.dataTransfer?.types || [])].includes("Files")) { e.preventDefault(); toast("Drop it on Vehicle Photos or Shop Invoice", "err"); } });

// ─────────────────────────────────────────────────────────────── owner dashboard
const DASH_TABS = [["board", "Progi"], ["drop", "Progi drop-off"], ["cheques", "Cheques"], ["arrivals", "Won cars"], ["webcars", "Website cars"], ["all", "Reports"]];
const OWNER_TABS = ["cheques", "arrivals", "webcars"];
const STATUS_OPTS = {
  all: [["", "Status: all"], ["topick", "To pick up"], ["hold", "On hold in Progi"], ["progi", "Picked up (in Progi)"], ["notsub", "In app – not submitted"], ["queued", "Progi upload queue"], ["submitted", "Submitted to Progi"]],
  picked: [["notsub", "All not submitted"], ["pending", "Not queued yet"], ["queued", "In upload queue"]],
};
/** the progi filter that applies on the current dashboard tab */
const tabProgi = () => S.dashTab === "submitted" ? "submitted" : S.dashTab === "picked" ? (S.filters.pickedProgi || "notsub") : S.filters.progi;
function dashTabsHtml() {
  return `<nav class="subtabs" id="dtabs">${DASH_TABS.filter(([v]) => isOwner() || !OWNER_TABS.includes(v)).map(([v, l]) => `<button data-dt="${v}" class="${S.dashTab === v ? "on" : ""}">${l}<span class="cnt" data-cnt="${v}"></span></button>`).join("")}</nav>`;
}
function wireDashTabs() {
  $$("#dtabs [data-dt]").forEach((b) => (b.onclick = () => {
    const t = b.dataset.dt; if (t === S.dashTab) return;
    S.dashTab = t;
    if ((t === "picked" || t === "submitted") && !S.filters.from && !S.filters.to) S.filters.range = "all";
    renderDash();
  }));
  // counts on the tabs
  (async () => {
    try {
      const [{ count: nPicked }, { count: nSub }] = await Promise.all([
        sb.from("progi_jobs").select("file_number", { count: "exact", head: true }).eq("status", "picked"),
        sb.from("pickups").select("id", { count: "exact", head: true }).eq("progi_status", "submitted"),
      ]);
      await loadJobs();
      const fns = (S.jobs || []).map((j) => j.file_number);
      const { data: done } = fns.length ? await sb.from("pickups").select("file_number").in("file_number", fns) : { data: [] };
      const inApp = new Set((done || []).map((r) => r.file_number));
      const nTo = (S.jobs || []).filter((j) => j.status === "open" && !inApp.has(j.file_number)).length;
      const set = (k, n) => { const el = $(`[data-cnt="${k}"]`); if (el) el.textContent = n == null ? "" : String(n); };
      set("topick", nTo); set("picked", nPicked); set("submitted", nSub);
    } catch { /* counts are optional */ }
  })();
}

const PIX_ST = { pickedUp: ["In yard", "amber"], atAuction: ["At auction", ""], sold: ["Sold", "green"] };
/** owner (Claude runs this): Progi files that are picked up — "6464|261023|P|1|18|Make|Model|VIN;..." */
async function importPicked(str) {
  const st = { P: "pickedUp", A: "atAuction", S: "sold" };
  const rows = String(str).split(";").map((x) => x.trim()).filter(Boolean).map((x) => {
    const [n, d, s, f, yy, make, model, vin] = x.split("|");
    const y = +yy;
    return { file_number: "MT-A" + n, status: "picked", pix_status: st[s] || s, form_done: f === "1",
      picked_date: `20${d.slice(0, 2)}-${d.slice(2, 4)}-${d.slice(4, 6)}`, year: yy === "" ? null : (y > 50 ? 1900 + y : 2000 + y),
      make: make || null, model: model || null, vin: (vin || "").toUpperCase() || null, synced_at: new Date().toISOString() };
  });
  if (!rows.length) throw new Error("Empty list");
  for (let i = 0; i < rows.length; i += 100) {
    const { error } = await sb.from("progi_jobs").upsert(rows.slice(i, i + 100), { onConflict: "file_number" });
    if (error) throw error;
  }
  const keep = new Set(rows.map((r) => r.file_number));
  const { data: old } = await sb.from("progi_jobs").select("file_number").eq("status", "picked");
  const gone = (old || []).map((r) => r.file_number).filter((fn) => !keep.has(fn));
  if (gone.length) await sb.from("progi_jobs").update({ status: "gone" }).in("file_number", gone);
  S.jobs = null;
  return { imported: rows.length, removed: gone.length };
}
/** owner (Claude runs this): "6464:token;..." -> store ticket tokens for picked files and read shop / fees from each towing ticket */
async function enrichPicked(str) {
  const pairs = String(str).split(";").map((x) => x.split(":")).filter(([n, t]) => n && t);
  let done = 0, failed = 0;
  const queue = [...pairs];
  await Promise.all([...Array(5)].map(async () => {
    while (queue.length) {
      const [n, tok] = queue.shift();
      const fn = "MT-A" + n;
      try {
        const patch = { ticket_token: tok };
        const res = await fetch(PIX_TICKET + encodeURIComponent(tok) + "?locale=en");
        if (res.ok) {
          const t = await res.json();
          const tp = ticketPatch(t);
          for (const k of ["shop_name", "shop_address", "shop_city", "shop_phone", "instructions", "est_total", "est_date", "daily_storage", "odometer", "pickup_from"]) if (tp[k] != null) patch[k] = tp[k];
          if (!patch.vin && tp.vin) patch.vin = tp.vin;
        }
        const { error } = await sb.from("progi_jobs").update(patch).eq("file_number", fn).eq("status", "picked");
        if (error) throw error;
        done++;
      } catch { failed++; }
    }
  }));
  return { done, failed };
}
/** owner: the file was completed directly in Progi -> mark it done here (and the app pickup, if any) */
async function markPixDone(fn, btn) {
  if (!confirm(`Mark ${fn} as already submitted in Progi?`)) return false;
  if (btn) btn.disabled = true;
  const { error } = await sb.from("progi_jobs").update({ form_done: true }).eq("file_number", fn);
  if (error) { toast(error.message, "err"); if (btn) btn.disabled = false; return false; }
  await sb.from("pickups").update({ progi_status: "submitted" }).eq("file_number", fn).neq("progi_status", "submitted");
  toast(fn + " marked submitted", "ok");
  return true;
}
/** owner (Claude runs this from ProgiPix): "done:6421,6425|todo:6459,..." -> Progi form status for picked files;
 *  app pickups whose Progi form is done become "submitted" */
async function syncFormDone(str) {
  const part = (k) => ((String(str).match(new RegExp(k + ":([^|]*)")) || [])[1] || "").split(",").map((x) => x.trim()).filter(Boolean).map((n) => "MT-A" + n);
  const done = part("done"), todo = part("todo");
  for (let i = 0; i < done.length; i += 100) await sb.from("progi_jobs").update({ form_done: true, synced_at: new Date().toISOString() }).in("file_number", done.slice(i, i + 100));
  for (let i = 0; i < todo.length; i += 100) await sb.from("progi_jobs").update({ form_done: false, synced_at: new Date().toISOString() }).in("file_number", todo.slice(i, i + 100));
  const { data: fixed } = done.length ? await sb.from("pickups").update({ progi_status: "submitted" }).in("file_number", done).neq("progi_status", "submitted").select("file_number") : { data: [] };
  return { done: done.length, todo: todo.length, appMarkedSubmitted: (fixed || []).map((r) => r.file_number) };
}
async function loadPicked() {
  const [{ data, error }, { data: apps }] = await Promise.all([
    sb.from("progi_jobs").select("file_number, year, make, model, vin, picked_date, pix_status, form_done, synced_at").eq("status", "picked").limit(2000),
    sb.from("pickups").select("id, file_number, color, progi_status, photo_paths, picked_up_at, draft").limit(2000),
  ]);
  if (error) throw error;
  const byFile = new Map((apps || []).map((a) => [a.file_number, a]));
  return (data || []).map((r) => ({ ...r, app: byFile.get(r.file_number) || null }));
}
/** driver view of a yard car: "need" = no photos yet, "taken" = photos started / sent; finished files are hidden */
const yardDone = (r) => r.form_done || r.app?.progi_status === "submitted" || r.pix_status !== "pickedUp";
const yardStage = (r) => (r.app?.photo_paths?.length ? "taken" : "need");
async function renderYardDriver(wrap) {
  const pf = (S.yardF ||= { stage: "need", q: "" });
  wrap.innerHTML = `
    <section class="card filters">
      <div class="seg" id="ySeg">${[["need", "📷 Need photos"], ["taken", "✓ Photos taken"], ["", "All"]].map(([v, l]) => `<button data-v="${v}">${l} <span class="cnt" data-c="${v}"></span></button>`).join("")}</div>
      <input id="pQ" type="search" placeholder="Search: file #, car, VIN…">
    </section>
    <p class="muted small tabnote">Cars in the yard that still need work. Tap a car to take photos — <b>Save draft</b> to finish later, <b>Done — send to Progi</b> when finished.</p>
    <div id="pList"><div class="muted">Loading…</div></div>`;
  $("#pQ").value = pf.q;
  let all = [];
  try { all = (await loadPicked()).filter((r) => !yardDone(r)); } catch (e) { $("#pList").innerHTML = `<div class="empty">Couldn't load: ${esc(e.message)}</div>`; return; }
  const draw = () => {
    $$("#ySeg button").forEach((b) => b.classList.toggle("on", b.dataset.v === pf.stage));
    $$("#ySeg [data-c]").forEach((c) => (c.textContent = c.dataset.c ? all.filter((r) => yardStage(r) === c.dataset.c).length : all.length));
    const words = normSearch(pf.q);
    const rows = all.filter((r) => (!pf.stage || yardStage(r) === pf.stage)
      && (!words.length || words.every((w) => [r.file_number, r.year, r.make, r.model, r.vin, r.app?.color].join(" ").toLowerCase().replace(/[^a-z0-9]/g, "").includes(w))))
      .sort((a, b) => String(b.picked_date || "").localeCompare(String(a.picked_date || "")));
    S.pickedRows = rows;
    $("#pList").innerHTML = rows.length ? `
      <table class="tbl">
        <thead><tr><th>File #</th><th>Vehicle</th><th>VIN</th><th>Picked up</th><th>Photos</th></tr></thead>
        <tbody>${rows.map((r) => `<tr ${r.app ? `data-open="${r.app.id}"` : `data-new="${esc(r.file_number)}"`}>
          <td class="mono fileno"><b>${esc(r.file_number)}</b></td>
          <td>${esc([r.year, r.make, r.model].filter(Boolean).join(" "))}${r.app?.color ? `<small class="muted block">${esc(r.app.color)}</small>` : ""}</td>
          <td class="mono small">${esc(r.vin || "—")}</td>
          <td class="nowrap"><b>${esc(r.picked_date || "—")}</b></td>
          <td class="nowrap">${!r.app ? `<button class="mini">📷 Start →</button>`
            : r.app.progi_status === "queued" ? `<span class="pill green">Sent</span> 📷${r.app.photo_paths?.length || 0}`
            : `${r.app.photo_paths?.length ? `<span class="pill amber">Draft</span> 📷${r.app.photo_paths.length}` : `<button class="mini">📷 Continue →</button>`}`}</td>
        </tr>`).join("")}</tbody>
      </table>
      <p class="listtotal"><b>${rows.length}</b> car${rows.length === 1 ? "" : "s"}</p>`
      : `<div class="empty">${pf.stage === "need" ? "Nothing left to photograph 👍" : "Nothing here."}</div>`;
    $$("#pList [data-open]").forEach((tr) => (tr.onclick = () => go("detail", tr.dataset.open)));
    $$("#pList [data-new]").forEach((tr) => (tr.onclick = () => go("form", tr.dataset.new)));
  };
  draw();
  $$("#ySeg button").forEach((b) => (b.onclick = () => { pf.stage = b.dataset.v; draw(); }));
  let t; $("#pQ").oninput = (e) => { clearTimeout(t); t = setTimeout(() => { pf.q = e.target.value.trim(); draw(); }, 200); };
}
async function renderPickedTab(wrap) {
  if (!isOwner()) return renderYardDriver(wrap);
  const pf = (S.pickedF ||= { st: isOwner() ? "" : "pickedUp", form: "", q: "", from: "", to: "", sort: "picked_date", asc: false });
  wrap.innerHTML = `
    <section class="card filters">
      <div class="frow">
        <select id="pSt"><option value="">All picked up</option><option value="pickedUp">In yard (not sold)</option><option value="atAuction">At auction</option><option value="sold">Sold</option></select>
        <select id="pForm"><option value="">Progi form: any</option><option value="todo">Form not completed</option><option value="done">Form completed</option></select>
        <label class="inl">From <input type="date" id="pFrom"></label><label class="inl">To <input type="date" id="pTo"></label>
        <input id="pQ" type="search" placeholder="Search: file #, car, VIN…">
        <button class="btn" id="copyBtn">📋 Copy list</button><button class="btn ghost" id="printBtn">🖨 Print list</button>
      </div>
    </section>
    <p class="muted small tabnote">Every car that has a pickup date in Progi (in the yard, at auction or sold). <b>Copy list</b> gives file #, car, VIN and pickup date — ready to paste in a text to a driver.</p>
    <div id="pList"><div class="muted">Loading…</div></div>`;
  $("#pSt").value = pf.st; $("#pForm").value = pf.form; $("#pQ").value = pf.q; $("#pFrom").value = pf.from; $("#pTo").value = pf.to;
  let all = [];
  try { all = await loadPicked(); } catch (e) { $("#pList").innerHTML = `<div class="empty">Couldn't load: ${esc(e.message)}</div>`; return; }
  const draw = () => {
    const words = normSearch(pf.q);
    let rows = all.filter((r) => (!pf.st || r.pix_status === pf.st) && (!pf.form || (pf.form === "done") === !!r.form_done)
      && (!pf.from || r.picked_date >= pf.from) && (!pf.to || r.picked_date <= pf.to)
      && (!words.length || words.every((w) => [r.file_number, r.year, r.make, r.model, r.vin, r.app?.color].join(" ").toLowerCase().replace(/[^a-z0-9]/g, "").includes(w))));
    const k = pf.sort, dir = pf.asc ? 1 : -1;
    rows.sort((a, b) => (String(a[k] ?? "").localeCompare(String(b[k] ?? ""), undefined, { numeric: true })) * dir);
    S.pickedRows = rows;
    const th = (key, label) => `<th class="sortable ${pf.sort === key ? "on" : ""}" data-psort="${key}">${label} <span class="arrow">${pf.sort === key ? (pf.asc ? "▲" : "▼") : "↕"}</span></th>`;
    const synced = all.reduce((m, r) => (r.synced_at > m ? r.synced_at : m), "");
    $("#pList").innerHTML = rows.length ? `
      <table class="tbl">
        <thead><tr>${th("file_number", "File #")}<th>Vehicle</th><th>VIN</th>${th("picked_date", "Picked up")}${th("pix_status", "In Progi")}<th>Progi form</th><th>In app</th></tr></thead>
        <tbody>${rows.map((r) => { const [lbl, cls] = PIX_ST[r.pix_status] || [r.pix_status || "—", ""]; return `<tr ${r.app ? `data-open="${r.app.id}"` : `data-new="${esc(r.file_number)}"`} title="${r.app ? "Open" : "Tap to start: photos, invoice, condition"}">
          <td class="mono fileno"><b>${esc(r.file_number)}</b></td>
          <td>${esc([r.year, r.make, r.model].filter(Boolean).join(" "))}${r.app?.color ? `<small class="muted block">${esc(r.app.color)}</small>` : ""}</td>
          <td class="mono small">${esc(r.vin || "—")}</td>
          <td class="nowrap"><b>${esc(r.picked_date || "—")}</b></td>
          <td><span class="pill ${cls}">${esc(lbl)}</span></td>
          <td class="acts">${r.form_done ? `<span class="muted">✓ done</span>` : `<span class="latec">To complete</span>${isOwner() ? ` <button class="mini ghost" data-pixdone="${esc(r.file_number)}" title="Already submitted directly in Progi">✓ Submitted</button>` : ""}`}</td>
          <td class="nowrap">${r.app ? `${r.app.draft ? `<span class="pill red">Draft</span> ` : r.app.progi_status === "submitted" ? "✓ " : r.app.progi_status === "queued" ? "📤 " : ""}${r.app.photo_paths?.length ? "📷" + r.app.photo_paths.length : ""}` : `<button class="mini">Start →</button>`}</td>
        </tr>`; }).join("")}</tbody>
      </table>
      <p class="listtotal"><b>${rows.length}</b> car${rows.length > 1 ? "s" : ""}${rows.length !== all.length ? ` of ${all.length}` : ""} · ${Object.entries(PIX_ST).map(([v, [l]]) => `${l} ${rows.filter((r) => r.pix_status === v).length}`).join(" · ")}${synced ? ` <span class="muted">· Progi info as of ${esc(dayKey(synced))}</span>` : ""}</p>`
      : `<div class="empty">${all.length ? "Nothing matches." : "No picked-up list yet — ask Claude: “update the Progi list”."}</div>`;
    $$("[data-psort]").forEach((h) => (h.onclick = () => { const k2 = h.dataset.psort; if (pf.sort === k2) pf.asc = !pf.asc; else { pf.sort = k2; pf.asc = k2 === "file_number"; } draw(); }));
    $$("#pList [data-open]").forEach((tr) => (tr.onclick = () => go("detail", tr.dataset.open)));
    $$("#pList [data-pixdone]").forEach((b) => (b.onclick = async (e) => {
      e.stopPropagation();
      if (await markPixDone(b.dataset.pixdone, b)) { const r = all.find((x) => x.file_number === b.dataset.pixdone); if (r) r.form_done = true; draw(); }
    }));
    $$("#pList [data-new]").forEach((tr) => (tr.onclick = (e) => { if (!e.target.closest("[data-pixdone]")) go("form", tr.dataset.new); }));
  };
  draw();
  $("#pSt").onchange = (e) => { pf.st = e.target.value; draw(); };
  $("#pForm").onchange = (e) => { pf.form = e.target.value; draw(); };
  $("#pFrom").onchange = (e) => { pf.from = e.target.value; draw(); };
  $("#pTo").onchange = (e) => { pf.to = e.target.value; draw(); };
  let t; $("#pQ").oninput = (e) => { clearTimeout(t); t = setTimeout(() => { pf.q = e.target.value.trim(); draw(); }, 200); };
  $("#copyBtn").onclick = copyPickedList; $("#printBtn").onclick = printPickedList;
}

async function renderDash() {
  if (S.dashTab === "drop") return renderDrop();
  if (S.dashTab === "arrivals") return isOwner() ? renderArrivals() : (S.dashTab = "board", renderBoard());
  if (S.dashTab === "cheques") return isOwner() ? renderCheques() : (S.dashTab = "board", renderBoard());
  if (S.dashTab === "webcars") return isOwner() ? renderWebCars() : (S.dashTab = "board", renderBoard());
  if (S.dashTab === "board" || !DASH_TABS.some(([v]) => v === S.dashTab)) { S.dashTab = "board"; return renderBoard(); }
  if (S.dashTab === "picked") {
    shell(`${dashTabsHtml()}<div id="pickedWrap"></div>`, { title: "Dashboard" });
    wireDashTabs();
    return renderPickedTab($("#pickedWrap"));
  }
  if (S.dashTab === "topick") {
    shell(`${dashTabsHtml()}<div id="jobsWrap"></div>`, { title: "Dashboard" });
    wireDashTabs();
    return renderJobs($("#jobsWrap"));
  }
  const tab = S.dashTab, opts = STATUS_OPTS[tab];
  shell(`${dashTabsHtml()}
    <section class="stats" id="stats">${["Today", "Last 7 days", "Paid today", "Not in Progi yet"].map((l) => `<div class="stat"><small>${l}</small><b>–</b></div>`).join("")}</section>
    <div id="alerts"></div>
    <section class="card filters">
      <div class="rangerow">
        <div class="seg" id="range">${[["0", "Today"], ["7", "7 days"], ["30", "30 days"], ["all", "All"]].map(([v, l]) => `<button data-v="${v}">${l}</button>`).join("")}</div>
        <div class="daterange"><label>From <input type="date" id="fFrom"></label><label>To <input type="date" id="fTo"></label>
          <button class="btn ghost sm" id="fClearDates" hidden>Clear dates</button></div>
      </div>
      <div class="frow">
        <select id="fDriver"><option value="">All drivers</option></select>
        <select id="fPay"><option value="">Any payment</option><option value="none">No payment</option>${PAY_TYPES.map(([v, l]) => `<option value="${v}">${l}</option>`).join("")}</select>
        ${opts ? `<select id="fProgi">${opts.map(([v, l]) => `<option value="${v}">${l}</option>`).join("")}</select>` : ""}
        <input id="fQ" type="search" placeholder="Search: CR-V, 2018 Civic, 6458, VIN, shop, colour…">
        ${tab === "submitted" || tab === "all" ? `<button class="btn" id="copyBtn">📋 Copy list</button><button class="btn ghost" id="printBtn">🖨 Print list</button>` : ""}
        <button class="btn ghost" id="csvBtn">Export CSV</button>
      </div>
    </section>
    <div id="list"><div class="muted">Loading…</div></div>`, { title: "Dashboard" });
  wireDashTabs();

  const fl = S.filters;
  const custom = () => !!(fl.from || fl.to);
  const setSeg = () => {
    $$("#range button").forEach((b) => b.classList.toggle("on", !custom() && b.dataset.v === fl.range));
    $("#fFrom").value = fl.from; $("#fTo").value = fl.to; $("#fClearDates").hidden = !custom();
  };
  setSeg();
  $("#range").onclick = (e) => { const b = e.target.closest("button"); if (!b) return; fl.range = b.dataset.v; fl.from = fl.to = ""; setSeg(); loadList(); };
  $("#fFrom").onchange = (e) => { fl.from = e.target.value; setSeg(); loadList(); };
  $("#fTo").onchange = (e) => { fl.to = e.target.value; setSeg(); loadList(); };
  $("#fClearDates").onclick = () => { fl.from = fl.to = ""; setSeg(); loadList(); };
  $("#fPay").value = fl.pay; $("#fQ").value = fl.q;
  if ($("#fProgi")) $("#fProgi").value = tab === "picked" ? fl.pickedProgi : fl.progi;
  $("#fDriver").onchange = (e) => { fl.driver = e.target.value; loadList(); };
  $("#fPay").onchange = (e) => { fl.pay = e.target.value; loadList(); };
  if ($("#fProgi")) $("#fProgi").onchange = (e) => { if (tab === "picked") fl.pickedProgi = e.target.value; else fl.progi = e.target.value; loadList(); };
  if ($("#copyBtn")) $("#copyBtn").onclick = copyPickedList;
  if ($("#printBtn")) $("#printBtn").onclick = printPickedList;
  let t; $("#fQ").oninput = (e) => { clearTimeout(t); t = setTimeout(() => { fl.q = e.target.value.trim(); loadList(); }, 300); };
  $("#csvBtn").onclick = exportCsv;

  await loadDrivers();
  $("#fDriver").innerHTML = `<option value="">All drivers</option>` + S.drivers.map((d) => `<option value="${d.id}">${esc(d.full_name)}${d.active ? "" : " (off)"}</option>`).join("");
  $("#fDriver").value = fl.driver;
  loadDash();
  dailyCleanup();
}

// ─────────────────────────────────────────────────────────────── Progi drop-off files (CZ-A…, P2-A…, PZ-A…, HW-A…)
// We tow these from a shop to a recycler. No photos — only pickup date, drop-off date, payment + the shop invoice.
const DSTAGES = [
  ["all", "All files", "st-grey", "Every open drop-off file"],
  ["topick", "To pick up", "st-amber", "Waiting for us to pick up and deliver"],
  ["record", "Dates & invoice", "st-red", "Delivered — enter pickup/drop-off date, payment and the shop invoice"],
  ["send", "Sending → Progi", "st-purple", "In the queue: the server uploads the shop invoice + makes our QuickBooks invoice (MCZ…) and uploads it as Flat rate"],
  ["qb", "QuickBooks invoice", "st-blue", "Older files: our flat-rate invoice is not in Progi yet — tap Send to Progi and the server does it"],
  ["done", "Done", "st-green", "Both invoices are in Progi"],
];
const DSTAGE = Object.fromEntries(DSTAGES.map(([k, l, c]) => [k, { label: l, cls: c }]));
const RECYCLER = (n) => /carz/i.test(n || "") ? "Carz" : /pic n save/i.test(n || "") ? "Pic N Save" : /plazek/i.test(n || "") ? "Plazek" : /hollywood/i.test(n || "") ? "Hollywood North" : (n || "");
function dropStage(d) {
  const old = d.call_date && d.call_date < dayKey(new Date(Date.now() - 45 * 864e5));
  if (d.progi_flat_docs > 0 || d.qb_status === "done") return "done";
  if (!d.dropped_off_on && d.progi_status !== "Delivered") return "topick";
  const missing = !d.picked_up_on || !d.dropped_off_on || d.paid == null || (d.paid && (!d.invoice_path || !(+d.amount > 0)));
  if (missing) return old && !d.picked_up_on ? "done" : "record";          // old history from before the app: don't nag
  if (d.app_status === "queued") return "send";
  if (d.paid && d.progi_invoice_docs === 0 && d.app_status !== "done") return "send";
  return "qb";
}
function dropMissing(d) {
  const m = [];
  if (!d.picked_up_on) m.push("pickup date");
  if (!d.dropped_off_on) m.push("drop-off date");
  if (d.paid == null) m.push("payment");
  else if (d.paid && !(+d.amount > 0)) m.push("amount");
  if (d.paid && !d.invoice_path) m.push("invoice");
  return m;
}
function dropCard(d) {
  const st = DSTAGE[d.stage];
  const veh = [d.year, d.make, d.model].filter(Boolean).join(" ");
  const chips = [`<span class="schip ${st.cls}">${esc(st.label)}</span>`, `<span class="schip st-soft">→ ${esc(RECYCLER(d.recycler))}</span>`, kmChip(d.distance_km, d.dist_addr)];
  if (d.stage === "send" && d.app_status === "queued" && !d.progi_note) chips.push(`<span class="schip st-purple">📤 In queue</span>`);
  const note = d.stage === "done" ? "" : d.progi_note ? `<div class="fline missing">${esc(d.progi_note)}</div>`
    : d.app_status === "queued" ? `<div class="fline muted">⏳ Being sent to Progi automatically…</div>` : "";
  const today = dayKey(new Date());
  if (d.stage === "topick" && d.due_date) chips.push(`<span class="schip ${d.due_date < today ? "st-red" : "st-soft"}">${d.due_date < today ? "Late · " : ""}Due ${esc(d.due_date)}</span>`);
  const addr = [d.pickup_address, d.pickup_city].filter(Boolean).join(", ");
  const miss = d.stage === "record" ? dropMissing(d) : [];
  const dates = d.picked_up_on || d.dropped_off_on
    ? `Picked up <b>${esc(d.picked_up_on || "—")}</b> · Dropped off <b>${esc(d.dropped_off_on || "—")}</b>` : d.progi_pickup_date && d.stage !== "topick" ? `Progi pickup ${esc(d.progi_pickup_date)}` : "";
  const pay = d.paid ? `<b>${money(d.amount)}</b> ${esc(PAY_LABEL[d.payment_type] || "")}${d.invoice_path ? " · 🧾 invoice" : ""}` : d.paid === false ? "no payment" : "";
  return `<article class="fcard ${st.cls}">
    <div class="fhead"><b class="mono">${esc(d.file_number)}</b><span class="fveh">${esc(veh || "—")}</span></div>
    <div class="fchips">${chips.join("")}</div>
    <div class="fline">${d.pickup_name ? `<b>${esc(d.pickup_name)}</b>` : ""}${addr ? ` · <a href="https://maps.google.com/?q=${encodeURIComponent(addr)}" target="_blank" rel="noopener">${esc(addr)}</a>` : ""}</div>
    ${d.stage === "topick" && d.pickup_phone ? `<div class="fline muted"><a href="tel:${esc(String(d.pickup_phone).replace(/[^\d+]/g, ""))}">${esc(fmtPhone(d.pickup_phone))}</a></div>` : ""}
    ${dates || pay ? `<div class="fline">${[dates, pay].filter(Boolean).join(" · ")}</div>` : ""}
    ${miss.length ? `<div class="fline missing">Missing: ${miss.map(esc).join(" · ")}</div>` : ""}
    ${d.stage === "qb" ? `<div class="fline muted">Shop invoice ${d.progi_invoice_docs ? "✓ in Progi" : d.paid === false ? "not needed" : "—"} · Flat-rate invoice ✗</div>` : ""}
    ${note}
    ${isManager() && d.driver_id ? `<div class="fline muted">👤 ${esc(driverName(d.driver_id))}</div>` : ""}
    ${d.stage === "done" && d.qbo_doc ? `<div class="fline muted">QuickBooks ${esc(d.qbo_doc)} ✓ · Flat rate in Progi ✓</div>` : ""}
    <div class="facts">${d.ticket_token ? `<button class="btn ghost sm" data-dsheet="${esc(d.file_number)}">📄 Pickup sheet</button>` : ""}
      ${["qb", "send"].includes(d.stage) && isOwner() && (d.app_status !== "queued" || d.progi_note) ? `<button class="btn primary sm" data-dsend="${d.id}">📤 Send to Progi</button>` : ""}
      ${d.stage === "qb" && isOwner() ? `<button class="btn ghost sm" data-dqb="${d.id}">✓ Already done</button>` : ""}
      <button class="btn ${["topick", "record"].includes(d.stage) ? "primary" : "ghost"} sm" data-dopen="${d.id}">${d.stage === "topick" ? "Record pickup →" : d.stage === "record" ? "Enter dates & invoice →" : "Open"}</button></div>
  </article>`;
}
// ─────────────────────────────────────────────────────────────── Cheques (owner): pickups that need a cheque → QuickBooks cheque → PrintBoss
const CHQ_BANK = "RBC 06032-1101112";
const torontoDay = (d = new Date()) => d.toLocaleDateString("en-CA", { timeZone: "America/Toronto" });
async function qboSelect(sel) {
  const { data } = await sb.auth.getSession();
  const r = await fetch(SUPABASE_URL.replace(/\/$/, "") + "/functions/v1/qbo-auth", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + data.session.access_token }, body: JSON.stringify({ query: sel }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error("QuickBooks: " + (j.error || j.Fault?.Error?.[0]?.Message || r.status));
  return j.QueryResponse || {};
}
/** payee written in Progi's notes ("CHEQUE TO …", "Provide a cheque to …"), else null */
function chequePayee(notes) {
  const m = String(notes || "").match(/che(?:que|ck)s?\s+(?:payable\s+)?to\s*[:\-]?\s*([^\n\/]+)/i);
  if (!m) return null;
  return m[1].replace(/\(.*?\)/g, " ").replace(/\*+/g, " ").replace(/\b(very important|exactly that way|confirm(ed)? by.*)$/i, "").replace(/\s+/g, " ").trim().replace(/[.,;:\-]+$/, "").toUpperCase() || null;
}
async function renderCheques() {
  shell(`${dashTabsHtml()}
    <div class="board">
      <div class="syncbar"><div class="syncinfo">Open pickups that need a payment to the shop. Pick the date, check the payee, type the cheque number, press <b>Create cheque</b>.</div>
        <button class="btn ghost sm" id="chqRefresh">↻ Refresh</button></div>
      <div id="chqList" class="stack"><div class="muted">Loading — reading Progi tickets and QuickBooks…</div></div>
    </div>`, { title: "Cheques" });
  wireDashTabs();
  const today = torontoDay(), tomorrow = torontoDay(new Date(Date.now() + 864e5));
  const money = (n) => "$" + Number(n || 0).toLocaleString("en-CA", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  let rows = [];
  const draw = () => {
    if (!rows.length) { $("#chqList").innerHTML = `<div class="empty">No open pickups with a payment to the shop.</div>`; return; }
    $("#chqList").innerHTML = rows.map((c, i) => {
      const fees = c.fees.length ? c.fees : [{ date: c.est_date || today, total: c.est_total }];
      const pick = fees.find((f) => f.date === today) || fees[0];
      const done = c.pay;
      const nice = (d) => d ? new Date(d + "T12:00:00").toLocaleDateString("en-CA", { weekday: "short", month: "short", day: "numeric" }) : "?";
      const tag = c.overdue ? `<span class="schip st-red">⚠ Overdue — was due ${esc(nice(c.due_date))}</span>`
        : c.due_date === today ? `<span class="schip st-red">📅 Last day: today (${esc(nice(c.due_date))})</span>`
        : c.due_date === tomorrow ? `<span class="schip st-amber">📅 Pick up by tomorrow (${esc(nice(c.due_date))})</span>`
        : `<span class="schip">📅 Pick up by ${esc(nice(c.due_date))}</span>`;
      const fT = fees.find((f) => f.date === today), fN = fees.find((f) => f.date === tomorrow);
      const up = fT && fN && fN.total > fT.total + 0.005 ? `<div class="fline small muted">💲 Today ${money(fT.total)} → tomorrow ${money(fN.total)} (storage adds up daily). Pick the date the driver will pick it up.</div>` : "";
      return `<article class="fcard chq${done ? " chqdone" : ""}" data-i="${i}">
        <div class="fhead"><b class="mono">${esc(c.file_number)}</b><span class="fveh">${esc([c.year, c.make, c.model].filter(Boolean).join(" "))}</span></div>
        <div class="fline">${tag} <span class="muted">${esc(c.shop_name || "")} · ${esc(c.shop_city || "")}</span></div>
        ${c.drop ? `<div class="fline small"><span class="schip">🚚 Drop-off</span>${c.was ? ` <span class="muted">was pickup ${esc(c.was)} — cheque uses the new number</span>` : ""}</div>` : ""}
        ${done ? "" : up}
        ${c.payeeNote ? "" : `<div class="fline note warnbox small">No "cheque to …" in Progi's notes — maybe card/other. Check before making a cheque.</div>`}
        ${c.extra ? `<div class="fline note warnbox small">💲 Notes mention a $ amount — Claude checks for an extra invoice to Progi (OAF / dry run / wait time).</div>` : ""}
        <details class="fline small"><summary class="muted">Progi notes</summary><pre class="chqnotes">${esc(c.instructions || "—")}</pre></details>
        ${done ? `<div class="fline syncres ok">✓ Cheque in QuickBooks${c.pay.DocNumber ? " #" + esc(c.pay.DocNumber) : ""} · ${money(c.pay.TotalAmt)} to ${esc(c.pay.VendorRef?.name || "")} · ${c.pay.CheckPayment?.PrintStatus === "PrintComplete" ? "printed" : "⏳ waiting for PrintBoss"}</div>`
        : c.bill ? `<div class="fline note warnbox small">A bill ${esc(c.bill.DocNumber)} (${money(c.bill.TotalAmt)}) is already in QuickBooks without a cheque — tell Claude.</div>`
        : `<div class="chqform">
            <label class="field"><span>Pickup date / amount</span><select data-k="fee">${fees.map((f) => `<option value="${esc(f.date)}|${f.total}" ${f === pick ? "selected" : ""}>${esc(f.date)} — ${money(f.total)}</option>`).join("")}</select></label>
            <label class="field"><span>Pay to (exactly as on the cheque)</span><input data-k="payee" value="${esc(c.payeeNote || c.shop_name || "")}"></label>
            <label class="field"><span>Cheque number</span><input data-k="num" inputmode="numeric" placeholder="e.g. 10567"></label>
            <button class="btn primary" data-make="${i}">Create cheque</button>
          </div>`}
      </article>`;
    }).join("");
    $$("#chqList [data-make]").forEach((b) => (b.onclick = async () => {
      const c = rows[+b.dataset.make], card = b.closest("article");
      const [date, amt] = card.querySelector("[data-k=fee]").value.split("|");
      const payee = card.querySelector("[data-k=payee]").value.trim().replace(/\s+/g, " ");
      const num = card.querySelector("[data-k=num]").value.trim();
      if (!payee) return toast("Type who the cheque is to", "err");
      if (!/^\d{4,6}$/.test(num)) return toast("Type the cheque number", "err");
      if (!confirm(`Cheque #${num}\n${payee}\n${money(amt)} (pickup ${date})\nFile ${c.file_number}\n\nCreate it in QuickBooks?`)) return;
      b.disabled = true; b.textContent = "Creating…";
      try {
        const j = await arrivalsCall({ action: "shopbill", file_number: c.file_number, shop: payee, date: today, amount: Number(amt), pay_from: CHQ_BANK, print: true });
        card.querySelector(".chqform").outerHTML = `<div class="fline syncres ok">✓ ${j.made ? "Cheque created" : "Already in QuickBooks"} · ${money(j.total)} to ${esc(j.vendor || payee)}</div>
          <div class="fline note small"><b>PrintBoss:</b> set the next cheque number to <b>${esc(num)}</b> → <b>Import</b> → <b>Generate</b> → <b>Print</b>. (Or tell Claude “print ${esc(num)}” and he does it and e-mails the PDF.)</div>`;
        toast("Cheque created ✓", "ok");
      } catch (e) { b.disabled = false; b.textContent = "Create cheque"; toast(e.message, "err"); }
    }));
  };
  const load = async () => {
    $("#chqList").innerHTML = `<div class="muted">Loading — reading Progi tickets and QuickBooks…</div>`;
    const { data, error } = await sb.from("progi_jobs").select("file_number,vin,ticket_token,status,due_date,year,make,model,shop_name,shop_city,instructions,est_total,est_date")
      .in("status", ["open", "hold"]).gt("est_total", 0).order("due_date").limit(200);
    if (error) { $("#chqList").innerHTML = `<div class="empty">Couldn't load: ${esc(error.message)}</div>`; return; }
    // drop-offs too; a pickup that Progi turned into a drop-off (same VIN) is shown — and paid — under the NEW drop-off number
    const { data: drops } = await sb.from("dropoffs").select("file_number,vin,ticket_token,app_status,due_date,year,make,model,pickup_name,pickup_city,instructions").neq("app_status", "done").not("progi_status", "in", "(Delivered,Cancelled,Canceled)").limit(300);
    const dropRows = (drops || []).filter((d) => d.ticket_token && !/insured/i.test(d.pickup_name || "")).map((d) => ({ file_number: d.file_number, vin: d.vin, ticket_token: d.ticket_token, due_date: d.due_date,
      year: d.year, make: d.make, model: d.model, shop_name: d.pickup_name, shop_city: d.pickup_city, instructions: d.instructions, est_total: null, est_date: null, drop: true }));
    const vins = [...new Set(dropRows.map((d) => String(d.vin || "").toUpperCase()).filter(Boolean))];
    if (vins.length) {
      const { data: old } = await sb.from("progi_jobs").select("file_number,vin").in("vin", vins);
      for (const d of dropRows) { const o = (old || []).find((j) => String(j.vin || "").toUpperCase() === String(d.vin || "").toUpperCase() && j.file_number !== d.file_number); if (o) d.was = o.file_number; }
    }
    const dropVins = new Set(vins);
    rows = (data || []).filter((j) => !/insured/i.test(j.shop_name || "") && !dropVins.has(String(j.vin || "").toUpperCase())).concat(dropRows);
    const tomorrow = torontoDay(new Date(Date.now() + 864e5));
    await Promise.all(rows.map(async (c) => {
      c.payeeNote = chequePayee(c.instructions);
      c.extra = /\$\s*\d|\d\s*\$/.test(c.instructions || "");
      c.fees = [];
      try {
        const t = await (await fetch(`https://tracking.pix.api.progi.com/towing-tickets/token/${c.ticket_token}?locale=en`)).json();
        c.fees = (t?.fees?.projectedFees || []).map((f) => ({ date: String(f.date).slice(0, 10), total: Number(f.total) })).filter((f) => f.total > 0 && f.date >= today);
      } catch {}
      const fT = c.fees.find((f) => f.date === today), fN = c.fees.find((f) => f.date === tomorrow);
      c.overdue = !!c.due_date && c.due_date < today;
      c.lastDay = c.due_date === today || (!!fT && !!fN && fN.total > fT.total + 0.005);
    }));
    rows = rows.filter((c) => c.fees.length || Number(c.est_total) > 0 || c.was);      // drop-offs with nothing to pay to the shop are left out
    try {
      const files = rows.flatMap((c) => [c.file_number, c.was].filter(Boolean)).map((f) => `'${f}'`).join(",");
      if (files) {
        let bills = (await qboSelect(`select Id, DocNumber, TotalAmt, Balance from Bill where DocNumber in (${files})`)).Bill || [];
        let moved = 0;
        for (const c of rows.filter((c) => c.was && bills.some((b) => b.DocNumber === c.was) && !bills.some((b) => b.DocNumber === c.file_number))) {
          try { await arrivalsCall({ action: "billrename", from: c.was, to: c.file_number }); moved++; toast(`Bill + cheque moved ${c.was} → ${c.file_number}`, "ok"); }
          catch (e) { toast(`${c.was} → ${c.file_number}: ${e.message}`, "err"); }
        }
        if (moved) bills = (await qboSelect(`select Id, DocNumber, TotalAmt, Balance from Bill where DocNumber in (${files})`)).Bill || [];
        const since = torontoDay(new Date(Date.now() - 60 * 864e5));
        const pays = (await qboSelect(`select * from BillPayment where TxnDate >= '${since}' maxresults 1000`)).BillPayment || [];
        for (const c of rows) {
          c.bill = bills.find((b) => b.DocNumber === c.file_number) || null;
          c.pay = c.bill ? pays.find((p) => (p.Line || []).some((l) => (l.LinkedTxn || []).some((x) => x.TxnId === c.bill.Id))) || null : null;
        }
      }
    } catch (e) { toast(e.message, "err"); }
    const rank = (c) => (c.pay ? 3 : c.overdue ? 0 : c.due_date === today ? 1 : 2);
    rows.sort((a, b) => rank(a) - rank(b) || String(a.due_date).localeCompare(String(b.due_date)));
    draw();
  };
  $("#chqRefresh").onclick = load;
  await load();
}
// ─────────────────────────────────────────────────────────────── New arrivals (owner): cars won on Progi's bid site → matthewsautorecycling.com
/** a Progi website car whose appraisal details (options / damage / title brand) were never read — needs the ⭐ bookmark run */
const wcDetailsMissing = (r) => !!r && r.source !== "manual" && (!(r.options || []).length && !(r.manual_overrides || {}).options || !(r.progi_data || {}).details_checked);
async function arrivalsCall(body) {
  const { data } = await sb.auth.getSession();
  const r = await fetch(SYNC_FN, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + data.session.access_token }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(j.error || "Server " + r.status);
  return j;
}
function arrivalCardHtml(c, live) {
  const ttl = [c.year, c.make, c.model, c.trim].filter(Boolean).join(" ");
  const rows = [["Stock #", c.stock], ["Engine", c.engine], ["Odometer", c.odometer_km ? Number(c.odometer_km).toLocaleString("en-CA") + " km" : "Unknown"], ["Colour", c.colour], ["Arrived", c.arrived_on]];
  return `<div class="arrcard">
    <div class="arrhead"><b>${esc(ttl)}</b> ${live ? `<span class="schip st-green">🌐 On the website</span>` : `<span class="schip st-amber">👁 Preview — not live yet</span>`}</div>
    <div class="arrphotos">${(c.photos || []).map((u, i) => `<a href="${esc(u)}" target="_blank" rel="noopener"><img src="${esc(u)}" loading="lazy" alt="photo ${i + 1}"${i === 0 ? ' class="main"' : ""}></a>`).join("")}</div>
    <table class="arrkv">${rows.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v || "Unknown")}</td></tr>`).join("")}</table>
  </div>`;
}
async function renderArrivals() {
  shell(`${dashTabsHtml()}
    <div class="board">
      <div class="syncbar"><div class="syncinfo">Cars you won on Progi's bid site — period <select id="arrMonths" class="arrmonths">${(() => { const m = +(localStorage.getItem("mp-bidmonths") || 3); return [3, 6, 12, 24].map((n) => `<option value="${n}" ${n === m ? "selected" : ""}>${n < 12 ? n + " months" : n === 12 ? "1 year" : n / 12 + " years"}</option>`).join(""); })()}</select>. Tick <b>Show on website</b> — the card fills itself.</div>
        <button class="btn primary sm" id="arrSync">🔄 Update from Progi bids</button><button class="btn ghost sm" id="arrRefresh">↻ Refresh</button></div>
      <div id="arrMsg"></div>
      <div id="arrList" class="stack"><div class="muted">Loading…</div></div>
    </div>`, { title: "Won cars" });
  wireDashTabs();
  const msg = (html) => { $("#arrMsg").innerHTML = html; };
  const connectHelp = async (why) => {
    const { data: code } = await sb.rpc("progi_connect_code");
    const bm = `javascript:(async()=>{try{if(!/progi\\.com\\/progipix\\/recycler\\/bid/.test(location.href)){alert('Open the Progi bid site and sign in first, then press this bookmark.');return}const C='${code || ""}',S='${SYNC_FN}';const r=await fetch(S,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'bidjs',code:C})});const j=await r.json().catch(()=>({}));if(!j.js){alert('Not updated: '+(j.error||r.status));return}const AF=Object.getPrototypeOf(async function(){}).constructor;await new AF('CODE','SYNC',j.js)(C,S)}catch(e){alert('Error: '+e.message)}})()`;
    msg(`<section class="card stack"><div class="note warnbox">${esc(why)}</div>
      <h3>Update the won list from the Progi bid site</h3>
      <ol class="steps">
        <li>On a <b>computer</b>, drag this button to Chrome's bookmarks bar:<br><a class="btn primary bmk" href="${esc(bm)}" onclick="alert('Drag me to the bookmarks bar, then open the Progi bid site and click me there.');return false;">⭐ Update Won cars</a><br><span class="muted small">(delete the old ⭐ Connect Bids bookmark — this one replaces it)</span></li>
        <li>Open Progi → <b>Bids</b> (the bid site) and sign in as usual.</li>
        <li>Click the <b>⭐ Update Won cars</b> bookmark. It reads your won vehicles (about 30 seconds) and says <b>“Updated ✓”</b>.</li>
        <li>Come back here and press <b>↻ Refresh</b>. Do steps 2–3 again whenever you win new cars.</li>
      </ol><p class="muted small">Your password is never stored — your own signed-in browser reads the bid site and sends only the won cars.</p></section>`);
  };
  let rows = [], webBy = {};
  const draw = () => {
    if (!rows.length) { $("#arrList").innerHTML = `<div class="empty">No won vehicles yet — press 🔄 Update from Progi bids.</div>`; return; }
    $("#arrList").innerHTML = rows.map((w) => `<article class="fcard">
      ${w.raw?.photos?.[0] ? `<img class="arrthumb" src="${esc(w.raw.photos[0])}" loading="lazy" alt="">` : ""}
      <div class="fhead"><b class="mono">${esc(w.file_number || w.pix_number)}</b><span class="fveh">${esc(w.title || "")}</span></div>
      <div class="fline muted">${w.keeper ? "🏠 Our yard (we were the keeper)" : "📍 " + esc(w.location || "other yard")}${w.won_on ? " · won " + esc(w.won_on) : ""}</div>
      <label class="fline arrtick"><input type="checkbox" data-pix="${esc(w.pix_number)}" ${w.show ? "checked" : ""}> <b>Show on website</b></label>
      <div class="fline arrweb" data-web="${esc(w.pix_number)}"><select data-k="wl"><option value="for_parts" ${w.web_listing !== "rebuilder" ? "selected" : ""}>For parts</option><option value="rebuilder" ${w.web_listing === "rebuilder" ? "selected" : ""}>Rebuilder</option></select><span class="rb" ${w.web_listing === "rebuilder" ? "" : "hidden"}><label><input type="checkbox" data-k="ws" ${w.web_sold ? "checked" : ""}> Sold</label> <input data-k="wp" maxlength="60" placeholder="Price (e.g. Call for price)" value="${esc(w.web_price || "")}"></span></div>
      <div data-card="${esc(w.pix_number)}">${w.show && w.card ? arrivalCardHtml(w.card, w.publish_note === "live") : ""}</div>
      ${(() => { const wr = webBy[w.file_number] || webBy[w.pix_number]; if (!w.show || !wcDetailsMissing(wr)) return ""; const why = wr.progi_data?.details_error?.reason;
        return `<div class="note warnbox" data-miss="${esc(w.pix_number)}">⚠️ <b>Progi details missing — retry.</b> Options, damage and title brand were not read from the Progi appraisal yet.${why ? `<br><span class="small">Reason: ${esc(why)}</span>` : ""} <button class="btn sm" data-retry="${esc(w.pix_number)}">Retry</button></div>`; })()}
    </article>`).join("");
    $$("#arrList [data-retry]").forEach((b) => (b.onclick = async () => {        // server reads the appraisal again; if the bid site isn't connected → ⭐ bookmark steps
      b.disabled = true; b.textContent = "Reading the appraisal…";
      try {
        const j = await arrivalsCall({ action: "cardetails", pix: b.dataset.retry });
        if (j.error) throw new Error(j.error);
        toast("Progi details filled ✓", "ok"); await load();
      } catch (e) {
        await load();
        connectHelp("Progi details still missing for " + b.dataset.retry + " (" + e.message + "). Open the Progi bid site, click the ⭐ Update Won cars bookmark there — it reads the appraisal for every car still missing details — then press ↻ Refresh here.");
      }
    }));
    $$("#arrList [data-web]").forEach((box) => {                 // For parts / Rebuilder (+ sold, price) → website_cars
      const pix = box.dataset.web, sel = box.querySelector("[data-k=wl]"), rb = box.querySelector(".rb"), ws = box.querySelector("[data-k=ws]"), wp = box.querySelector("[data-k=wp]");
      const save = async () => {
        rb.hidden = sel.value !== "rebuilder";
        try {
          const j = await arrivalsCall({ action: "webset", pix, listing: sel.value, sold: ws.checked, price: wp.value });
          const w = rows.find((x) => x.pix_number === pix);
          if (w) { w.web_listing = j.listing; w.web_sold = j.sold; w.web_price = j.price; }
          toast("Saved ✓", "ok");
        } catch (e) { toast(e.message, "err"); }
      };
      sel.onchange = save; ws.onchange = save; wp.onchange = save;
    });
    $$("#arrList [data-pix]").forEach((cb) => (cb.onchange = async () => {
      const pix = cb.dataset.pix, show = cb.checked, box = $(`[data-card="${pix}"]`);
      cb.disabled = true;
      box.innerHTML = `<p class="muted small">${show ? "⏳ Building the card — reading Progi and checking every photo (about 30 seconds)…" : "Removing from the website…"}</p>`;
      try {
        const j = await arrivalsCall({ action: "publishcar", pix, show });
        const w = rows.find((x) => x.pix_number === pix);
        if (w) { w.show = show; w.card = j.card || null; w.publish_note = show ? (j.live ? "live" : "preview") : null; }
        box.innerHTML = show ? arrivalCardHtml(j.card, j.live) + (j.left_out?.length ? `<p class="muted small">Left out ${j.left_out.length} photo(s): ${esc(j.left_out.join(" · "))}</p>` : "") : "";
        toast(show ? (j.live ? "On the website ✓" : "Preview ready ✓") : "Removed from the website ✓", "ok");
        if (show) { await load(); return; }
      } catch (e) { cb.checked = !show; box.innerHTML = `<div class="note warnbox">${esc(e.message)}</div>`; if (/not connected|expired/i.test(e.message)) connectHelp(e.message); }
      cb.disabled = false;
    }));
  };
  const load = async () => {
    const { data, error } = await sb.from("won_cars").select("*").order("won_on", { ascending: false, nullsFirst: false }).limit(300);
    if (error) { $("#arrList").innerHTML = `<div class="empty">Couldn't load: ${esc(error.message)}</div>`; return; }
    const mm = +(localStorage.getItem("mp-bidmonths") || 3), since = new Date(Date.now() - mm * 30.44 * 864e5).toISOString().slice(0, 10);
    rows = (data || []).filter((w) => !w.won_on || w.won_on >= since);
    const { data: wc } = await sb.from("website_cars").select("stock, source, options, manual_overrides, progi_data");
    webBy = Object.fromEntries((wc || []).map((r) => [r.stock, r]));
    draw();
  };
  $("#arrSync").onclick = async () => {
    const b = $("#arrSync"); b.disabled = true; b.textContent = "Updating…";
    await connectHelp("The list comes from the Progi bid site through the ⭐ Update Won cars bookmark (steps below).");
    b.disabled = false; b.textContent = "🔄 Update from Progi bids";
  };
  $("#arrRefresh").onclick = load;
  $("#arrMonths").onchange = async (e) => {
    try { localStorage.setItem("mp-bidmonths", e.target.value); } catch {}
    load();
    try { await arrivalsCall({ action: "bidmonths", months: +e.target.value }); toast("Saved — press ⭐ Update Won cars on the bid site to load this period", "ok"); } catch (er) { toast(er.message, "err"); }
  };
  await load();
}
async function renderDrop() {
  const bf = (S.dboard ||= { stage: "all", q: "", limit: 60 });
  const own = isOwner();
  const stages = own ? DSTAGES : DSTAGES.filter(([k]) => ["all", "topick", "record", "done"].includes(k));
  if (!stages.some(([k]) => k === bf.stage)) bf.stage = "all";
  shell(`${own ? dashTabsHtml() : ""}
    <div class="board">
      ${own ? `<div class="syncbar" id="syncBar"><div class="syncinfo" id="syncInfo">Checking Progi link…</div><button class="btn primary sm" id="syncBtn">🔄 Update from Progi</button></div>
      <div id="syncResult"></div>` : `<p class="muted small tabnote">Drop-off files (CZ, P2, PZ, HW): no photos — just the pickup date, drop-off date, payment and the shop invoice.</p>`}
      <div class="bpills" id="bPills">${stages.map(([k, l, c]) => `<button class="bpill ${c}" data-st="${k}"><span class="bl">${esc(l)}</span><b data-n="${k}">·</b></button>`).join("")}</div>
      <p class="muted small bhint" id="bHint"></p>
      <div class="bsearch"><input id="bQ" type="search" placeholder="Search CZ-A7423, 7423, car, VIN, shop…"><button class="btn ghost sm" id="bRefresh" title="Refresh">↻</button></div>
      <div id="bList" class="fgrid"><div class="muted">Loading…</div></div>
    </div>`, { title: "Progi drop-off" });
  if (own) wireDashTabs();
  $("#bQ").value = bf.q;
  let rows = [];
  const load = async () => {
    if (isManager() && !S.drivers.length) await loadDrivers();
    const { data, error } = await sb.from("dropoffs").select("*").order("call_date", { ascending: false, nullsFirst: false }).limit(2000);
    if (error) { $("#bList").innerHTML = `<div class="empty">${/does not exist|dropoffs/.test(error.message) ? "Drop-off files are not set up yet." : "Couldn't load: " + esc(error.message)}</div>`; return; }
    rows = (data || []).map((d) => ({ ...d, stage: own ? dropStage(d) : (["send", "qb"].includes(dropStage(d)) ? "done" : dropStage(d)),
      search: [d.file_number, d.file_number.replace("-", ""), d.year, d.make, d.model, d.vin, d.pickup_name, d.pickup_city, d.recycler].join(" ").toLowerCase().replace(/[^a-z0-9]/g, "") }));
    draw();
  };
  const order = { topick: 0, record: 1, send: 2, qb: 3, done: 4 };
  const draw = () => {
    const words = String(bf.q || "").toLowerCase().split(/\s+/).map((w) => w.replace(/[^a-z0-9]/g, "").replace(/^(cz|p2|pz|hw|mt)?a?(?=\d{4})/, "")).filter(Boolean);
    const match = (d) => !words.length || words.every((w) => d.search.includes(w));
    const counts = {}; let active = 0;
    for (const d of rows) if (match(d)) { counts[d.stage] = (counts[d.stage] || 0) + 1; if (d.stage !== "done") active++; }
    $$("#bPills [data-n]").forEach((b) => (b.textContent = b.dataset.n === "all" ? active : counts[b.dataset.n] || 0));
    $$("#bPills .bpill").forEach((b) => b.classList.toggle("on", b.dataset.st === bf.stage));
    $("#bHint").textContent = own ? DSTAGES.find(([k]) => k === bf.stage)?.[3] || "" : { all: "Files still to do", topick: "Waiting to be picked up and delivered", record: "Delivered — enter the dates, payment and shop invoice", done: "Recorded — nothing more to do" }[bf.stage];
    let list = rows.filter((d) => match(d) && (bf.stage === "all" ? (words.length || d.stage !== "done") : d.stage === bf.stage));
    list.sort((x, y) => bf.stage === "all" ? (order[x.stage] - order[y.stage]) || String(y.call_date).localeCompare(String(x.call_date)) : String(y.dropped_off_on || y.call_date).localeCompare(String(x.dropped_off_on || x.call_date)));
    const shown = list.slice(0, bf.limit);
    $("#bList").innerHTML = list.length ? shown.map(dropCard).join("") + (list.length > shown.length ? `<button class="btn ghost bmore" id="bMore">Show more (${list.length - shown.length})</button>` : "")
      : `<div class="empty">${bf.q ? "Nothing matches your search." : "Nothing here."}</div>`;
    $$("#bList [data-dopen]").forEach((b) => (b.onclick = () => go("drop", b.dataset.dopen)));
    $$("#bList [data-dsheet]").forEach((b) => (b.onclick = () => { S.sheetBack = own ? "dash" : "drops"; go("sheet", b.dataset.dsheet); }));
    $$("#bList [data-dqb]").forEach((b) => (b.onclick = async () => {
      const { error } = await sb.from("dropoffs").update({ qb_status: "done", updated_at: new Date().toISOString() }).eq("id", b.dataset.dqb);
      if (error) return toast(error.message, "err");
      const d = rows.find((x) => x.id === b.dataset.dqb); if (d) { d.qb_status = "done"; d.stage = dropStage(d); }
      toast("Marked done ✓", "ok"); draw();
    }));
    $$("#bList [data-dsend]").forEach((b) => (b.onclick = async () => {
      b.disabled = true;
      const { error } = await sb.from("dropoffs").update({ app_status: "queued", progi_note: null, updated_at: new Date().toISOString() }).eq("id", b.dataset.dsend);
      if (error) { b.disabled = false; return toast(error.message, "err"); }
      const d = rows.find((x) => x.id === b.dataset.dsend); if (d) { d.app_status = "queued"; d.progi_note = null; d.stage = dropStage(d); }
      toast("Queued — the server sends it to Progi now", "ok"); draw();
    }));
    const more = $("#bMore"); if (more) more.onclick = () => { bf.limit += 60; draw(); };
  };
  $("#bPills").onclick = (e) => { const b = e.target.closest("[data-st]"); if (!b) return; bf.stage = b.dataset.st; bf.limit = 60; draw(); };
  let t; $("#bQ").oninput = (e) => { clearTimeout(t); t = setTimeout(() => { bf.q = e.target.value.trim(); bf.limit = 60; draw(); }, 200); };
  $("#bRefresh").onclick = load;
  if (own) { wireSyncBar(load); fillDistancesHere(() => { if (S.view === "dash" && S.dashTab === "drop") load(); }); }
  await load();
}
/** one drop-off file: dates, payment, shop invoice */
async function renderDropForm(id) {
  const back = () => { if (isOwner()) { S.dashTab = "drop"; go("dash"); } else go("drops"); };
  shell(`<div class="muted">Loading…</div>`, { title: "Drop-off", back });
  const { data: d, error } = await sb.from("dropoffs").select("*").eq("id", id).single();
  if (error) { $(".main").innerHTML = `<div class="empty">${esc(error.message)}</div>`; return; }
  const veh = [d.year, d.make, d.model].filter(Boolean).join(" ");
  const f = { picked_up_on: d.picked_up_on || d.progi_pickup_date || dayKey(new Date()), dropped_off_on: d.dropped_off_on || d.picked_up_on || d.progi_pickup_date || dayKey(new Date()),
    paid: d.paid, amount: d.amount ?? "", hst_included: d.hst_included ?? true, payment_type: d.payment_type || "", cheque_number: d.cheque_number || "", notes: d.notes || "" };
  let pages = [], pdfFile = null;
  const sentBefore = d.app_status === "done" || d.progi_flat_docs > 0 || d.progi_invoice_docs > 0;
  const mayDSend = isOwner() || !isManager() || !d.driver_id || d.driver_id === S.user.id;   // a manager (e.g. dispatcher) edits other drivers' drop-offs but only Ali sends them
  shell(`<form class="card stack" id="dForm" novalidate>
      <div><b class="mono big">${esc(d.file_number)}</b> <span class="muted">${esc(veh)}</span>
        <div class="muted small">${kmChip(d.distance_km, d.dist_addr)} ${esc(d.pickup_name || "")}${d.pickup_city ? " · " + esc(d.pickup_city) : ""} → ${esc(RECYCLER(d.recycler))}${d.vin ? ` · <span class="mono">${esc(d.vin)}</span>` : ""}</div></div>
      <div class="row2">
        <label class="field"><span>Pickup date *</span><input type="date" name="picked_up_on" value="${esc(f.picked_up_on)}"></label>
        <label class="field"><span>Drop-off date *</span><input type="date" name="dropped_off_on" value="${esc(f.dropped_off_on)}"></label>
      </div>
      <div class="field"><span>Paid the shop? *</span>
        <div class="chips two" data-chips="paid"><button type="button" data-val="true">Yes, paid</button><button type="button" data-val="false">No payment</button></div></div>
      <div id="dPaid" class="stack">
        <label class="field"><span>Amount ($) *</span><input name="amount" inputmode="decimal" placeholder="0.00" value="${esc(f.amount)}"></label>
        <div class="field"><span>Is HST in that amount?</span>
          <div class="chips two" data-chips="hst_included"><button type="button" data-val="true">Includes HST</button><button type="button" data-val="false">Before HST</button></div></div>
        <div class="field"><span>Payment type *</span>
          <div class="chips" data-chips="payment_type">${PAY_TYPES.map(([v, l]) => `<button type="button" data-val="${v}">${l}</button>`).join("")}</div></div>
        <label class="field" id="dCheque"><span>Cheque #</span><input name="cheque_number" inputmode="numeric" maxlength="20" value="${esc(f.cheque_number)}"></label>
        <div class="field"><span>Shop invoice ${d.invoice_path ? "" : "*"}</span>
          ${d.invoice_path ? `<div class="btnrow" id="dInvCur"><button type="button" class="btn ghost sm" id="dInvOpen">📄 Open current invoice</button><button type="button" class="btn ghost sm" id="dInvDel">🗑 Delete</button><span class="muted small">Add a new one below to replace it</span></div>` : ""}
          <div class="btnrow"><label class="btn filebtn">📷 Scan invoice<input type="file" accept="image/*" capture="environment" id="dCam" hidden></label>
            <label class="btn ghost filebtn">Photo / PDF file<input type="file" accept="image/*,.heic,.heif,application/pdf" multiple id="dGal" hidden></label></div>
          <div id="dInvInfo" class="muted small"></div></div>
      </div>
      <label class="field"><span>Notes</span><textarea name="notes" rows="2">${esc(f.notes)}</textarea></label>
      ${d.instructions && isOwner() ? `<p class="muted small"><b>Progi instructions:</b> ${esc(d.instructions)}</p>` : ""}
      <p class="err-text" id="dErr"></p>
      ${d.progi_note ? `<div class="note warnbox">${esc(d.progi_note)}</div>` : d.app_status === "queued" ? `<p class="muted small">⏳ Being sent to Progi automatically…</p>` : ""}
      <div class="savebar">${mayDSend ? `<button class="btn primary big" type="button" id="dSend">📤 ${isOwner() ? "Save &amp; send to Progi" : "Done — send to Progi"}</button>` : `<span class="muted small">Ali sends it to Progi</span>`}
        ${sentBefore && isOwner() ? "" : `<button class="btn" type="submit" id="dSave">💾 Save</button>`}</div>
      ${sentBefore && isOwner() ? `<p class="muted small">Already sent to Progi before — saving sends whatever Progi is still missing (e.g. the shop invoice).</p>` : ""}
    </form>`, { title: d.file_number, back });
  const form = $("#dForm");
  const paint = () => {
    $$("[data-chips]", form).forEach((g) => { const k = g.dataset.chips; $$("button", g).forEach((b) => { const on = String(f[k]) === b.dataset.val; b.classList.toggle("on", on); b.setAttribute("aria-pressed", on); }); });
    $("#dPaid").hidden = f.paid !== true;
    $("#dCheque").hidden = f.payment_type !== "cheque";
  };
  form.addEventListener("click", (e) => {
    const b = e.target.closest("[data-chips] button"); if (!b) return;
    const k = b.closest("[data-chips]").dataset.chips, v = b.dataset.val;
    f[k] = v === "true" ? true : v === "false" ? false : v; paint();
  });
  paint();
  if ($("#dInvOpen")) $("#dInvOpen").onclick = async () => { const w = window.open("", "_blank"); try { const u = await signedUrl(d.invoice_path); if (w) w.location = u; else location.href = u; } catch (e) { w?.close(); toast(e.message, "err"); } };
  let delInv = false;
  const paintDel = () => {
    const box = $("#dInvCur"); if (!box) return;
    box.innerHTML = delInv
      ? `<span class="small warnc">🗑 The current invoice will be deleted when you save.</span><button type="button" class="btn ghost sm" id="dInvUndo">Undo</button>`
      : `<button type="button" class="btn ghost sm" id="dInvOpen">📄 Open current invoice</button><button type="button" class="btn ghost sm" id="dInvDel">🗑 Delete</button><span class="muted small">Add a new one below to replace it</span>`;
    if (delInv) $("#dInvUndo").onclick = () => { delInv = false; paintDel(); };
    else {
      $("#dInvDel").onclick = () => { delInv = true; paintDel(); };
      $("#dInvOpen").onclick = () => openPdf(() => signedUrl(d.invoice_path));
    }
  };
  if ($("#dInvDel")) $("#dInvDel").onclick = () => { delInv = true; paintDel(); };
  const addFiles = async (files) => {
    $("#dInvInfo").textContent = "Reading…";
    try {
      for (const file of files) {
        if (/pdf/i.test(file.type) || /\.pdf$/i.test(file.name)) { pdfFile = file; pages = []; }
        else { pdfFile = null; pages.push(await scanInvoice(file)); }
      }
      $("#dInvInfo").innerHTML = (pdfFile ? `✓ PDF: ${esc(pdfFile.name)}` : `✓ ${pages.length} page${pages.length > 1 ? "s" : ""} scanned — will be saved as one PDF`)
        + `<div class="btnrow scanview">${pdfFile ? "" : `<button type="button" class="btn ghost sm" data-view>👁 View scan</button>`}<button type="button" class="btn ghost sm" data-openpdf>📄 Open PDF</button></div>`;
    } catch (e) { $("#dInvInfo").textContent = "Could not read: " + e.message; }
  };
  $("#dInvInfo").onclick = (e) => {
    if (e.target.closest("[data-view]")) viewScan(pages, 0);
    else if (e.target.closest("[data-openpdf]")) openPdf(() => pdfFile || buildPdf(pages, d.file_number));
  };
  $("#dCam").onchange = (e) => { addFiles([...e.target.files]); e.target.value = ""; };
  $("#dGal").onchange = (e) => { addFiles([...e.target.files]); e.target.value = ""; };
  preloadPdf();
  let sendAfter = false;
  $("#dSend") && ($("#dSend").onclick = () => { sendAfter = true; form.requestSubmit(); });
  form.onsubmit = async (e) => {
    e.preventDefault();
    const send = sendAfter || (sentBefore && isOwner()); sendAfter = false;   // a file already in Progi: every save goes to Progi again
    const fd = new FormData(form);
    const row = { picked_up_on: fd.get("picked_up_on") || null, dropped_off_on: fd.get("dropped_off_on") || null, paid: f.paid,
      amount: f.paid ? Math.round(+String(fd.get("amount") || "").replace(/[^\d.]/g, "") * 100) / 100 || null : null,
      hst_included: f.paid ? !!f.hst_included : null, payment_type: f.paid ? f.payment_type || null : null,
      cheque_number: f.paid && f.payment_type === "cheque" ? String(fd.get("cheque_number") || "").trim() || null : null,
      notes: String(fd.get("notes") || "").trim() || null, updated_at: new Date().toISOString() };
    const errs = [];
    if (row.picked_up_on && row.dropped_off_on && row.dropped_off_on < row.picked_up_on) errs.push("Drop-off date is before the pickup date");
    if (row.dropped_off_on && row.dropped_off_on > dayKey(new Date())) errs.push("Drop-off date is in the future");
    if (send) {
      if (!row.picked_up_on || !row.dropped_off_on) errs.push("Enter both dates");
      if (row.paid == null) errs.push("Paid the shop? Tap Yes or No");
      if (row.paid && !(row.amount > 0)) errs.push("Enter the amount");
      if (row.paid && !row.payment_type) errs.push("Pick the payment type");
      if (row.paid && (!d.invoice_path || delInv) && !pages.length && !pdfFile) errs.push("Add the shop invoice");
    }
    if (errs.length) { $("#dErr").textContent = errs.join(" · "); return; }
    $("#dErr").textContent = "";
    const btn = send ? $("#dSend") : $("#dSave"); btn.disabled = true; btn.textContent = "Saving…";
    try {
      if (pages.length || pdfFile) {
        const blob = pdfFile || await buildPdf(pages, d.file_number);
        const path = d.invoice_path || `${S.user.id}/dropoffs/${d.file_number}/invoice.pdf`;
        const { error: ue } = await sb.storage.from(BUCKET).upload(path, blob, { contentType: "application/pdf", upsert: true });
        if (ue) throw ue;
        row.invoice_path = path;
      } else if (delInv && d.invoice_path) {
        const { error: de } = await sb.storage.from(BUCKET).remove([d.invoice_path]);
        if (de) throw de;
        row.invoice_path = null;
      }
      if (!d.driver_id) row.driver_id = S.user.id;
      if (send) { row.app_status = "queued"; row.progi_note = null; }
      const { error: e2 } = await sb.from("dropoffs").update(row).eq("id", d.id);
      if (e2) throw e2;
      toast(send ? "Saved ✓ — sending to Progi automatically" : "Saved ✓", "ok");
      back();
    } catch (err) { $("#dErr").textContent = err.message || "Could not save"; btn.disabled = false; btn.textContent = send ? "📤 Save & send to Progi" : "💾 Save"; }
  };
}

// ─────────────────────────────────────────────────────────────── server sync with Progi (Edge Function progi-sync)
const SYNC_FN = SUPABASE_URL.replace(/\/$/, "") + "/functions/v1/progi-sync";
const ago = (t) => { if (!t) return "never"; const m = Math.round((Date.now() - new Date(t)) / 60000); return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : dayKey(t); };
async function syncStatus() {
  const [{ data: link }, { data: runs }] = await Promise.all([
    sb.rpc("progi_link_status"),
    sb.from("sync_runs").select("started_at, finished_at, ok, error, summary, trigger").not("finished_at", "is", null).order("id", { ascending: false }).limit(1),
  ]);
  return { link: (link || [])[0] || null, last: (runs || [])[0] || null };
}
function syncSummaryHtml(s) {
  if (!s) return "";
  const parts = [];
  const list = (a) => a.slice(0, 6).map((f) => f.replace("MT-A", "")).join(", ") + (a.length > 6 ? ` +${a.length - 6}` : "");
  if (s.newToPick?.length) parts.push(`🆕 <b>${s.newToPick.length}</b> new to pick up <span class="muted">(${list(s.newToPick)})</span>`);
  if (s.nowPicked?.length) parts.push(`🚛 <b>${s.nowPicked.length}</b> picked up → In yard <span class="muted">(${list(s.nowPicked)})</span>`);
  if (s.nowHold?.length) parts.push(`⏸ <b>${s.nowHold.length}</b> put on hold <span class="muted">(${list(s.nowHold)})</span>`);
  if (s.submitted?.length) parts.push(`✅ <b>${s.submitted.length}</b> marked submitted <span class="muted">(${list(s.submitted)})</span>`);
  if (s.newDrop?.length) parts.push(`🚚 <b>${s.newDrop.length}</b> new drop-off file${s.newDrop.length > 1 ? "s" : ""} <span class="muted">(${s.newDrop.slice(0, 6).join(", ")})</span>`);
  if (s.delivered?.length) parts.push(`📦 <b>${s.delivered.length}</b> drop-off delivered <span class="muted">(${s.delivered.slice(0, 6).join(", ")})</span>`);
  if (s.gone?.length) parts.push(`🗑 <b>${s.gone.length}</b> cancelled / closed in Progi <span class="muted">(${list(s.gone)})</span>`);
  return parts.length ? parts.map((p) => `<div>${p}</div>`).join("") : `<div class="muted">No changes — the app already matched Progi.</div>`;
}
async function wireSyncBar(onDone) {
  const info = $("#syncInfo"), btn = $("#syncBtn");
  const paint = async () => {
    try {
      const { link, last } = await syncStatus();
      if (!link?.connected) { info.innerHTML = `<b class="warnt">Progi not connected.</b> <a href="#" id="linkSetup">Set it up (once)</a>`; }
      else if (link.status === "error") { info.innerHTML = `<b class="warnt">Progi link expired.</b> <a href="#" id="linkSetup">Reconnect</a>`; }
      else info.innerHTML = `Progi: updated <b>${esc(ago(last?.finished_at))}</b>${last && !last.ok ? ` · <span class="warnt">last try failed</span>` : ""} <span class="muted">· every 10 min</span> · <a href="#" id="linkSetup" class="muted">link</a>`;
      const ls = $("#linkSetup"); if (ls) ls.onclick = (e) => { e.preventDefault(); renderProgiLink(); };
    } catch { info.textContent = "Progi sync not set up yet."; }
  };
  btn.onclick = async () => {
    btn.disabled = true; const old = btn.textContent; btn.textContent = "Updating…";
    $("#syncResult").innerHTML = `<div class="syncres muted">Reading Progi… (about 20 seconds)</div>`;
    try {
      const { data } = await sb.auth.getSession();
      const r = await fetch(SYNC_FN, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + data.session.access_token }, body: JSON.stringify({ action: "sync", trigger: "button" }) });
      const j = await r.json().catch(() => ({}));
      if (j.busy) $("#syncResult").innerHTML = `<div class="syncres">${esc(j.message)}</div>`;
      else if (!r.ok || j.error) $("#syncResult").innerHTML = `<div class="syncres bad">⚠️ ${esc(j.error || "Update failed (" + r.status + ")")}</div>`;
      else { $("#syncResult").innerHTML = `<div class="syncres"><b>Updated from Progi</b>${syncSummaryHtml(j.summary)}</div>`; S.jobs = null; await onDone?.(); }
    } catch (e) { $("#syncResult").innerHTML = `<div class="syncres bad">⚠️ ${esc(e.message)}</div>`; }
    btn.disabled = false; btn.textContent = old; paint();
  };
  paint();
}
/** owner: one-time Progi link — a bookmark that hands Progi's sign-in to the server (the app never sees it) */
async function renderProgiLink() {
  shell(`<div id="pl" class="stack"><div class="muted">Loading…</div></div>`, { title: "Connect Progi", back: () => go("dash") });
  const { data: code, error } = await sb.rpc("progi_connect_code");
  if (error || !code) { $("#pl").innerHTML = `<div class="empty">Couldn't load the connect code: ${esc(error?.message || "owner only")}</div>`; return; }
  const bm = `javascript:(async()=>{try{const k=Object.keys(localStorage).find(k=>k.startsWith('oidc.user:'));const s=Object.keys(localStorage).find(k=>k.startsWith('selectedScopeId_'));if(!k||!s){alert('Open pix.app.progi.com and sign in first, then press this bookmark.');return}const o=JSON.parse(localStorage.getItem(k));const r=await fetch('${SYNC_FN}',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'connect',code:'${code}',refresh_token:o.refresh_token,scope_id:localStorage.getItem(s)})});const j=await r.json().catch(()=>({}));if(j.ok){localStorage.removeItem(k);alert('Connected \\u2713  Progi now updates the app by itself.\\n\\nThis browser was signed out of Progi so the two never clash - just sign in again whenever you need Progi here.');location.href='https://pix.app.progi.com/'}else{alert('Not connected: '+(j.error||r.status))}}catch(e){alert('Error: '+e.message)}})()`;
  $("#pl").innerHTML = `
    <section class="card stack">
      <h3>Connect Progi to the app (one time)</h3>
      <p class="muted small">After this, the app reads Progi every 10 minutes by itself — no computer needs to stay on. Your Progi password is never stored.</p>
      <ol class="steps">
        <li>On a <b>computer</b>, drag this button to Chrome's bookmarks bar:<br><a class="btn primary bmk" href="${esc(bm)}" onclick="alert('Drag me to the bookmarks bar, then open Progi and click me there.');return false;">⭐ Connect Progi</a></li>
        <li>Open <b>pix.app.progi.com</b> and sign in as usual.</li>
        <li>Click the <b>⭐ Connect Progi</b> bookmark. You'll see <b>“Connected ✓”</b>. Progi signs that browser out — just sign in again whenever you need it.</li>
        <li>Come back here and press <b>🔄 Update from Progi</b> to check it works.</li>
      </ol>
      <p class="muted small">If the app ever says <b>“Progi link expired”</b>, repeat steps 2–3.</p>
    </section>`;
}

// ─────────────────────────────────────────────────────────────── Files board (owner home)
/** every file walks through these stages; the board shows one row of tappable stage chips with counts */
const STAGES = [
  ["all", "All files", "", "All open work and finished files"],
  ["topick", "To pick up", "st-amber", "Released by Progi, not picked up yet (on hold included)"],
  ["photos", "Picked up · needs photos", "st-red", "In our yard, nobody has taken the photos yet"],
  ["finish", "Photos in · finish file", "st-blue", "Photos taken — invoice, payment or details still missing"],
  ["queue", "Ready · Progi queue", "st-purple", "Complete — waiting to be sent to Progi"],
  ["done", "Done", "st-green", "Submitted in Progi"],
];
const STAGE = Object.fromEntries(STAGES.map(([k, l, c]) => [k, { label: l, cls: c }]));
function fileStage(f) {
  const a = f.app, j = f.job;
  if ((a && a.progi_status === "submitted") || (j && j.form_done)) return "done";
  if (a && a.progi_status === "queued") return "queue";
  if (!a && j && (j.status === "open" || j.status === "hold")) return "topick";
  if (a && (a.photo_paths || []).length) return "finish";
  return "photos";
}
/** what still blocks a file from going to Progi */
function fileMissing(f) {
  const a = f.app; if (!a) return [];
  const m = [], n = (a.photo_paths || []).length;
  if (n < PROGI_MIN_PHOTOS) m.push(`${n}/${PROGI_MIN_PHOTOS} photos`);
  if (a.paid && !a.invoice_path) m.push("invoice");
  if (a.paid && !a.amount) m.push("amount");
  if (a.draft) m.push("details (draft)");
  return m;
}
async function loadFiles() {
  const [jr, ar] = await Promise.all([
    sb.from("progi_jobs").select("file_number, status, pix_status, form_done, picked_date, year, make, model, vin, shop_name, shop_address, shop_city, shop_phone, due_date, est_total, ticket_token, assigned_driver, distance_km, dist_addr").in("status", ["open", "hold", "picked"]).limit(3000),
    sb.from("pickups").select("id, file_number, year, make, model, vin, color, photo_paths, invoice_path, draft, paid, amount, payment_type, progi_status, progi_submitted_at, progi_note, picked_up_at, recorded_at, driver_id, shop_name").order("recorded_at", { ascending: false }).limit(3000),
  ]);
  if (jr.error) throw jr.error;
  if (ar.error) throw ar.error;
  const map = new Map();
  for (const j of jr.data || []) {
    if (!isOwner() && j.assigned_driver && j.assigned_driver !== S.user.id && ["open", "hold"].includes(j.status)) continue;
    map.set(j.file_number, { fn: j.file_number, job: j, app: null });
  }
  for (const a of ar.data || []) { const f = map.get(a.file_number) || { fn: a.file_number, job: null, app: null }; if (!f.app) f.app = a; map.set(a.file_number, f); }
  if (!isManager()) {     // cars another driver already photographed (their file is not visible to this driver)
    const { data: ys } = await sb.rpc("yard_status");
    for (const y of ys || []) {
      const f = map.get(y.file_number);
      if (f && !f.app) f.app = { id: null, _other: true, file_number: y.file_number, photo_paths: Array(y.photo_n).fill(""), progi_status: y.progi_status, draft: y.draft, paid: false };
    }
  }
  const files = [...map.values()];
  for (const f of files) {
    const s = f.app?._other ? f.job : f.app || f.job;
    f.stage = fileStage(f);
    f.veh = [s.year || f.job?.year, s.make || f.job?.make, s.model || f.job?.model].filter(Boolean).join(" ");
    f.picked = f.job?.picked_date || (f.app ? dayKey(f.app.picked_up_at || f.app.recorded_at) : "");
    f.done = f.app?.progi_submitted_at ? dayKey(f.app.progi_submitted_at) : "";
    f.search = [f.fn, f.veh, f.app?.vin || f.job?.vin, f.app?.color, f.job?.shop_name, f.job?.shop_city, f.app?.shop_name].join(" ").toLowerCase().replace(/[^a-z0-9]/g, "");
  }
  return files;
}
function fileCard(f) {
  const j = f.job, a = f.app, st = STAGE[f.stage];
  const today = dayKey(new Date());
  const late = f.stage === "topick" && j?.status === "open" && j.due_date && j.due_date < today;
  const chips = [`<span class="schip ${st.cls}">${esc(st.label)}</span>`];
  const onHold = j?.status === "hold" && f.stage === "topick";
  if (j?.distance_km != null && !onHold) chips.push(kmChip(j.distance_km, j.dist_addr));
  if (onHold) chips.push(`<span class="schip st-hold">⏸ On hold</span>`);
  if (j?.pix_status === "atAuction" && f.stage !== "done") chips.push(`<span class="schip st-grey">At auction</span>`);
  if (j?.pix_status === "sold" && f.stage !== "done") chips.push(`<span class="schip st-grey">Sold</span>`);
  if (late) chips.push(`<span class="schip st-red">Late · due ${esc(j.due_date)}</span>`);
  else if (f.stage === "topick" && j?.due_date) chips.push(`<span class="schip st-soft">Due ${esc(j.due_date)}</span>`);
  let info = "", acts = "";
  if (f.stage === "topick") {
    const addr = [j.shop_address, j.shop_city].filter(Boolean).join(", ");
    info = `<div class="fline">${j.shop_name ? `<b>${esc(j.shop_name)}</b>` : ""}${addr ? ` · <a href="https://maps.google.com/?q=${encodeURIComponent(addr)}" target="_blank" rel="noopener">${esc(addr)}</a>` : ""}</div>
      <div class="fline muted">${j.shop_phone ? `<a href="tel:${esc(String(j.shop_phone).replace(/[^\d+]/g, ""))}">${esc(fmtPhone(j.shop_phone))}</a> · ` : ""}${j.est_total == null ? "" : +j.est_total > 0 ? `Pay ≈ <b>${money(j.est_total)}</b>` : "Nothing to pay"}${j.assigned_driver ? ` · 👤 ${esc(driverName(j.assigned_driver))}` : ""}</div>`;
    acts = `${j.ticket_token ? `<button class="btn ghost sm" data-fsheet="${esc(f.fn)}">📄 Pickup sheet</button>` : ""}${j.status === "open" ? `<button class="btn primary sm" data-fstart="${esc(f.fn)}">Start pickup →</button>` : ""}`;
  } else if (f.stage === "photos") {
    info = `<div class="fline">Picked up <b>${esc(f.picked || "—")}</b>${(a?.vin || j?.vin) ? ` · <span class="mono small">${esc(a?.vin || j?.vin)}</span>` : ""}</div>`;
    acts = a?._other ? `<span class="muted small">Started by another driver</span>`
      : a ? `<button class="btn primary sm" data-fopen="${a.id}">📷 Add photos →</button>` : `<button class="btn primary sm" data-fstart="${esc(f.fn)}">📷 Take photos →</button>`;
  } else {
    const miss = f.stage === "finish" && !a?._other ? fileMissing(f) : [];
    const n = (a?.photo_paths || []).length;
    info = `<div class="fline">Picked up <b>${esc(f.picked || "—")}</b> · 📷 ${n}${a?.invoice_path ? " · 🧾 invoice" : ""}${a?.paid ? ` · <b>${money(a.amount)}</b> ${esc(PAY_LABEL[a.payment_type] || "")}` : a ? " · no payment" : ""}</div>
      ${miss.length ? `<div class="fline missing">Missing: ${miss.map(esc).join(" · ")}</div>` : ""}
      ${a?.progi_note && f.stage !== "done" ? `<div class="fline missing">${esc(a.progi_note)}</div>${isAmtWarn(a) ? `<div class="fline"><button class="btn sm" data-fany="${a.id}">⚠ Send anyway</button></div>` : ""}` : f.stage === "queue" ? `<div class="fline muted">⏳ Being sent to Progi automatically…</div>` : ""}
      ${f.stage === "done" && f.done ? `<div class="fline muted">Submitted ${esc(f.done)}</div>` : ""}
      ${a?.driver_id ? `<div class="fline muted">👤 ${esc(driverName(a.driver_id))}</div>` : ""}`;
    const ready = f.stage === "finish" && !miss.length;
    acts = a?._other ? `<span class="muted small">Photos taken by another driver</span>`
      : !a ? `<span class="muted small">Done directly in Progi</span>`
      : ready && maySend(a) ? `<button class="btn ghost sm" data-fopen="${a.id}">Open</button><button class="btn primary sm" data-fsend="${a.id}">📤 Send to Progi</button>`
      : ready ? `<button class="btn ghost sm" data-fopen="${a.id}">Open</button><span class="muted small">Ready · Ali sends it</span>`
      : `<button class="btn ${f.stage === "finish" ? "primary" : "ghost"} sm" data-fopen="${a.id}">${f.stage === "finish" ? "Finish file →" : "Open"}</button>`;
  }
  if (f.stage !== "topick" && j?.ticket_token) acts = `<button class="btn ghost sm" data-fsheet="${esc(f.fn)}">📄 Sheet</button>` + acts;
  return `<article class="fcard ${onHold ? "st-hold is-hold" : st.cls}">
    <div class="fhead"><b class="mono">${esc(f.fn)}</b><span class="fveh">${esc(f.veh || "—")}${a?.color ? ` <span class="muted">· ${esc(a.color)}</span>` : ""}</span></div>
    <div class="fchips">${chips.join("")}</div>
    ${info}
    <div class="facts">${acts}</div>
  </article>`;
}
// amount warning from the Progi auto-submit (paid / invoice ≠ what Progi approved) → owner can send anyway
function isAmtWarn(p) {
  return isOwner() && !!p?.progi_note && p.progi_status !== "submitted" && /^⚠ /.test(p.progi_note);
}
async function sendAnyway(p) {
  if (!confirm(`${p.progi_note}\n\nThis does not match Progi.\nSend it to Progi anyway (with the amount we paid)?`)) return false;
  const { error } = await sb.from("pickups").update({ accept_amount: true, progi_status: "queued" }).eq("id", p.id);
  if (error) { toast(error.message, "err"); return false; }
  toast("Sending to Progi ✓", "ok");
  return true;
}
async function renderBoard() {
  const bf = (S.board ||= { stage: "all", q: "", limit: 60 });
  const own = isOwner();
  shell(`${own ? dashTabsHtml() : ""}
    <div class="board">
      ${own ? `<div class="syncbar" id="syncBar"><div class="syncinfo" id="syncInfo">Checking Progi link…</div><button class="btn primary sm" id="syncBtn">🔄 Update from Progi</button></div>
      <div id="syncResult"></div>` : ""}
      <div class="bpills" id="bPills">${STAGES.map(([k, l, c]) => `<button class="bpill ${c}" data-st="${k}"><span class="bl">${esc(l)}</span><b data-n="${k}">·</b></button>`).join("")}</div>
      <p class="muted small bhint" id="bHint"></p>
      <div class="bsearch"><input id="bQ" type="search" placeholder="Search file #, car, VIN, shop…"><button class="btn ghost sm" id="bRefresh" title="Refresh">↻</button></div>
      <div id="bList" class="fgrid"><div class="muted">Loading…</div></div>
    </div>`, { title: "Files" });
  if (own) wireDashTabs();
  $("#bQ").value = bf.q;
  let files = [];
  const load = async () => {
    try { if (!S.drivers.length) await loadDrivers(); files = await loadFiles(); }
    catch (e) { $("#bList").innerHTML = `<div class="empty">Couldn't load: ${esc(e.message)}</div>`; return; }
    draw();
  };
  const order = { topick: 0, photos: 1, finish: 2, queue: 3, done: 4 };
  const draw = () => {
    const words = normSearch(bf.q);
    const match = (f) => !words.length || words.every((w) => f.search.includes(w));
    const counts = {}; let active = 0;
    for (const f of files) if (match(f)) { counts[f.stage] = (counts[f.stage] || 0) + 1; if (f.stage !== "done") active++; }
    $$("#bPills [data-n]").forEach((b) => (b.textContent = b.dataset.n === "all" ? active : counts[b.dataset.n] || 0));
    $$("#bPills .bpill").forEach((b) => b.classList.toggle("on", b.dataset.st === bf.stage));
    $("#bHint").textContent = STAGES.find(([k]) => k === bf.stage)?.[3] || "";
    // searching under "All files" also finds finished files
    let rows = files.filter((f) => match(f) && (bf.stage === "all" ? (words.length || f.stage !== "done") : f.stage === bf.stage));
    const by = (f) => f.stage === "topick" ? (f.job?.status === "hold" ? "9" : "") + (f.job?.due_date || "9999") : f.stage === "done" ? "" : (f.picked || "9999");
    const ord = (f) => (f.stage === "topick" && f.job?.status === "hold" ? 9 : order[f.stage]);
    rows.sort((x, y) => bf.stage === "all" ? (ord(x) - ord(y)) || by(x).localeCompare(by(y)) : bf.stage === "done" ? (y.done || y.picked || "").localeCompare(x.done || x.picked || "") : by(x).localeCompare(by(y)));
    const shown = rows.slice(0, bf.limit);
    $("#bList").innerHTML = rows.length ? shown.map(fileCard).join("") + (rows.length > shown.length ? `<button class="btn ghost bmore" id="bMore">Show ${Math.min(60, rows.length - shown.length)} more of ${rows.length - shown.length}</button>` : "")
      : `<div class="empty">${bf.q ? "Nothing matches your search." : bf.stage === "photos" ? "Every picked-up car has photos 👍" : bf.stage === "queue" ? "The Progi queue is empty." : "Nothing here."}</div>`;
    $$("#bList [data-fopen]").forEach((b) => (b.onclick = () => go("detail", b.dataset.fopen)));
    $$("#bList [data-fsend]").forEach((b) => (b.onclick = async () => {
      b.disabled = true; b.textContent = "Sending…";
      const { error } = await sb.from("pickups").update({ progi_status: "queued" }).eq("id", b.dataset.fsend);
      if (error) { toast(error.message, "err"); b.disabled = false; b.textContent = "📤 Send to Progi"; return; }
      const f = files.find((x) => x.app?.id === b.dataset.fsend); if (f) { f.app.progi_status = "queued"; f.stage = "queue"; }
      toast("Sent to the Progi queue ✓", "ok"); draw();
    }));
    $$("#bList [data-fany]").forEach((b) => (b.onclick = async () => {
      const f = files.find((x) => x.app?.id === b.dataset.fany);
      if (!f || !(await sendAnyway(f.app))) return;
      f.app.progi_status = "queued"; f.app.progi_note = null; f.stage = "queue"; draw();
    }));
    $$("#bList [data-fstart]").forEach((b) => (b.onclick = () => go("form", b.dataset.fstart)));
    $$("#bList [data-fsheet]").forEach((b) => (b.onclick = () => { S.sheetBack = "dash"; go("sheet", b.dataset.fsheet); }));
    const more = $("#bMore"); if (more) more.onclick = () => { bf.limit += 60; draw(); };
  };
  $("#bPills").onclick = (e) => { const b = e.target.closest("[data-st]"); if (!b) return; bf.stage = b.dataset.st; bf.limit = 60; draw(); b.scrollIntoView({ inline: "center", block: "nearest", behavior: "smooth" }); };
  let t; $("#bQ").oninput = (e) => { clearTimeout(t); t = setTimeout(() => { bf.q = e.target.value.trim(); bf.limit = 60; draw(); }, 200); };
  $("#bRefresh").onclick = load;
  if (own) wireSyncBar(load);
  await load();
  autoSyncJobs().then((n) => { if (n && (S.view === "home" || (S.view === "dash" && S.dashTab === "board"))) load(); });
  fillDistancesHere(() => { if (S.view === "dash" && S.dashTab === "board") load(); });
}

// ─────────────────────────────────────────────────────────────── Progi "to pick up" list
const PIX_TICKET = "https://tracking.pix.api.progi.com/towing-tickets/token/";
const pixToFile = (p) => String(p || "").trim().toUpperCase().replace(/^MT-?A/, "MT-A");
const fmtPhone = (p) => { const d = String(p || "").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, ""); return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : String(p || ""); };
async function loadJobs(force) {
  if (S.jobs && !force) return S.jobs;
  if (!navigator.onLine) return S.jobs || [];
  const { data, error } = await sb.from("progi_jobs").select("*").in("status", ["open", "hold"]).order("due_date", { ascending: true, nullsFirst: false });
  if (error) throw error;
  // a car this device already saw as picked up / cancelled in Progi stays off the list even if the database is behind
  S.jobs = (data || []).filter((j) => {
    const o = S.jobOverride?.[j.file_number];
    if (!o) return true;
    if (o === "open" || o === "hold") { j.status = o; return true; }
    return false;
  });
  return S.jobs;
}
const openJobs = () => (S.jobs || []).filter((j) => j.status === "open" && (isOwner() || !j.assigned_driver || j.assigned_driver === S.user.id));
/** public towing ticket -> job fields */
function ticketPatch(t) {
  const L = t.pickup?.pickupLocation || {}, A = L.address || {}, P = L.phoneNumber || {};
  const pf = (t.fees?.projectedFees || []).slice(-1)[0] || {};
  const st = t.isCancelled ? "gone" : t.vehicleTrackingFileStatus === "releasedForPickup" ? (t.hasOnHoldIssue ? "hold" : "open")
    : t.vehicleTrackingFileStatus === "assigned" ? "hold" : "picked";
  const num = (v) => (v === null || v === undefined || v === "" || isNaN(+v) ? null : +v);
  return {
    status: st, year: t.vehicle?.year || null, make: t.vehicle?.make || null, model: t.vehicle?.model || null,
    vin: (t.vehicle?.identificationNumber?.number || "").toUpperCase() || null, odometer: num(t.vehicle?.odomRead),
    shop_name: L.name || null, shop_address: [A.addressLine1, A.addressLine2].filter(Boolean).join(", ") || null,
    shop_city: [A.city, A.state, A.postalCode].filter(Boolean).join(" ") || null,
    shop_phone: P.number ? P.number + (P.extension ? " x" + P.extension : "") : null,
    instructions: t.pickup?.pickupInstructions?.notes || null,
    est_total: num(pf.total), est_date: pf.date ? String(pf.date).slice(0, 10) : null, daily_storage: num(pf.dailyStorage),
    pickup_from: t.callDate ? String(t.callDate).slice(0, 10) : null, synced_at: new Date().toISOString(),
    ...(st === "picked" ? { pix_status: t.vehicleTrackingFileStatus || null,
      picked_date: (t.fees?.storage?.endDate ? String(t.fees.storage.endDate).slice(0, 10) : null) || dayKey(new Date()) } : {}),
  };
}
/** every app (owner or driver) re-reads Progi for the open / on-hold cars: cars Progi shows as picked up, cancelled
 *  or put on hold leave the "To pick up" list by themselves. Throttled per device. */
const JOB_SYNC_MS = 15 * 60 * 1000;
S.jobOverride = {};
let jobSyncRunning = false;
async function autoSyncJobs(force) {
  if (jobSyncRunning || !navigator.onLine || !S.user) return 0;
  let last = 0; try { last = +localStorage.getItem("mpJobSync") || 0; } catch {}
  if (!force && Date.now() - last < JOB_SYNC_MS) return 0;
  jobSyncRunning = true;
  try { localStorage.setItem("mpJobSync", String(Date.now())); } catch {}
  let changed = 0;
  try {
    const { data: jobs } = await sb.from("progi_jobs").select("file_number, ticket_token, status").in("status", ["open", "hold"]).not("ticket_token", "is", null);
    const queue = [...(jobs || [])];
    await Promise.all([...Array(5)].map(async () => {
      while (queue.length) {
        const j = queue.shift();
        try {
          const res = await fetch(PIX_TICKET + encodeURIComponent(j.ticket_token) + "?locale=en");
          if (!res.ok) continue;
          const t = await res.json();
          if (!t.pixNumber) continue;
          const p = ticketPatch(t);
          if (isOwner()) await sb.from("progi_jobs").update(p).eq("file_number", j.file_number);
          if (p.status !== j.status) {
            changed++;
            S.jobOverride[j.file_number] = p.status;
            if (!isOwner()) await sb.rpc("sync_job_ticket", { fn: j.file_number, st: p.status, pix: p.pix_status || null, picked: p.picked_date || null }).then(() => {}, () => {});
          }
        } catch {}
      }
    }));
  } finally { jobSyncRunning = false; }
  if (changed) S.jobs = null;
  return changed;
}
/** owner: re-read every open / on-hold job's towing ticket (status, fees, instructions) */
async function refreshJobs(progress) {
  const { data: jobs, error } = await sb.from("progi_jobs").select("file_number, ticket_token").in("status", ["open", "hold"]);
  if (error) throw error;
  let done = 0, failed = 0;
  const queue = [...jobs];
  await Promise.all([...Array(5)].map(async () => {
    while (queue.length) {
      const j = queue.shift();
      try {
        const res = await fetch(PIX_TICKET + encodeURIComponent(j.ticket_token) + "?locale=en");
        if (!res.ok) { progress?.(++done, jobs.length); continue; } // on-hold files have no public ticket yet
        const t = await res.json();
        if (!t.pixNumber) throw new Error("no ticket");
        const { error: e } = await sb.from("progi_jobs").update(ticketPatch(t)).eq("file_number", j.file_number);
        if (e) throw e;
      } catch { failed++; }
      progress?.(++done, jobs.length);
    }
  }));
  return { total: jobs.length, failed };
}
/** owner (Claude runs this): "MTA6474:token:R|H:from:due;..." from the ProgiPix "To be completed" list */
async function importJobs(str) {
  const rows = String(str).split(";").map((x) => x.trim()).filter(Boolean).map((x) => {
    const [pix, tok, st, from, due, yr, mk, md, city] = x.split(":");
    const d = (v) => (v ? decodeURIComponent(v) : null);
    return { file_number: pixToFile(pix), ticket_token: tok, status: st === "H" ? "hold" : "open",
      pickup_from: from || null, due_date: due && (!from || due >= from) ? due : null,
      ...(yr ? { year: +yr || null, make: d(mk), model: d(md), shop_city: d(city) } : {}) };
  });
  if (!rows.length) throw new Error("Empty list");
  const { error } = await sb.from("progi_jobs").upsert(rows, { onConflict: "file_number" });
  if (error) throw error;
  const keep = rows.map((r) => r.file_number);
  const { data: stale } = await sb.from("progi_jobs").select("file_number").in("status", ["open", "hold"]);
  const gone = (stale || []).map((r) => r.file_number).filter((fn) => !keep.includes(fn));
  if (gone.length) await sb.from("progi_jobs").update({ status: "gone" }).in("file_number", gone);
  const r = await refreshJobs();
  S.jobs = null;
  return { imported: rows.length, removed: gone.length, ...r };
}

function jobCard(j, { compact = false } = {}) {
  const today = dayKey(new Date()), late = j.status === "open" && j.due_date && j.due_date < today;
  const addr = [j.shop_address, j.shop_city].filter(Boolean).join(", ");
  const veh = [j.year, j.make, j.model].filter(Boolean).join(" ");
  const drv = (S.drivers || []).filter((d) => d.active);
  return `<div class="job ${late ? "late" : ""} ${j.status === "hold" ? "hold" : ""}" data-job="${esc(j.file_number)}">
    <div class="job-top"><b class="mono">${esc(j.file_number)}</b><span class="job-veh">${esc(veh)}</span>${j.status === "hold" ? "" : kmChip(j.distance_km, j.dist_addr)}
      ${j.status === "picked" ? `<span class="pill green">Picked up ${esc(j.picked_date || "")}</span>` : j.status === "hold" ? `<span class="pill">On hold</span>` : j.due_date ? `<span class="pill ${late ? "red" : "amber"}">${late ? "Late · due " : "Due "}${esc(j.due_date)}</span>` : ""}</div>
    <div class="job-shop">${j.shop_name ? `<b>${esc(j.shop_name)}</b>` : ""}${addr ? ` · <a href="https://maps.google.com/?q=${encodeURIComponent(addr)}" target="_blank" rel="noopener">${esc(addr)}</a>` : ""}${j.shop_phone ? ` · <a href="tel:${esc(String(j.shop_phone).replace(/[^\d+]/g, ""))}">${esc(fmtPhone(j.shop_phone))}</a>` : ""}</div>
    ${j.est_total == null ? "" : +j.est_total > 0 ? `<div class="small">Pay ≈ <b>${money(j.est_total)}</b>${j.est_date ? ` on ${esc(j.est_date)}` : ""}${+j.daily_storage ? ` · storage ${money(j.daily_storage)}/day after that` : ""}</div>` : `<div class="small muted">Nothing to pay (per Progi)</div>`}
    ${j.instructions && isOwner() ? `<div class="small muted job-notes">${esc(j.instructions)}</div>` : ""}
    ${compact ? "" : `<div class="job-act">
      ${isOwner() ? `<select class="job-assign" data-assign="${esc(j.file_number)}"><option value="">Not assigned</option>${drv.map((d) => `<option value="${d.id}"${d.id === j.assigned_driver ? " selected" : ""}>${esc(d.full_name)}${d.role === "owner" ? " (me)" : ""}</option>`).join("")}</select>` : ""}
      ${j.ticket_token ? `<button class="btn ghost sm" data-sheet="${esc(j.file_number)}">📄 Pickup sheet</button>` : ""}
      ${j.status === "open" ? `<button class="btn primary sm" data-start="${esc(j.file_number)}">Start pickup →</button>` : ""}
    </div>`}
  </div>`;
}

async function renderJobs(target) {
  const html = `<div class="jobs-head">
      <p class="muted small">Cars Progi released for pickup and not picked up yet. Tap <b>Start pickup</b> — the form fills in the file number, vehicle, VIN and shop.</p>
      ${isOwner() ? `<div class="btnrow"><button class="btn ghost sm" id="jobsRefresh">↻ Update from Progi</button><span class="muted small" id="jobsMsg"></span></div>` : ""}
    </div>
    <div id="jobsList"><div class="muted">Loading…</div></div>`;
  if (target) target.innerHTML = html; else shell(html, { title: "To pick up" });
  const again = () => (target && S.view === "dash" ? renderDash() : renderJobs());
  try {
    if (isOwner() && !S.drivers.length) await loadDrivers();
    await loadJobs(true);
  } catch (e) { $("#jobsList").innerHTML = `<div class="empty">Couldn't load: ${esc(e.message)}</div>`; return; }
  const fns = S.jobs.map((j) => j.file_number);
  const { data: done } = fns.length ? await sb.from("pickups").select("file_number").in("file_number", fns) : { data: [] };
  const inApp = new Set((done || []).map((r) => r.file_number));
  const list = S.jobs.filter((j) => !inApp.has(j.file_number));
  const open = list.filter((j) => j.status === "open"), hold = list.filter((j) => j.status === "hold");
  const mine = open.filter((j) => j.assigned_driver === S.user.id);
  const others = isOwner() ? open.filter((j) => j.assigned_driver !== S.user.id) : open.filter((j) => !j.assigned_driver);
  const synced = S.jobs.reduce((m, j) => (j.synced_at > m ? j.synced_at : m), "");
  $("#jobsList").innerHTML = `
    ${mine.length ? `<h3 class="section">Assigned to me (${mine.length})</h3><div class="jobs">${mine.map((j) => jobCard(j)).join("")}</div>` : ""}
    <h3 class="section">${isOwner() ? "Ready for pickup" : "Open — anyone can take"} (${others.length})</h3>
    <div class="jobs">${others.map((j) => jobCard(j)).join("") || `<div class="empty">Nothing waiting.</div>`}</div>
    ${isOwner() && hold.length ? `<details class="holdbox"><summary>On hold in Progi (${hold.length})</summary><div class="jobs">${hold.map((j) => jobCard(j)).join("")}</div></details>` : ""}
    ${synced ? `<p class="muted small">Progi info as of ${esc(dayKey(synced))} ${esc(fmtTime.format(new Date(synced)))}</p>` : ""}`;
  $$("[data-start]").forEach((b) => (b.onclick = () => go("form", b.dataset.start)));
  $$("[data-sheet]").forEach((b) => (b.onclick = () => { S.sheetBack = S.view; go("sheet", b.dataset.sheet); }));
  $$("[data-assign]").forEach((sel) => (sel.onchange = async () => {
    const { error } = await sb.from("progi_jobs").update({ assigned_driver: sel.value || null }).eq("file_number", sel.dataset.assign);
    if (error) return toast(error.message, "err");
    toast(sel.value ? "Assigned to " + driverName(sel.value) : "Unassigned", "ok"); again();
  }));
  autoSyncJobs().then((n) => { if (n && (S.view === "jobs" || (S.view === "dash" && S.dashTab === "topick"))) again(); });
  const rb = $("#jobsRefresh");
  if (rb) rb.onclick = async () => {
    rb.disabled = true;
    try {
      const r = await refreshJobs((d, n) => { $("#jobsMsg").textContent = `Reading Progi ${d}/${n}…`; });
      toast(`Updated ${r.total - r.failed} of ${r.total}`, r.failed ? "err" : "ok");
    } catch (e) { toast(e.message, "err"); }
    again();
  };
}

/** pickup sheet from Progi's towing ticket — everything except the notes (fee approvals etc. stay in the office) */
function openProgiSheet(fn) {
  const w = window.open("", "_blank");
  (async () => {
    let { data: j } = await sb.from("progi_jobs").select("ticket_token").eq("file_number", fn).maybeSingle();
    if (!j?.ticket_token) ({ data: j } = await sb.from("dropoffs").select("ticket_token").eq("file_number", fn).maybeSingle());
    if (!j?.ticket_token) { w?.close(); return toast("No Progi pickup sheet for this file yet.", "err"); }
    const url = PIX_SHEET + encodeURIComponent(j.ticket_token) + "?locale=en";
    if (w) w.location = url; else location.href = url;
  })().catch((e) => { w?.close(); toast(e.message, "err"); });
}
const PIX_SHEET = "https://pix.app.progi.com/towing-ticket/token/";
/** owner's browser fills distances the server could not (map services sometimes block servers) */
const YARD_LL = [44.4541215, -79.1352936];
let distBusy = false;
async function fillDistancesHere(onDone) {
  if (!isOwner() || distBusy || !navigator.onLine) return;
  distBusy = true;
  try {
    const since = dayKey(new Date(Date.now() - 60 * 864e5));
    const [a, b] = await Promise.all([
      sb.from("progi_jobs").select("file_number, shop_address, shop_city, dist_addr").is("distance_km", null).not("shop_address", "is", null).or("status.eq.open,and(status.eq.picked,form_done.eq.false)").limit(80),
      sb.from("dropoffs").select("file_number, pickup_address, pickup_city, dist_addr").is("distance_km", null).not("pickup_address", "is", null).gte("call_date", since).limit(80),
    ]);
    const todo = [...(a.data || []).map((r) => ["progi_jobs", r.file_number, [r.shop_address, r.shop_city], r.dist_addr]),
      ...(b.data || []).map((r) => ["dropoffs", r.file_number, [r.pickup_address, r.pickup_city], r.dist_addr])]
      .map(([t, fn, parts, was]) => ({ t, fn, key: parts.filter(Boolean).join(", "), was })).filter((x) => x.was !== x.key + "|x").slice(0, 40);
    let n = 0;
    for (const x of todo) {
      let ll = null;
      try {
        const g = await (await fetch(`https://photon.komoot.io/api/?limit=1&lat=${YARD_LL[0]}&lon=${YARD_LL[1]}&q=${encodeURIComponent(x.key)}`)).json();
        const c = g?.features?.[0]?.geometry?.coordinates; if (c) ll = [c[1], c[0]];
      } catch { break; }
      if (!ll) { await sb.from(x.t).update({ dist_addr: x.key + "|x" }).eq("file_number", x.fn); continue; }
      try {
        const r = await (await fetch(`https://router.project-osrm.org/route/v1/driving/${YARD_LL[1]},${YARD_LL[0]};${ll[1]},${ll[0]}?overview=false`)).json();
        const m = r?.routes?.[0]?.distance; if (typeof m !== "number") continue;
        await sb.from(x.t).update({ distance_km: Math.round(m / 100) / 10, dist_addr: x.key }).eq("file_number", x.fn);
        n++;
      } catch { break; }
      await new Promise((r) => setTimeout(r, 250));
    }
    if (n && onDone) onDone();
  } finally { distBusy = false; }
}
/** owner only: driving distance from the yard (filled by the server sync) */
const kmChip = (km, from) => (isOwner() && km != null ? `<span class="schip st-km" title="${String(from || "").startsWith("~") ? "On hold: only the town is known" : "Driving distance from the yard"}">🚗 ${String(from || "").startsWith("~") ? "≈ " : ""}${Math.round(+km)} km</span>` : "");
async function renderSheet(fn) {
  const back = () => S.sheetBack === "detail" ? go("detail", S.sheetBackArg) : go(S.sheetBack || "jobs");
  const own = isOwner();
  shell(`<div id="sheet" class="sheet"><div class="muted">Loading pickup sheet…</div></div>`, { title: "Pickup sheet " + fn, back });
  const el = $("#sheet");
  try {
    let { data: j, error } = await sb.from("progi_jobs").select("file_number, ticket_token").eq("file_number", fn).maybeSingle();
    if (error) throw error;
    if (!j) ({ data: j } = await sb.from("dropoffs").select("file_number, ticket_token").eq("file_number", fn).maybeSingle());
    if (!j?.ticket_token) throw new Error("No pickup sheet for this file yet.");
    const res = await fetch(PIX_TICKET + encodeURIComponent(j.ticket_token) + "?locale=en");
    if (!res.ok) throw new Error("Progi has no pickup sheet for this file right now (it may be on hold).");
    const t = await res.json();
    const v = t.vehicle || {}, L = t.pickup?.pickupLocation || {}, A = L.address || {}, P = L.phoneNumber || {}, f = t.fees || {};
    const addr = [A.addressLine1, A.addressLine2, A.city, A.state, A.postalCode].filter(Boolean).join(", ");
    const ph = (x) => x?.number ? `<a href="tel:${esc(String(x.number).replace(/[^\d+]/g, ""))}">${esc(fmtPhone(x.number))}</a>${x.extension ? " ext. " + esc(x.extension) : ""}` : "";
    const alt = typeof L.alternatePhoneNumber === "object" ? L.alternatePhoneNumber : L.alternatePhoneNumber ? { number: L.alternatePhoneNumber } : null;
    const hrs = Object.entries(L.businessHoursSchedule || {}).filter(([, h]) => h).map(([d, h]) => `${d[0].toUpperCase() + d.slice(1, 3)} ${esc(typeof h === "object" ? [h.open || h.from, h.close || h.to].filter(Boolean).join("–") : h)}`);
    const row = (k, val) => (val ? `<tr><th>${k}</th><td>${val}</td></tr>` : "");
    const m2 = (n) => (n == null || n === "" ? "—" : money(+n));
    const pf = f.projectedFees || [];
    const ins = t.insurance || {};
    const instr = [t.pickup?.pickupInstructions?.notes, t.pickup?.pickupInstructions?.specialInstructions, t.specialInstructions].filter((x) => typeof x === "string" && x.trim()).join("\n");
    // everything else Progi puts on the sheet (owner only): insured, adjuster, policy, date of loss…
    const lbl = (k) => k.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (c) => c.toUpperCase());
    const insRows = [];
    const walk = (o, pre) => Object.entries(o || {}).forEach(([k, v]) => {
      if (v && typeof v === "object" && !Array.isArray(v)) return walk(v, k);
      if (v === null || v === "" || Array.isArray(v) || (/id$/i.test(k) && !/claim|policy/i.test(k))) return;
      const val = typeof v === "boolean" ? (v ? "Yes" : "No") : /date/i.test(k) ? String(v).slice(0, 10) : String(v);
      insRows.push([lbl(pre && /^(name|number|firstName|lastName|email)$/i.test(k) ? pre + " " + k : k), val]);
    });
    walk(ins, "");
    const D = t.delivery?.deliveryLocation || {}, DA = D.address || {};
    const dAddr = [D.name, DA.addressLine1, DA.city, DA.state].filter(Boolean).join(", ");
    el.innerHTML = `
      <div class="sheet-head"><div><h2 class="mono">${esc(pixToFile(t.pixNumber || fn))}</h2>
        <div class="muted small">Progi pickup sheet · printed ${esc(dayKey(new Date()))}</div></div>
        <div class="btnrow noprint"><button class="btn sm" id="sheetPrint">🖨 Print / PDF</button>${own ? `<a class="btn ghost sm" target="_blank" rel="noopener" href="https://pix.app.progi.com/towing-ticket/token/${encodeURIComponent(j.ticket_token)}?locale=en">Original Progi sheet ↗</a>` : ""}</div></div>
      ${own && instr ? `<section class="card sheet-note"><h3>Special instructions <small class="muted">(only you see this)</small></h3><p>${esc(instr).replace(/\n/g, "<br>")}</p></section>` : ""}
      <section class="card"><h3>Vehicle</h3><table class="skv">
        ${row("Vehicle", esc([v.year, v.make, v.model].filter(Boolean).join(" ")))}
        ${row("VIN", `<span class="mono">${esc(v.identificationNumber?.number || "")}</span>`)}
        ${row("Odometer", v.odomRead ? esc(v.odomRead + " " + (v.odomUnit || "")) : "")}${row("Plate", esc(v.licensePlate || ""))}
      </table></section>
      <section class="card"><h3>Pick up at</h3><table class="skv">
        ${row("Name", `<b>${esc(L.name || "")}</b>`)}
        ${row("Address", addr ? `<a href="https://maps.google.com/?q=${encodeURIComponent(addr)}" target="_blank" rel="noopener">${esc(addr)}</a>` : "")}
        ${row("Phone", ph(P))}${row("Other phone", ph(alt))}${row("Hours", hrs.join(" · "))}
        ${row("Available from", esc(t.callDate ? String(t.callDate).slice(0, 10) : ""))}
      </table></section>
      <section class="card"><h3>Fees to pay</h3><table class="skv">
        ${row("Towing", m2(f.towing))}${row("Other", m2(f.other))}
        ${row("Storage", f.storage ? `${m2(f.storage.amount)} / day${f.storage.startDate ? " from " + esc(f.storage.startDate) : ""}` : "")}
      </table>
      ${pf.length ? `<table class="tbl small"><thead><tr><th>If picked up on</th><th>Towing</th><th>Storage</th><th>Other</th><th>Before tax</th><th>Total</th></tr></thead><tbody>
        ${pf.map((p) => `<tr><td class="nowrap">${esc(String(p.date || "").slice(0, 10))}</td><td>${m2(p.totalTowing)}</td><td class="small">${esc(String(p.totalStorage ?? ""))}</td><td>${m2(p.totalOther)}</td><td>${m2(p.beforeTaxes)}</td><td><b>${m2(p.total)}</b></td></tr>`).join("")}
      </tbody></table>` : ""}</section>
      ${dAddr ? `<section class="card"><h3>Deliver to</h3><table class="skv">${row("Place", esc(dAddr))}</table></section>` : ""}
      <section class="card"><h3>Insurance</h3><table class="skv">
        ${own ? insRows.map(([k, v]) => row(esc(k), esc(v))).join("") || row("Insurer", "—")
          : row("Insurer", esc(ins.insurer?.insurerName || "")) + row("Claim #", esc(ins.claim?.claimNumber || ""))}
      </table></section>`;
    $("#sheetPrint").onclick = () => window.print();
  } catch (e) { el.innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
}

async function loadDrivers() {
  const { data } = await sb.from("profiles").select("*").order("full_name");
  S.drivers = data || [];
}
const driverName = (id) => S.drivers.find((d) => d.id === id)?.full_name || "—";

async function loadDash() { await Promise.all([loadStats(), loadList()]); }

async function loadStats() {
  const since7 = torontoMidnight(6), today0 = torontoMidnight(0);
  const [{ data: wk }, { count: pending }, { data: expiring }, { data: queued }, { data: paidRows }] = await Promise.all([
    sb.from("pickups").select("picked_up_at, paid, amount, payment_type").gte("picked_up_at", since7),
    sb.from("pickups").select("id", { count: "exact", head: true }).neq("progi_status", "submitted"),
    sb.from("pickups").select("id, file_number, recorded_at").neq("progi_status", "submitted")
      .lt("recorded_at", new Date(Date.now() - 10 * 864e5).toISOString()).order("recorded_at").limit(20),
    sb.from("pickups").select("id, file_number").eq("progi_status", "queued").order("picked_up_at").limit(50),
    // paid today = picked up today OR entered today (a car picked up earlier but entered today still counts)
    sb.from("pickups").select("id, amount, payment_type").eq("paid", true).or(`picked_up_at.gte.${today0},recorded_at.gte.${today0}`),
  ]);
  const rows = wk || [];
  const today = rows.filter((r) => r.picked_up_at >= today0);
  const paidToday = paidRows || [];
  const sum = paidToday.reduce((a, r) => a + Number(r.amount || 0), 0);
  const by = PAY_TYPES.map(([v, l]) => [l, paidToday.filter((r) => r.payment_type === v).reduce((a, r) => a + Number(r.amount || 0), 0)]).filter(([, a]) => a > 0);
  const el = $("#stats"); if (!el) return;
  el.innerHTML = `
    <div class="stat"><small>Today</small><b>${today.length}</b><span>pickups</span></div>
    <div class="stat"><small>Last 7 days</small><b>${rows.length}</b><span>pickups</span></div>
    <div class="stat wide"><small>Paid today</small><b>${money(sum)}</b><span>${by.length ? by.map(([l, a]) => `${l} ${money(a)}`).join(" · ") : "nothing paid"}</span></div>
    <div class="stat ${pending ? "alert" : ""}" id="pendTile" role="button"><small>Not in Progi yet</small><b>${pending ?? "–"}</b><span>tap to show</span></div>
    ${(queued || []).length ? `<div class="stat wide queue" id="queueTile" role="button"><small>📤 Progi upload queue</small><b>${queued.length}</b><span>${queued.map((r) => esc(r.file_number)).join(" · ")} — ask Claude: “upload the Progi queue”</span></div>` : ""}`;
  const qt = $("#queueTile"); if (qt) qt.onclick = () => { S.dashTab = "all"; S.filters.progi = "queued"; S.filters.range = "all"; S.filters.from = S.filters.to = ""; renderDash(); };
  $("#pendTile").onclick = () => { S.dashTab = "all"; S.filters.progi = "notsub"; S.filters.range = "all"; S.filters.from = S.filters.to = ""; renderDash(); };
  const al = $("#alerts");
  if (al) al.innerHTML = (expiring || []).length
    ? `<div class="alertbox">⚠ ${expiring.length} pickup${expiring.length > 1 ? "s are" : " is"} 10+ days old and still not in Progi. Photos and invoice are auto-deleted at 14 days: ${expiring.map((r) => `<a href="#" data-open="${r.id}">${esc(r.file_number)}</a>`).join(", ")}</div>` : "";
  $$("#alerts [data-open]").forEach((a) => (a.onclick = (e) => { e.preventDefault(); go("detail", a.dataset.open); }));
}

// "MT-A6455", "MTA 6455", "mt 6455", "A-6455", "6455" … all mean file 6455: keep just the number
const normSearch = (t) => String(t || "").toLowerCase()
  .replace(/(^|[^a-z0-9])(?:m\s*-?\s*t?|t)?\s*-?\s*a?\s*-?\s*(\d{4,5})(?![0-9])/g, "$1 $2 ")
  .split(/\s+/).map((w) => w.replace(/[^a-z0-9]/g, "")).filter(Boolean).slice(0, 6);

function sortTh(key, label, cls = "") {
  const fl = S.filters, on = fl.sort === key;
  return `<th class="sortable ${cls} ${on ? "on" : ""}" data-sort="${key}" title="Sort">${label} <span class="arrow">${on ? (fl.asc ? "▲" : "▼") : "↕"}</span></th>`;
}

async function loadList() {
  const fl = S.filters;
  let q = sb.from("pickups").select("*").order(fl.sort || "picked_up_at", { ascending: !!fl.asc }).order("picked_up_at", { ascending: false }).limit(500);
  if (fl.from || fl.to) {
    if (fl.from) q = q.gte("picked_up_at", torontoDayStart(fl.from));
    if (fl.to) q = q.lt("picked_up_at", torontoDayStart(fl.to, 1));
  } else if (fl.range !== "all") q = q.gte("picked_up_at", torontoMidnight(fl.range === "0" ? 0 : +fl.range - 1));
  if (fl.driver) q = q.eq("driver_id", fl.driver);
  if (fl.pay === "none") q = q.eq("paid", false); else if (fl.pay) q = q.eq("payment_type", fl.pay);
  const pg = tabProgi();
  const jobsOnly = pg === "topick" || pg === "hold" || pg === "progi";
  if (pg === "notsub") q = q.neq("progi_status", "submitted");
  else if (pg && !jobsOnly) q = q.eq("progi_status", pg);
  // every word must match somewhere (file #, VIN, year, make, model, shop, colour, type); dashes/spaces ignored
  for (const w of normSearch(fl.q)) q = q.ilike("search_text", `%${w}%`);
  // the "Dashboard" tab also lists Progi files not picked up yet (open + on hold)
  const wantJobs = S.dashTab === "all" && (!pg || pg === "topick" || pg === "hold") && !fl.pay;
  const wantPicked = S.dashTab === "all" && (!pg || pg === "progi") && !fl.pay && !fl.driver;
  const [{ data, error }, jobs, pickedAll] = await Promise.all([
    jobsOnly ? Promise.resolve({ data: [] }) : q,
    wantJobs ? jobsForList(pg, fl) : Promise.resolve([]),
    wantPicked ? loadPicked().catch(() => []) : Promise.resolve([]),
  ]);
  // Progi picked-up files that aren't in the app, same date range + search
  const inList = new Set((data || []).map((p) => p.file_number));
  const pfrom = fl.from || (fl.range !== "all" && !fl.to ? dayKey(torontoMidnight(fl.range === "0" ? 0 : +fl.range - 1)) : "");
  const words = normSearch(fl.q);
  const picked = pickedAll.filter((r) => !r.app && !inList.has(r.file_number)
    && (!pfrom || (r.picked_date || "") >= pfrom) && (!fl.to || (r.picked_date || "") <= fl.to)
    && (!words.length || words.every((w) => [r.file_number, r.year, r.make, r.model, r.vin].join(" ").toLowerCase().replace(/[^a-z0-9]/g, "").includes(w))))
    .sort((a, b) => String(b.picked_date).localeCompare(String(a.picked_date)));
  const el = $("#list"); if (!el) return;
  if (error) { el.innerHTML = `<div class="empty">Couldn't load: ${esc(error.message)}</div>`; return; }
  S.list = data;
  S.allRows = [
    ...jobs.map((j) => ({ file: j.file_number, car: [j.year, j.make, j.model].filter(Boolean).join(" "), color: "", vin: j.vin || "", date: j.status === "hold" ? "on hold" : "to pick up" })),
    ...data.map((p) => ({ file: p.file_number, car: [p.year, p.make, p.model].filter(Boolean).join(" "), color: p.color || "", vin: p.vin || "", date: dayKey(p.picked_up_at || p.recorded_at) })),
    ...picked.map((r) => ({ file: r.file_number, car: [r.year, r.make, r.model].filter(Boolean).join(" "), color: "", vin: r.vin || "", date: r.picked_date || "" })),
  ];
  if (!data.length && !jobs.length && !picked.length) { el.innerHTML = `<div class="empty">Nothing matches.</div>`; return; }
  el.innerHTML = `
    <table class="tbl">
      <thead><tr>${sortTh("file_number", "File #")}<th>Vehicle</th><th>Driver</th>${sortTh("picked_up_at", "Pickup date")}${sortTh("amount", "Paid", "r")}<th>Progi</th><th>QuickBooks</th><th>Files</th></tr></thead>
      <tbody>${jobs.map(jobRow).join("")}${data.map((p) => `<tr data-open="${p.id}">
        <td class="mono fileno"><b>${esc(p.file_number)}</b>${p.extras?.length ? ` <small class="muted">${p.extras.join(" ")}</small>` : ""}${p.draft ? ` <span class="pill red">Draft</span>` : ""}</td>
        <td>${esc([p.year, p.make, p.model].filter(Boolean).join(" "))}${p.burned ? ` <span class="pill red">Burned</span>` : ""}<small class="muted block">${esc([p.color, p.vehicle_type, p.drive_type].filter(Boolean).join(" · "))}${p.shop_name ? " · " + esc(p.shop_name) : ""}</small></td>
        <td>${esc(driverName(p.driver_id))}</td>
        <td class="nowrap">${(() => { const d = p.picked_up_at || p.recorded_at; return d ? `<b>${dayKey(d)}</b>` : "—"; })()}</td>
        <td class="r">${p.paid ? `<b>${money(p.amount)}</b><small class="muted block">${PAY_LABEL[p.payment_type]}${p.cheque_number ? " #" + esc(p.cheque_number) : ""}</small>` : `<span class="muted">—</span>`}</td>
        <td class="acts">${p.progi_status === "submitted"
          ? `<span class="pill green">Progi ✓</span><button class="mini ghost" data-act="progi_status" data-v="pending" data-id="${p.id}" title="Undo">↺</button>`
          : `${p.progi_status === "queued"
              ? `<button class="mini on" data-act="progi_status" data-v="pending" data-id="${p.id}" title="Take out of the upload queue">📤 In queue ✕</button>`
              : `<button class="mini" data-act="progi_status" data-v="queued" data-id="${p.id}" data-photos="${p.photo_paths?.length || 0}">📤 Upload to Progi</button>`}
             <button class="mini ghost" data-act="progi_status" data-v="submitted" data-id="${p.id}">✓ Submitted</button>`}</td>
        <td class="acts">${p.qb_status === "done"
          ? `<span class="pill green">QB ✓</span><button class="mini ghost" data-act="qb_status" data-v="pending" data-id="${p.id}" title="Undo">↺</button>`
          : `<button class="mini" data-act="qb_status" data-v="done" data-id="${p.id}">✓ QB done</button>`}</td>
        <td class="nowrap">${p.invoice_path ? "📄" : p.paid ? `<span title="No invoice" class="warnc">!</span>` : ""} ${p.photo_paths?.length ? "📷" + p.photo_paths.length : ""}</td>
      </tr>`).join("")}${picked.map(progiPickedRow).join("")}</tbody>
    </table>
    <p class="listtotal">${jobs.length ? `${jobs.filter((j) => j.status === "open").length} to pick up · ${jobs.filter((j) => j.status === "hold").length} on hold · ` : ""}${data.length}${data.length === 500 ? "+ (showing newest 500)" : ""} in the app${picked.length ? ` · ${picked.length} more picked up (Progi only)` : ""}${(() => {
      const paid = data.filter((p) => p.paid);
      if (!paid.length) return "";
      const sum = paid.reduce((a, p) => a + Number(p.amount || 0), 0);
      const by = PAY_TYPES.map(([v, l]) => [l, paid.filter((p) => p.payment_type === v).reduce((a, p) => a + Number(p.amount || 0), 0)]).filter(([, a]) => a > 0);
      return ` · <b>Paid total ${money(sum)}</b> <span class="muted">(${paid.length} paid${by.length ? ": " + by.map(([l, a]) => `${l} ${money(a)}`).join(" · ") : ""})</span>`;
    })()}</p>`;
  $$("[data-sort]", el).forEach((h) => (h.onclick = () => {
    const k = h.dataset.sort;
    if (fl.sort === k) fl.asc = !fl.asc; else { fl.sort = k; fl.asc = k === "file_number"; }
    loadList();
  }));
  $$("[data-open]", el).forEach((r) => (r.onclick = (e) => { if (!e.target.closest("[data-act]")) go("detail", r.dataset.open); }));
  $$("[data-pixdone]", el).forEach((b) => (b.onclick = (e) => { e.stopPropagation(); markPixDone(b.dataset.pixdone, b).then((ok) => ok && loadList()); }));
  $$("[data-new]", el).forEach((r) => (r.onclick = (e) => { if (!e.target.closest("[data-pixdone]")) go("form", r.dataset.new); }));
  $$("[data-jobrow]", el).forEach((r) => (r.onclick = () => { if (r.dataset.st === "open") go("form", r.dataset.jobrow); else toast("On hold in Progi — can't pick up yet", "err"); }));
  $$("[data-act]", el).forEach((b) => (b.onclick = async (e) => {
    e.stopPropagation();
    const { act, v, id } = b.dataset;
    if (act === "progi_status" && v === "queued" && +b.dataset.photos < PROGI_MIN_PHOTOS &&
        !confirm(`Only ${b.dataset.photos} photos (Progi needs ${PROGI_MIN_PHOTOS}). Add to the upload queue anyway?`)) return;
    if (act === "progi_status" && v === "submitted" && !confirm("Mark this file as submitted in Progi?")) return;
    b.disabled = true;
    const { error } = await sb.from("pickups").update({ [act]: v }).eq("id", id);
    if (error) { b.disabled = false; return toast(error.message, "err"); }
    toast({ queued: "Added to the Progi upload queue", submitted: "Marked submitted to Progi", done: "Marked done in QuickBooks", pending: "Undone" }[v] || "Saved", "ok");
    loadDash();
  }));
}

/** Progi files not in the app yet, filtered like the pickup list */
async function jobsForList(pg, fl) {
  try { await loadJobs(true); } catch { return []; }
  const fns = (S.jobs || []).map((j) => j.file_number);
  const { data: done } = fns.length ? await sb.from("pickups").select("file_number").in("file_number", fns) : { data: [] };
  const inApp = new Set((done || []).map((r) => r.file_number));
  const words = normSearch(fl.q);
  return (S.jobs || []).filter((j) => !inApp.has(j.file_number))
    .filter((j) => (pg === "topick" ? j.status === "open" : pg === "hold" ? j.status === "hold" : true))
    .filter((j) => !fl.driver || j.assigned_driver === fl.driver)
    .filter((j) => {
      if (!words.length) return true;
      const t = [j.file_number, j.year, j.make, j.model, j.vin, j.shop_name, j.shop_city].join(" ").toLowerCase().replace(/[^a-z0-9]/g, "");
      return words.every((w) => t.includes(w));
    })
    .sort((a, b) => (a.status === b.status ? String(a.due_date || "9").localeCompare(String(b.due_date || "9")) : a.status === "open" ? -1 : 1));
}
function jobRow(j) {
  const today = dayKey(new Date()), late = j.status === "open" && j.due_date && j.due_date < today;
  return `<tr class="jobrow ${j.status}" data-jobrow="${esc(j.file_number)}" data-st="${j.status}">
    <td class="mono fileno"><b>${esc(j.file_number)}</b></td>
    <td>${esc([j.year, j.make, j.model].filter(Boolean).join(" "))}<small class="muted block">${esc([j.shop_name, j.shop_city].filter(Boolean).join(" · "))}</small></td>
    <td>${j.assigned_driver ? esc(driverName(j.assigned_driver)) : `<span class="muted">—</span>`}</td>
    <td class="nowrap">${j.status === "hold" ? `<span class="muted">—</span>` : j.due_date ? `<small class="${late ? "latec" : "muted"}">${late ? "Late · " : ""}due ${esc(j.due_date)}</small>` : "—"}</td>
    <td class="r">${j.est_total != null && +j.est_total > 0 ? `<span class="muted">≈ ${money(j.est_total)}</span>` : `<span class="muted">—</span>`}</td>
    <td><span class="pill ${j.status === "hold" ? "" : late ? "red" : "amber"}">${j.status === "hold" ? "On hold" : "To pick up"}</span></td>
    <td></td>
    <td class="nowrap">${j.status === "open" ? `<button class="mini">Start →</button>` : ""}</td>
  </tr>`;
}
function progiPickedRow(r) {
  const [lbl, cls] = PIX_ST[r.pix_status] || [r.pix_status || "—", ""];
  return `<tr class="pixrow" data-new="${esc(r.file_number)}" title="Tap to start: photos, invoice, condition">
    <td class="mono fileno"><b>${esc(r.file_number)}</b></td>
    <td>${esc([r.year, r.make, r.model].filter(Boolean).join(" "))}<small class="muted block mono">${esc(r.vin || "")}</small></td>
    <td><span class="muted">—</span></td>
    <td class="nowrap"><b>${esc(r.picked_date || "—")}</b></td>
    <td class="r"><span class="muted">—</span></td>
    <td class="acts"><span class="pill ${cls}">${esc(lbl)}</span>${r.form_done ? ` <span class="pill green">Progi ✓</span>` : ` <small class="latec">form to complete</small>${isOwner() ? ` <button class="mini ghost" data-pixdone="${esc(r.file_number)}" title="Already submitted directly in Progi">✓ Submitted</button>` : ""}`}</td>
    <td></td><td class="nowrap">${r.form_done ? "" : `<button class="mini">Start →</button>`}</td>
  </tr>`;
}
const pickedLines = () => S.dashTab === "all" && S.view === "dash" ? (S.allRows || []) : (S.dashTab === "picked" || S.view === "yard")
  ? (S.pickedRows || []).map((r) => ({ file: r.file_number, car: [r.year, r.make, r.model].filter(Boolean).join(" "), color: r.app?.color || "", vin: r.vin || "", date: r.picked_date || "" }))
  : (S.list || []).map((p) => ({
      file: p.file_number, car: [p.year, p.make, p.model].filter(Boolean).join(" "), color: p.color || "",
      vin: p.vin || "", date: dayKey(p.picked_up_at || p.recorded_at),
    }));
async function copyPickedList() {
  const rows = pickedLines();
  if (!rows.length) return toast("Nothing to copy", "err");
  const text = `${S.view === "dash" && S.dashTab === "submitted" ? "Submitted" : S.view === "dash" && S.dashTab === "all" ? "Cars" : "Picked up"} — ${rows.length} car${rows.length > 1 ? "s" : ""}\n` +
    rows.map((r, i) => `${i + 1}. ${r.file} · ${r.car}${r.color ? " · " + r.color : ""}\n   VIN ${r.vin || "—"} · ${/^\d/.test(r.date) ? "picked up " : ""}${r.date}`).join("\n");
  try { await navigator.clipboard.writeText(text); toast(`Copied ${rows.length} cars — paste it in a text or email`, "ok"); }
  catch { prompt("Copy this list:", text); }
}
function printPickedList() {
  const rows = pickedLines();
  if (!rows.length) return toast("Nothing to print", "err");
  document.getElementById("printFrame")?.remove();
  const fr = document.createElement("iframe");
  fr.id = "printFrame"; fr.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden";
  document.body.appendChild(fr);
  const w = fr.contentWindow;
  w.document.open();
  w.document.write(`<!doctype html><meta charset="utf-8"><title>Picked up cars ${dayKey(new Date())}</title>
    <style>body{font:14px -apple-system,system-ui,sans-serif;margin:24px}h1{font-size:18px;margin:0 0 4px}p{color:#666;margin:0 0 14px}
    table{border-collapse:collapse;width:100%}th,td{border:1px solid #ccc;padding:6px 8px;text-align:left}th{background:#f3f3f3}
    td.mono{font-family:ui-monospace,Menlo,monospace}td.chk{width:70px}</style>
    <h1>Matthews — cars</h1><p>${rows.length} cars · printed ${dayKey(new Date())}</p>
    <table><thead><tr><th>#</th><th>File #</th><th>Vehicle</th><th>Colour</th><th>VIN</th><th>Picked up</th><th>Photos ✓</th></tr></thead><tbody>
    ${rows.map((r, i) => `<tr><td>${i + 1}</td><td class="mono">${esc(r.file)}</td><td>${esc(r.car)}</td><td>${esc(r.color)}</td><td class="mono">${esc(r.vin)}</td><td>${esc(r.date)}</td><td class="chk"></td></tr>`).join("")}
    </tbody></table>`);
  w.document.close();
  setTimeout(() => { try { w.focus(); w.print(); } catch (e) { toast("Couldn't open print: " + e.message, "err"); } }, 300);
}

function exportCsv() {
  const rows = S.list;
  if (!rows.length) return toast("Nothing to export", "err");
  const cols = ["file_number", "pickup_date", "pickup_time", "driver", "vin", "vehicle_type", "year", "make", "model", "drive", "colour", "burned", "shop", "paid", "amount", "hst_included", "payment_type", "card_last4", "cheque_number", "cheque_date", "odometer", "keys", "remote", "good_wheels", "windows_open", "airbags", "extras", "progi_status", "progi_submitted", "quickbooks", "invoice_pdf", "photos", "notes"];
  const cell = (v) => { const s = String(v ?? ""); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const lines = [cols.join(",")].concat(rows.map((p) => [
    p.file_number, dayKey(p.picked_up_at), fmtTime.format(new Date(p.picked_up_at)), driverName(p.driver_id), p.vin, p.vehicle_type, p.year, p.make, p.model, p.drive_type, p.color, p.burned ? "yes" : "no",
    p.shop_name, p.paid ? "yes" : "no", p.paid ? Number(p.amount).toFixed(2) : "", p.paid ? (p.hst_included ? "incl" : "plus") : "",
    PAY_LABEL[p.payment_type] || "", p.card_last4, p.cheque_number, p.cheque_date, p.odometer_unreadable ? "can't read" : p.odometer != null ? `${p.odometer} ${p.odometer_unit || "km"}` : "", p.keys_qty, p.remote_locking == null ? "" : p.remote_locking ? "yes" : "no", p.wheels_good, p.windows_open, (p.airbags || []).join("; "), (p.extras || []).join(" "), p.progi_status,
    p.progi_submitted_at ? dayKey(p.progi_submitted_at) : "", p.qb_status, p.invoice_path ? "yes" : "no", (p.photo_paths || []).length, p.notes,
  ].map(cell).join(",")));
  const blob = new Blob(["﻿" + lines.join("\r\n")], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  const r = S.filters.range;
  a.download = `pickups-${r === "all" ? "all" : r === "0" ? dayKey(new Date()) : "last-" + r + "-days"}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

async function dailyCleanup() {
  const k = "mp-cleanup", today = dayKey(new Date());
  if (localStorage.getItem(k) === today) return;
  try {
    const r = await adminCall({ action: "cleanup" });
    localStorage.setItem(k, today);
    if (r?.photos_deleted || r?.invoices_deleted) console.info("cleanup", r);
  } catch (e) { console.warn("cleanup skipped:", e.message); }
}

// ─────────────────────────────────────────────────────────────── detail
function condHtml(p) {
  const bits = [];
  if (p.odometer_unreadable) bits.push("Odometer: can't read"); else if (p.odometer != null) bits.push(`Odometer: ${Number(p.odometer).toLocaleString("en-CA")} ${p.odometer_unit === "mi" ? "mi" : "km"}`);
  if (p.transmission) bits.push(p.transmission);
  if (p.keys_qty != null) bits.push(`Keys: ${p.keys_qty === 3 ? "3+" : p.keys_qty}${p.remote_locking ? " + remote" : p.remote_locking === false ? " (no remote)" : ""}`);
  if (p.wheels_good != null) bits.push(`Good wheels: ${p.wheels_good}`);
  if (p.windows_open) bits.push(`Windows open/broken: ${p.windows_open}`);
  if (p.airbags?.length) bits.push(`Airbags: ${p.airbags.join(", ")}`);
  if (p.equipment?.length) bits.push(`Equipment: ${p.equipment.join(", ")}`);
  if (p.broken_parts?.length) bits.push(`Broken: ${p.broken_parts.join(", ")}`);
  if (p.missing_parts?.length || p.missing_other) bits.push(`Missing: ${[...(p.missing_parts || []), p.missing_other].filter(Boolean).join(", ")}`);
  const sp = p.vehicle_specs;
  if (sp) bits.push([sp.trim, sp.liters && sp.liters + "L", sp.cylinders && sp.cylinders + " cyl", sp.fuel].filter(Boolean).join(" · "));
  return bits.length ? `<ul class="cond-list">${bits.map((b) => `<li>${esc(b)}</li>`).join("")}</ul>` : "";
}
function feesHtml(p) {
  const fa = p.fees_ai;
  if (!fa) return p.invoice_path ? `<button class="btn sm" id="feesAiBtn">Read invoice amounts (AI)</button>` : "";
  const row = (l, v) => v == null || v === "" ? "" : `<div><small>${esc(l)}</small><b>${typeof v === "number" ? money(v) : esc(v)}</b></div>`;
  return `<div class="kv fees">
    ${row("Towing", fa.towing)}${row("Daily storage", fa.daily_storage)}${row("Storage days", fa.storage_days != null ? String(fa.storage_days) : "")}${row("Total storage", fa.total_storage)}
    ${(fa.other || []).map((o) => row(o.description || "Other", o.amount)).join("")}
    ${row("Before tax", fa.subtotal)}${row("HST", fa.tax)}${row("Total", fa.total)}
  </div>${fa.note ? `<p class="hint">${esc(fa.note)}</p>` : ""}<button class="btn sm ghost" id="feesAiBtn">Read again (AI)</button>`;
}
async function renderDetail(id) {
  shell(`<div class="muted">Loading…</div>`, { title: "Pickup", back: () => go(isOwner() ? "dash" : "home") });
  const { data: p, error } = await sb.from("pickups").select("*").eq("id", id).maybeSingle();
  if (error || !p) { $(".main").innerHTML = `<div class="empty">Not found${error ? ": " + esc(error.message) : ""}.</div>`; return; }
  if (isManager() && !S.drivers.length) await loadDrivers();
  const dj = isOwner() ? (await sb.from("progi_jobs").select("distance_km, dist_addr").eq("file_number", p.file_number).maybeSingle()).data : null;
  const canEdit = isOwner() || (isManager() && p.progi_status !== "submitted") || (p.driver_id === S.user.id && (isToday(p.recorded_at) || p.progi_status !== "submitted"));
  const veh = [p.year, p.make, p.model].filter(Boolean).join(" ");

  shell(`
    <section class="card head">
      <div class="headrow"><h2 class="mono">${esc(p.file_number)}</h2>${progiPill(p)}${kmChip(dj?.distance_km, dj?.dist_addr)}<button class="btn ghost sm" id="detSheet">📄 Pickup sheet</button>${isOwner() ? (p.qb_status === "done" ? `<span class="pill green">QuickBooks ✓</span>` : p.paid ? `<span class="pill">QB pending</span>` : "") : ""}</div>
      <div>${esc(veh)} · ${esc([p.color, p.vehicle_type, p.drive_type].filter(Boolean).join(" · "))} ${p.burned ? `<span class="pill red">Burned</span>` : ""}</div>
      ${p.vin ? `<div class="mono small">VIN ${esc(p.vin)}</div>` : ""}
      <div class="muted small">Picked up ${whenLabel(p.picked_up_at || p.recorded_at)} · ${esc(isManager() ? driverName(p.driver_id) : S.me.full_name)}${p.shop_name ? " · from " + esc(p.shop_name) : ""}</div>
      <div class="kv">
        <div><small>Payment</small><b>${p.paid ? `${money(p.amount)} ${p.hst_included ? "incl. HST" : "+ HST"}` : "None"}</b>${p.paid ? `<span>${PAY_LABEL[p.payment_type]}${p.card_last4 ? " ••" + esc(p.card_last4) : ""}${p.cheque_number ? " #" + esc(p.cheque_number) : ""}${p.cheque_date ? " · dated " + esc(p.cheque_date) : ""}</span>` : ""}</div>
        <div><small>Extras</small><b>${p.extras?.length ? p.extras.map((x) => EXTRAS.find((e) => e[0] === x)?.[1] + ` (${x})`).join(", ") : "—"}</b></div>
      </div>
      ${p.progi_note && p.progi_status !== "submitted" ? `<p class="note warnbox">${esc(p.progi_note)}</p>${isOwner() && isAmtWarn(p) ? `<div class="btnrow"><button class="btn primary" id="sendAnyway">⚠ Doesn't match Progi — send anyway</button></div>` : ""}` : ""}
      ${p.notes ? `<p class="note">${esc(p.notes)}</p>` : ""}
      ${condHtml(p)}
    </section>

    <section class="card">
      <h3>Shop invoice</h3>
      ${isOwner() && p.paid ? feesHtml(p) : ""}
      ${p.invoice_path ? `<div class="btnrow"><button class="btn" id="openPdf">Open PDF</button><button class="btn ghost" id="dlPdf">Download ${esc(p.file_number)}.pdf</button></div>`
        : p.invoice_purged_at ? `<p class="muted">Auto-deleted ${fmtShort.format(new Date(p.invoice_purged_at))}.</p>` : `<p class="muted">${p.paid ? "⚠ No invoice attached." : "No invoice."}</p>`}
      <h3>Photos ${p.photo_paths?.length ? `<span class="muted">(${p.photo_paths.length})</span>` : ""}</h3>
      ${p.photo_paths?.length ? `<div class="photos gallery">${p.photo_paths.map((x) => `<div class="ph" data-path="${esc(x)}"><div class="phload"></div></div>`).join("")}</div>`
        : `<p class="muted">${p.photos_purged_at ? "Auto-deleted " + fmtShort.format(new Date(p.photos_purged_at)) + "." : "No photos."}</p>`}
    </section>

    ${isOwner() ? `
    <section class="card stack">
      <h3>Office</h3>
      <div class="btnrow">
        ${p.progi_status === "submitted"
          ? `<button class="btn ghost" id="progiBtn" data-v="pending">Undo Progi (submitted ${fmtShort.format(new Date(p.progi_submitted_at))})</button>`
          : p.progi_status === "queued"
          ? `<button class="btn ghost" id="queueBtn" data-v="pending">📤 In Progi upload queue — cancel</button>
             <button class="btn" id="progiBtn" data-v="submitted">Mark as submitted to Progi</button>`
          : `<button class="btn primary" id="queueBtn" data-v="queued">📤 Upload to Progi</button>
             <button class="btn" id="progiBtn" data-v="submitted">Mark as submitted to Progi</button>`}
        ${p.qb_status === "done"
          ? `<button class="btn ghost" id="qbBtn" data-v="pending">Undo QuickBooks (${fmtShort.format(new Date(p.qb_done_at))})</button>`
          : `<button class="btn" id="qbBtn" data-v="done">Mark entered in QuickBooks</button>`}
      </div>
      <div id="delBox"><button class="btn danger ghost" id="delBtn">Delete pickup…</button></div>
    </section>` : ""}

    ${!isOwner() && canEdit && p.progi_status !== "submitted" ? `<section class="card stack"><div class="btnrow">${p.progi_status === "queued"
      ? `<button class="btn ghost" id="drvQueue" data-v="pending">📤 Sent to the office for Progi — take back</button>`
      : `<button class="btn primary" id="drvQueue" data-v="queued">📤 Done — send to Progi</button>`}</div>
      <p class="muted small">Tap when photos (and invoice) are complete. You can still edit until it is submitted.</p></section>` : ""}
    ${canEdit ? `<section class="card"><h3>Edit</h3><div id="editMount"></div></section>`
      : `<p class="muted small center">Already submitted to Progi. Ask the office for changes.</p>`}

    ${isOwner() ? `<section class="card"><h3>History</h3><div id="hist" class="muted small">Loading…</div></section>` : ""}
  `, { title: p.file_number, back: () => go(isOwner() ? "dash" : "home") });

  loadThumbs($(".main"));
  $("#detSheet").onclick = () => { S.sheetBack = "detail"; S.sheetBackArg = p.id; go("sheet", p.file_number); };
  if (p.invoice_path) {
    $("#openPdf").onclick = async () => { const w = window.open("", "_blank"); try { const u = await signedUrl(p.invoice_path); if (w) w.location = u; else location.href = u; } catch (e) { w?.close(); toast(e.message, "err"); } };
    $("#dlPdf").onclick = async () => { try { location.href = await signedUrl(p.invoice_path, `${p.file_number}.pdf`); } catch (e) { toast(e.message, "err"); } };
  }
  if (canEdit) renderForm(p, { mount: $("#editMount"), onSaved: () => go(isOwner() ? "dash" : "home") });
  const sa = $("#sendAnyway");
  if (sa) sa.onclick = async () => { if (await sendAnyway(p)) renderDetail(p.id); };
  const dq = $("#drvQueue");
  if (dq) dq.onclick = async () => {
    const v = dq.dataset.v;
    if (v === "queued" && p.draft) return toast("Finish the draft first: fill the missing fields and tap Save changes", "err");
    if (v === "queued" && (p.photo_paths?.length || 0) < PROGI_MIN_PHOTOS && !confirm(`Only ${p.photo_paths?.length || 0} photos (Progi needs ${PROGI_MIN_PHOTOS}). Send anyway?`)) return;
    const { error: e } = await sb.from("pickups").update({ progi_status: v }).eq("id", p.id);
    if (e) return toast(e.message, "err");
    toast(v === "queued" ? "Sent — the office will submit it to Progi" : "Taken back", "ok"); renderDetail(p.id);
  };

  if (!isOwner()) return;
  const aiBtn = $("#feesAiBtn");
  if (aiBtn) aiBtn.onclick = async () => {
    aiBtn.disabled = true; aiBtn.textContent = "Reading invoice…";
    try { await adminCall({ action: "invoiceRead", id: p.id }); toast("Invoice read ✓", "ok"); renderDetail(p.id); }
    catch (e) { toast(e.message, "err"); aiBtn.disabled = false; aiBtn.textContent = "Read invoice amounts (AI)"; }
  };
  const setField = async (patch, msg) => {
    const { error: e } = await sb.from("pickups").update(patch).eq("id", p.id);
    if (e) return toast(e.message, "err");
    toast(msg, "ok"); renderDetail(p.id);
  };
  $("#progiBtn").onclick = (e) => setField({ progi_status: e.target.dataset.v }, e.target.dataset.v === "submitted" ? "Marked submitted to Progi" : "Set back to pending");
  const qb = $("#queueBtn");
  if (qb) qb.onclick = (e) => {
    const v = e.target.dataset.v;
    if (v === "queued" && (p.photo_paths?.length || 0) < PROGI_MIN_PHOTOS && !confirm(`Only ${p.photo_paths?.length || 0} photos (Progi needs ${PROGI_MIN_PHOTOS}). Add to the upload queue anyway?`)) return;
    setField({ progi_status: v }, v === "queued" ? "Added to the Progi upload queue" : "Removed from the upload queue");
  };
  $("#qbBtn").onclick = (e) => setField({ qb_status: e.target.dataset.v }, e.target.dataset.v === "done" ? "Marked done in QuickBooks" : "Set back to pending");
  $("#delBtn").onclick = () => {
    $("#delBox").innerHTML = `<div class="confirm">Delete <b>${esc(p.file_number)}</b> and its files? This can't be undone.
      <div class="btnrow"><button class="btn danger" id="delYes">Yes, delete</button><button class="btn ghost" id="delNo">Cancel</button></div></div>`;
    $("#delNo").onclick = () => renderDetail(p.id);
    $("#delYes").onclick = async () => {
      const files = [...(p.photo_paths || []), p.invoice_path].filter(Boolean);
      const { error: e } = await sb.from("pickups").delete().eq("id", p.id);
      if (e) return toast(e.message, "err");
      if (files.length) await sb.storage.from(BUCKET).remove(files);
      toast("Deleted", "ok"); go("dash");
    };
  };

  const { data: hist } = await sb.from("audit_log").select("*").eq("pickup_id", p.id).order("changed_at", { ascending: false }).limit(50);
  const hide = new Set(["updated_at", "photo_paths", "invoice_path", "client_id", "id", "created_at"]);
  $("#hist").innerHTML = (hist || []).map((h) => {
    const who = driverName(h.changed_by) === "—" ? "system" : driverName(h.changed_by);
    let what = h.action === "insert" ? "created" : h.action === "delete" ? "deleted" : "";
    if (h.action === "update") {
      what = Object.entries(h.changes || {}).filter(([k]) => !hide.has(k))
        .map(([k, [a, b]]) => `${k.replace(/_/g, " ")}: <s>${esc(fmtVal(a))}</s> → <b>${esc(fmtVal(b))}</b>`).join("; ");
      if (!what) what = "files updated";
    }
    return `<div class="hrow"><span>${whenLabel(h.changed_at)} · ${esc(who)}</span><span>${what}</span></div>`;
  }).join("") || "No history.";
}
const fmtVal = (v) => v == null ? "—" : Array.isArray(v) ? v.join(" ") || "—" : typeof v === "string" && /^\d{4}-\d\d-\d\dT/.test(v) ? whenLabel(v) : String(v);

// ─────────────────────────────────────────────────────────────── drivers (owner)
async function renderDrivers() {
  shell(`
    <section class="card stack">
      <h3>Add driver</h3>
      <form id="addDrv" class="stack">
        <div class="row2">
          <label class="field"><span>Full name</span><input name="full_name" required></label>
          <label class="field"><span>Phone</span><input name="phone" inputmode="tel"></label>
        </div>
        <div class="row2">
          <label class="field"><span>Username (for sign in)</span><input name="username" autocapitalize="none" autocorrect="off" spellcheck="false" placeholder="mike" required></label>
          <label class="field"><span>Password (min 6)</span><input name="password" required minlength="6"></label>
        </div>
        <p class="err-text" id="drvErr"></p>
        <button class="btn primary" type="submit">Add driver</button>
      </form>
    </section>
    <section class="card"><h3>Drivers</h3><div id="drvList" class="muted">Loading…</div></section>`, { title: "Drivers" });

  $("#addDrv").onsubmit = async (e) => {
    e.preventDefault();
    const fd = Object.fromEntries(new FormData(e.target));
    const b = e.target.querySelector("button"); b.disabled = true;
    try {
      await adminCall({ action: "create_driver", ...fd, username: fd.username.trim().toLowerCase() });
      toast(`Added ${fd.full_name}. Sign in: ${fd.username.trim().toLowerCase()}`, "ok");
      renderDrivers();
    } catch (err) { $("#drvErr").textContent = err.message; b.disabled = false; }
  };
  await loadDrivers();
  $("#drvList").innerHTML = S.drivers.map((d) => `
    <div class="drv ${d.active ? "" : "off"}" data-id="${d.id}">
      <div><b>${esc(d.full_name)}</b> ${d.role === "owner" ? `<span class="pill">Owner</span>` : ""} ${d.active ? "" : `<span class="pill red">Off</span>`}
        <div class="muted small">sign-in: <span class="mono">${esc(d.username)}</span>${d.phone ? " · " + esc(d.phone) : ""}</div></div>
      <div class="btnrow">
        <button class="btn sm ghost" data-act="pw">Reset password</button>
        ${d.role === "owner" ? "" : `<button class="btn sm ${d.active ? "ghost danger" : ""}" data-act="toggle">${d.active ? "Turn off" : "Turn on"}</button>`}
      </div>
      <div class="pwbox" hidden><input placeholder="New password (min 6)" minlength="6"><button class="btn sm primary" data-act="pwsave">Save</button></div>
    </div>`).join("");
  $("#drvList").onclick = async (e) => {
    const b = e.target.closest("[data-act]"); if (!b) return;
    const row = b.closest(".drv"), id = row.dataset.id, d = S.drivers.find((x) => x.id === id);
    try {
      if (b.dataset.act === "pw") { row.querySelector(".pwbox").hidden = false; row.querySelector(".pwbox input").focus(); }
      if (b.dataset.act === "pwsave") {
        const pw = row.querySelector(".pwbox input").value;
        await adminCall({ action: "reset_password", id, password: pw });
        toast(`Password changed for ${d.full_name}`, "ok"); renderDrivers();
      }
      if (b.dataset.act === "toggle") {
        await adminCall({ action: "update_driver", id, active: !d.active });
        toast(`${d.full_name} turned ${d.active ? "off" : "on"}`, "ok"); renderDrivers();
      }
    } catch (err) { toast(err.message, "err"); }
  };
}

// ─────────────────────────────────────────────────────────────── start
if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("./sw.js").catch(() => {});
boot();

// ---- invoice scan preview: see exactly the pages that go into the PDF, or open the PDF itself
function viewScan(canvases, start = 0) {
  if (!canvases.length) return;
  openViewer(canvases.map((c) => c.toDataURL("image/jpeg", 0.85)), Math.min(start, canvases.length - 1));
}
async function openPdf(make) {
  const w = window.open("", "_blank");                      // open now (inside the tap), fill in when the PDF is ready
  try {
    const b = await make();
    const u = typeof b === "string" ? b : URL.createObjectURL(b);
    if (w) w.location = u; else location.href = u;
  } catch (e) { w?.close(); toast(e.message || "Could not open the PDF", "err"); }
}

// ---- photo viewer: click any photo thumbnail to see it large (← → to move, Esc / click to close)
function openViewer(imgs, start) {
  let i = start;
  const ov = document.createElement("div");
  ov.className = "viewer";
  ov.innerHTML = `<img alt=""><button type="button" class="vbtn vprev" aria-label="Previous">‹</button>
    <button type="button" class="vbtn vnext" aria-label="Next">›</button><button type="button" class="vbtn vclose" aria-label="Close">×</button><div class="vcount"></div>`;
  const show = () => { ov.querySelector("img").src = imgs[i]; ov.querySelector(".vcount").textContent = `${i + 1} / ${imgs.length}`; };
  const close = () => { ov.remove(); document.removeEventListener("keydown", key); };
  const step = (d) => { i = (i + d + imgs.length) % imgs.length; show(); };
  const key = (e) => { if (e.key === "Escape") close(); else if (e.key === "ArrowLeft") step(-1); else if (e.key === "ArrowRight") step(1); };
  ov.onclick = (e) => {
    if (e.target.closest(".vprev")) step(-1); else if (e.target.closest(".vnext")) step(1); else close();
  };
  ov.querySelector(".vprev").hidden = ov.querySelector(".vnext").hidden = imgs.length < 2;
  document.addEventListener("keydown", key);
  document.body.appendChild(ov); show();
}
document.addEventListener("click", (e) => {
  const img = e.target.closest(".ph img");
  if (!img || e.target.closest(".x")) return;
  const grid = img.closest(".photos") || img.parentElement;
  const all = [...grid.querySelectorAll(".ph img")].filter((x) => x.src);
  openViewer(all.map((x) => x.src), Math.max(0, all.indexOf(img)));
});

// ─────────────────────────────────────────────────────────────── Website cars (owner): edit public.website_cars, add manual cars, photos
// Owner edits win over the Progi sync: every field the owner changes is flagged in manual_overrides and progi-sync never overwrites it.
const WC_BUCKET = "website-car-photos";
const WC_FIELDS = [
  ["listing", "Shown as", "select"], ["sold", "Sold", "check"], ["price", "Price", "text"],
  ["year", "Year", "int"], ["make", "Make", "text"], ["model", "Model", "text"], ["trim", "Trim", "text"], ["engine", "Engine", "text"],
  ["odometer_km", "Odometer (km)", "int"], ["colour", "Colour", "text"], ["options", "Options (one per line)", "list"], ["sale_terms", "Sale terms", "area"],
  ["condition", "Condition", "cond"], ["damage", "Known damage", "dmg"], ["title_brand", "Title brand", "brand"],
];
const wcToday = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Toronto" });
const wcSame = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

async function wcResize(file) {                      // max 1600 px, JPEG ~85 %
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error("Could not read " + file.name)); i.src = url; });
    const k = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement("canvas"); c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
    return await new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error("Could not resize " + file.name))), "image/jpeg", 0.85));
  } finally { URL.revokeObjectURL(url); }
}
async function wcUpload(stock, files) {
  const urls = [];
  for (const f of files) {
    const blob = await wcResize(f);
    const path = `${stock}/${Date.now()}-${Math.random().toString(36).slice(2, 7)}.jpg`;
    const { error } = await sb.storage.from(WC_BUCKET).upload(path, blob, { contentType: "image/jpeg", upsert: false });
    if (error) throw new Error(error.message);
    urls.push(sb.storage.from(WC_BUCKET).getPublicUrl(path).data.publicUrl);
  }
  return urls;
}
const wcOwnPath = (u) => { const m = String(u || "").match(new RegExp(`/object/public/${WC_BUCKET}/(.+)$`)); return m ? decodeURIComponent(m[1]) : null; };

function renderWebCars() {
  shell(`${dashTabsHtml()}
    <div class="board">
      <div class="syncbar"><div class="syncinfo">Cars on the parts website. <b>Rebuilders</b> = “Rebuilder”; <b>New arrivals</b> = every car. Your edits are kept — Progi updates never overwrite them.</div>
        <button class="btn primary sm" id="wcAdd">＋ Add car</button><button class="btn ghost sm" id="wcRefresh">↻ Refresh</button></div>
      <input class="wcsearch" id="wcQ" placeholder="Search stock, make, model…" autocomplete="off">
      <div id="wcList" class="stack"><div class="muted">Loading…</div></div>
    </div>`, { title: "Website cars" });
  wireDashTabs();
  let rows = [];
  const draw = () => {
    const q = ($("#wcQ").value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    const list = rows.filter((r) => !q || [r.stock, r.year, r.make, r.model, r.trim].join("").toLowerCase().replace(/[^a-z0-9]/g, "").includes(q));
    $("#wcList").innerHTML = list.length ? list.map((r, i) => `
      <article class="card wcrow" data-i="${rows.indexOf(r)}">
        <div class="wcthumb">${r.photos?.[0] ? `<img src="${esc(r.photos[0])}" alt="" loading="lazy">` : `<span class="muted small">no photo</span>`}</div>
        <div class="wcinfo"><b>${esc([r.year, r.make, r.model].filter(Boolean).join(" "))}</b> <span class="muted small">${esc(r.trim || "")}</span><br>
          <span class="mono small">${esc(r.stock)}</span> · <span class="small">${r.listing === "rebuilder" ? "Rebuilder" : "New arrival"}</span>${r.sold ? ` · <span class="schip st-bad">Sold</span>` : ""}${r.price ? ` · <b>${esc(r.price)}</b>` : ""}
          ${r.source === "manual" ? ` · <span class="schip st-soft">Manual</span>` : ""}${Object.keys(r.manual_overrides || {}).length ? ` · <span class="schip st-warn">Edited</span>` : ""}${wcDetailsMissing(r) ? ` · <span class="schip st-bad">Progi details missing — run ⭐ Update Won cars</span>` : ""}
          <div class="muted small">${(r.photos || []).length} photo(s) · ${(r.options || []).length} option(s) · arrived ${esc(r.arrived_on || "")}</div></div>
      </article>`).join("") : `<div class="muted">No cars.</div>`;
    $$("#wcList [data-i]").forEach((el) => (el.onclick = () => wcEditor(rows[+el.dataset.i], load)));
  };
  const load = async () => {
    const { data, error } = await sb.from("website_cars").select("*").order("arrived_on", { ascending: false, nullsFirst: false });
    if (error) { $("#wcList").innerHTML = `<div class="note warnbox">${esc(error.message)}</div>`; return; }
    rows = data || []; draw();
  };
  $("#wcQ").oninput = draw; $("#wcRefresh").onclick = load;
  $("#wcAdd").onclick = () => wcEditor(null, load);
  load();
}

function wcEditor(orig, reload) {
  const isNew = !orig;
  const car = isNew
    ? { stock: "MN-" + wcToday().slice(2).replace(/-/g, "") + "-" + Math.random().toString(36).slice(2, 5).toUpperCase(), source: "manual", listing: "for_parts", sold: false, photos: [], options: [], manual_overrides: {}, arrived_on: wcToday() }
    : JSON.parse(JSON.stringify(orig));
  const ov = { ...(car.manual_overrides || {}) };
  const pd = car.progi_data || {};
  let photos = [...(car.photos || [])];
  const removed = [], resets = new Set();
  const canReset = (k) => !isNew && car.source !== "manual" && pd && Object.prototype.hasOwnProperty.call(pd, k);
  const fieldHtml = ([k, label, type]) => {
    const v = car[k];
    const badge = ov[k] ? `<span class="schip st-warn">Edited</span>${canReset(k) ? ` <button class="linkbtn" data-reset="${k}">Reset to Progi data</button>` : ""}` : "";
    let input;
    if (type === "select") input = `<select data-k="${k}"><option value="for_parts" ${v !== "rebuilder" ? "selected" : ""}>New arrival (for parts)</option><option value="rebuilder" ${v === "rebuilder" ? "selected" : ""}>Rebuilder</option></select>`;
    else if (type === "check") input = `<label class="wccheck"><input type="checkbox" data-k="${k}" ${v ? "checked" : ""}> Sold</label>`;
    else if (type === "list") input = `<textarea data-k="${k}" rows="6">${esc((v || []).join("\n"))}</textarea>`;
    else if (type === "cond") input = `<input data-k="${k}" list="wcCondList" value="${esc(v ?? "")}" placeholder="e.g. Runs and drives"><datalist id="wcCondList"><option value="Runs and drives"><option value="Starts, does not drive"><option value="Does not start"><option value="Unknown – not tested"></datalist>`;
    else if (type === "dmg") input = `<textarea data-k="${k}" rows="2" placeholder="e.g. Front-end collision; airbags deployed">${esc(v || "")}</textarea>`;
    else if (type === "brand") input = `<select data-k="${k}">${["", "Salvage", "Irreparable", "Rebuilt", "Clean"].map((o) => `<option value="${o}" ${(v || "") === o ? "selected" : ""}>${o || "Not known"}</option>`).join("")}</select>`;
    else if (type === "area") input = `<textarea data-k="${k}" rows="3" placeholder="e.g. As is, cash only, no warranty">${esc(v || "")}</textarea>`;
    else input = `<input data-k="${k}" ${type === "int" ? 'inputmode="numeric"' : ""} value="${esc(v ?? "")}">`;
    return `<label class="field"><span>${label} ${badge}</span>${input}</label>`;
  };
  const photoHtml = () => photos.length ? photos.map((u, i) => `
      <div class="wcph${i === 0 ? " wcfirst" : ""}" draggable="true" data-p="${i}">
        <img src="${esc(u)}" alt="">${i === 0 ? `<span class="wcmain">Main</span>` : ""}
        <div class="wcphbar"><button data-mv="${i}:-1" title="Move left">◀</button><button data-main="${i}" title="Make main">★</button><button data-mv="${i}:1" title="Move right">▶</button><button data-del="${i}" title="Delete">✕</button></div>
      </div>`).join("") : `<div class="muted small">No photos yet.</div>`;
  msgBox(`<section class="card stack wced">
      <div class="wchead"><h3>${isNew ? "Add a car" : esc([car.year, car.make, car.model].filter(Boolean).join(" ")) + ` <span class="mono small">${esc(car.stock)}</span>`}</h3>
        <button class="btn ghost sm" id="wcClose">✕ Close</button></div>
      ${isNew ? `<div class="wcvin"><label class="field"><span>VIN (only used to fill the details — not shown on the website)</span><input id="wcVin" maxlength="17" autocapitalize="characters" placeholder="17 characters"></label><button class="btn sm" id="wcDecode">Decode</button></div><div id="wcVinMsg" class="small"></div>` : ""}
      ${!isNew && car.source !== "manual" ? `<div class="muted small">From Progi. Fields you change are marked <b>Edited</b> and kept when Progi updates the car.</div>` : ""}
      <div class="wcgrid">${WC_FIELDS.map(fieldHtml).join("")}</div>
      <div class="field"><span>Photos — first one is the main photo. Drag to reorder (or use ◀ ▶). ${ov.photos ? `<span class="schip st-warn">Edited</span>${canReset("photos") ? ` <button class="linkbtn" data-reset="photos">Reset to Progi data</button>` : ""}` : ""}</span>
        <div class="wcphotos" id="wcPhotos">${photoHtml()}</div>
        <label class="btn sm wcup">📷 Add photos<input type="file" id="wcFiles" accept="image/*" multiple hidden></label> <span id="wcUpMsg" class="small muted"></span></div>
      <div class="wcfoot">${!isNew ? `<button class="btn danger sm" id="wcRemove">Remove from website</button>` : "<span></span>"}<button class="btn primary" id="wcSave">${isNew ? "Add to website" : "Save"}</button></div>
    </section>`);
  const box = $("#wcPhotos");
  const redrawPhotos = () => { box.innerHTML = photoHtml(); wirePhotos(); };
  const markPhotos = () => { if (!isNew && car.source !== "manual") ov.photos = true; };
  function wirePhotos() {
    $$("#wcPhotos [data-del]").forEach((b) => (b.onclick = (e) => { e.stopPropagation(); const i = +b.dataset.del; removed.push(photos[i]); photos.splice(i, 1); markPhotos(); redrawPhotos(); }));
    $$("#wcPhotos [data-main]").forEach((b) => (b.onclick = (e) => { e.stopPropagation(); const i = +b.dataset.main; photos.unshift(...photos.splice(i, 1)); markPhotos(); redrawPhotos(); }));
    $$("#wcPhotos [data-mv]").forEach((b) => (b.onclick = (e) => { e.stopPropagation(); const [i, d] = b.dataset.mv.split(":").map(Number); const j = i + d; if (j < 0 || j >= photos.length) return; [photos[i], photos[j]] = [photos[j], photos[i]]; markPhotos(); redrawPhotos(); }));
    let from = null;
    $$("#wcPhotos [data-p]").forEach((el) => {
      el.ondragstart = (e) => { from = +el.dataset.p; e.dataTransfer.effectAllowed = "move"; el.classList.add("drag"); };
      el.ondragend = () => el.classList.remove("drag");
      el.ondragover = (e) => { e.preventDefault(); el.classList.add("over"); };
      el.ondragleave = () => el.classList.remove("over");
      el.ondrop = (e) => { e.preventDefault(); const to = +el.dataset.p; if (from === null || from === to) return; photos.splice(to, 0, ...photos.splice(from, 1)); from = null; markPhotos(); redrawPhotos(); };
    });
  }
  wirePhotos();
  $("#wcClose").onclick = () => { msgBox(""); };
  $("#wcFiles").onchange = async (e) => {
    const files = [...e.target.files]; e.target.value = "";
    if (!files.length) return;
    $("#wcUpMsg").textContent = `Uploading ${files.length} photo(s)…`;
    try { photos.push(...(await wcUpload(car.stock, files))); markPhotos(); redrawPhotos(); $("#wcUpMsg").textContent = "Uploaded ✓ — press Save to keep them."; }
    catch (err) { $("#wcUpMsg").textContent = "Upload failed: " + err.message; }
  };
  $$(".wced [data-reset]").forEach((b) => (b.onclick = (e) => {
    e.preventDefault(); const k = b.dataset.reset;
    if (k === "photos") { photos = [...(pd.photos || [])]; delete ov.photos; redrawPhotos(); b.closest("span").innerHTML = ""; return; }
    car[k] = pd[k]; delete ov[k]; resets.add(k);
    const el = $(`.wced [data-k="${k}"]`); const f = WC_FIELDS.find((x) => x[0] === k);
    if (el) el.closest(".field").outerHTML = fieldHtml(f);
  }));
  if (isNew) $("#wcDecode").onclick = async () => {
    const vin = ($("#wcVin").value || "").trim().toUpperCase();
    if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(vin)) { $("#wcVinMsg").textContent = "Enter the 17-character VIN."; return; }
    $("#wcVinMsg").textContent = "Decoding…";
    try {
      const j = await fetch(`https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVinValuesExtended/${vin}?format=json`).then((r) => r.json());
      const d = j.Results?.[0] || {};
      const cap = (s) => String(s || "").toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase());
      const eng = [d.DisplacementL ? Number(d.DisplacementL).toFixed(1) + "L" : "", d.EngineCylinders ? d.EngineCylinders + "-cyl" : "", /hybrid|electric/i.test(d.ElectrificationLevel || "") ? "Hybrid" : ""].filter(Boolean).join(" ");
      const set = (k, v) => { if (!v) return; const el = $(`.wced [data-k="${k}"]`); if (el) el.value = v; };
      set("year", d.ModelYear); set("make", cap(d.Make)); set("model", d.Model); set("trim", [d.Trim, d.Series].filter(Boolean).join(" ")); set("engine", eng);
      $("#wcVinMsg").textContent = d.ModelYear ? `✓ ${d.ModelYear} ${cap(d.Make)} ${d.Model || ""}` : "Could not decode this VIN — fill the fields by hand.";
    } catch { $("#wcVinMsg").textContent = "Decoder not reachable — fill the fields by hand."; }
  };
  const read = () => {
    const out = {};
    for (const [k, , type] of WC_FIELDS) {
      const el = $(`.wced [data-k="${k}"]`); if (!el) continue;
      if (type === "check") out[k] = el.checked;
      else if (type === "int") { const n = parseInt(String(el.value).replace(/[^0-9]/g, ""), 10); out[k] = Number.isFinite(n) ? n : null; }
      else if (type === "list") out[k] = el.value.split(/\n|,/).map((s) => s.trim()).filter(Boolean).slice(0, 30);
      else out[k] = el.value.trim() || null;
    }
    if (out.options && !out.options.length) out.options = null;
    return out;
  };
  $("#wcSave").onclick = async () => {
    const btn = $("#wcSave"); btn.disabled = true;
    try {
      const v = read();
      if (isNew) {
        if (!v.make || !v.model) throw new Error("Make and model are needed.");
        const row = { ...v, stock: car.stock, photos, source: "manual", arrived_on: wcToday(), manual_overrides: {}, updated_at: new Date().toISOString() };
        const { error } = await sb.from("website_cars").insert(row);
        if (error) throw new Error(error.message);
      } else {
        const patch = { updated_at: new Date().toISOString() };
        for (const k of Object.keys(v)) {
          if (wcSame(v[k], orig[k])) continue;
          patch[k] = v[k];
          if (car.source !== "manual" && !(resets.has(k) && wcSame(v[k], pd[k]))) ov[k] = true;   // a "Reset to Progi data" stays un-edited
        }
        if (!wcSame(photos, orig.photos || [])) patch.photos = photos;
        patch.manual_overrides = ov;
        const { error } = await sb.from("website_cars").update(patch).eq("stock", car.stock);
        if (error) throw new Error(error.message);
      }
      const gone = removed.filter((u) => !photos.includes(u)).map(wcOwnPath).filter(Boolean);
      if (gone.length) await sb.storage.from(WC_BUCKET).remove(gone);
      toast(isNew ? "Car added to the website ✓" : "Saved ✓", "ok"); msgBox(""); reload();
    } catch (e) { toast(e.message || String(e), "bad"); btn.disabled = false; }
  };
  if (!isNew) $("#wcRemove").onclick = async () => {
    if (car.source !== "manual") { toast("Progi cars: untick “Show on website” in Won cars to remove them.", "warn"); return; }
    const { error } = await sb.from("website_cars").delete().eq("stock", car.stock);
    if (error) return toast(error.message, "bad");
    const own = photos.concat(removed).map(wcOwnPath).filter(Boolean);
    if (own.length) await sb.storage.from(WC_BUCKET).remove(own);
    toast("Removed ✓", "ok"); msgBox(""); reload();
  };
  $(".wced").scrollIntoView({ behavior: "smooth", block: "start" });
}
function msgBox(html) {                                // editor shows above the list
  let el = $("#wcEd");
  if (!el) { el = document.createElement("div"); el.id = "wcEd"; const list = $("#wcList"); list.parentNode.insertBefore(el, $("#wcQ")); }
  el.innerHTML = html;
}
