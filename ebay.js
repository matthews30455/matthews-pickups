// eBay tab (owner only): paid eBay orders → enter box size → cheapest label → tracking to eBay.
// All eBay / Freightcom keys stay on the server (edge function "ebay-ship"); this file has none.
let H; // helpers from app.js: { sb, shell, $, $$, esc, toast }
const E = { orders: null, sel: null, quote: null, busy: false, err: "" };
const money = (n, c = "CAD") => `$${Number(n).toFixed(2)} ${c}`;
const flag = (c) => (c === "US" ? "🇺🇸" : c === "CA" ? "🇨🇦" : c);

async function call(body) {
  const { data, error } = await H.sb.functions.invoke("ebay-ship", { body });
  if (error) {
    let msg = error.message;
    try { msg = (await error.context.json()).error || msg; } catch { /* keep */ }
    throw new Error(msg);
  }
  if (data?.error) throw new Error(data.error);
  return data;
}

export async function renderEbay(helpers) {
  H = helpers;
  E.sel = null; E.quote = null;
  H.shell(`<div id="ebWrap"><section class="card"><p class="muted">Loading eBay orders…</p></section></div>`, { title: "eBay shipping" });
  try {
    const r = await call({ action: "orders" });
    E.orders = r.orders; E.pickup = r.pickup;
    list();
  } catch (e) {
    $w().innerHTML = `<section class="card"><p class="err-text">${H.esc(e.message)}</p><button class="btn" id="ebRetry">Try again</button></section>`;
    H.$("#ebRetry").onclick = () => renderEbay(H);
  }
}
const $w = () => H.$("#ebWrap");

function list() {
  const todo = E.orders.filter((o) => !o.shipped);
  const done = E.orders.filter((o) => o.shipped);
  const card = (o) => `
    <button class="card stack ebo" data-o="${H.esc(o.orderId)}" style="text-align:left;width:100%">
      <b>${H.esc(o.title)}</b>
      <span class="muted small">${flag(o.shipTo.country)} ${H.esc(o.shipTo.name)} · ${H.esc(o.shipTo.city)}, ${H.esc(o.shipTo.region)} · ${money(o.price, o.currency)}${o.shippingPaid ? ` · ship paid ${money(o.shippingPaid, o.currency)}` : ""}</span>
      ${o.shipped ? `<span class="pill st-green">${H.esc(o.shipped.carrier)} · ${H.esc(o.shipped.tracking)}${o.shipped.ebay_tracking_ok ? " · on eBay ✓" : " · eBay ✗"}</span>` : `<span class="small muted">#${H.esc(o.orderId)}</span>`}
    </button>`;
  $w().innerHTML = `
    <p class="muted small" style="margin:6px 4px">Pickup for new labels: <b>${H.esc(E.pickup)}</b> (after 10 AM → next weekday)</p>
    ${todo.length ? todo.map(card).join("") : `<section class="card"><p class="muted">No eBay orders waiting. 👍</p></section>`}
    ${done.length ? `<h3 style="margin:14px 4px 6px">Labels done</h3>${done.map(card).join("")}` : ""}
    <button class="btn" id="ebReload" style="margin:10px 0">Refresh</button>`;
  H.$$(".ebo").forEach((b) => (b.onclick = () => open(E.orders.find((o) => o.orderId === b.dataset.o))));
  H.$("#ebReload").onclick = () => renderEbay(H);
}

// one line per value: label · value · small Copy button (empty values are skipped)
const copyRows = (rows) => rows.filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== "")
  .map(([k, v]) => `<div style="display:flex;gap:8px;align-items:center;padding:4px 0;border-bottom:1px solid rgba(0,0,0,.06)">
      <span class="muted small" style="min-width:96px">${k}</span><b style="flex:1;word-break:break-word">${H.esc(v)}</b>
      <button type="button" class="btn" style="width:auto;flex:none;padding:4px 12px;min-height:0" data-copy="${H.esc(v)}">Copy</button></div>`).join("");

function open(o) {
  E.sel = o; E.quote = null;
  if (o.shipped) return shipped(o, o.shipped);
  const box = JSON.parse(localStorage.getItem("eb-lastbox") || "{}");
  $w().innerHTML = `
    <section class="card stack">
      <button class="linkbtn" id="ebBack">‹ All orders</button>
      <b>${H.esc(o.title)}</b>
      <span class="muted small">${flag(o.shipTo.country)} ${H.esc(o.shipTo.name)}, ${H.esc(o.shipTo.line1)}, ${H.esc(o.shipTo.city)} ${H.esc(o.shipTo.region)} ${H.esc(o.shipTo.postal)}</span>
      <span class="small">Sold ${money(o.price, o.currency)} · buyer picked “${H.esc(o.service)}”</span>
      <form id="ebBox" class="stack">
        <div class="row3">
          <label class="field"><span>L (in)</span><input name="l" inputmode="decimal" required value="${box.l || ""}"></label>
          <label class="field"><span>W (in)</span><input name="w" inputmode="decimal" required value="${box.w || ""}"></label>
          <label class="field"><span>H (in)</span><input name="h" inputmode="decimal" required value="${box.h || ""}"></label>
        </div>
        <label class="field"><span>Weight (lb)</span><input name="lb" inputmode="decimal" required></label>
        <button class="btn primary" type="submit">Get rates</button>
      </form>
      <div id="ebQ"></div>
    </section>
    <section class="card stack">
      <h3>1. Ship to (copy into Freightcom)</h3>
      ${copyRows([["Name", o.shipTo.name], ["Address", o.shipTo.line1], ["Address 2", o.shipTo.line2], ["City", o.shipTo.city], ["State / Prov.", o.shipTo.region], ["ZIP / Postal", o.shipTo.postal], ["Country", o.shipTo.country], ["Phone", o.shipTo.phone], ["Residential", "Yes"]])}
    </section>
    ${o.shipTo.country === "US" ? `
    <section class="card stack">
      <h3>2. Customs info (copy into Freightcom)</h3>
      ${copyRows([["Product", o.guess.product_name], ["HTS", o.guess.hts], ["Made in", o.guess.origin], ["Value (USD)", Number(o.price).toFixed(2)], ["Description", o.guess.description]])}
      <p class="small muted">DDU (receiver pays) · Auto part ✓ · Reason: Commercially Sold Goods · attach HS-7 · pickup ${H.esc(E.pickup || "")}</p>
    </section>` : ""}
    <section class="card stack">
      <h3>3. Made the label on the Freightcom website?</h3>
      <form id="ebMan" class="stack">
        <label class="field"><span>Tracking number</span><input name="tracking" autocapitalize="characters" autocorrect="off" spellcheck="false" required></label>
        <div class="row2">
          <label class="field"><span>Carrier</span><select name="carrier"><option value="">Auto (1Z = UPS, D… = Canpar)</option><option>UPS</option><option>Canpar</option><option>Purolator</option><option>FedEx</option><option>Canada Post</option><option>Loomis</option></select></label>
          <label class="field"><span>Label cost $ (optional)</span><input name="total" inputmode="decimal"></label>
        </div>
        <button class="btn primary" type="submit">Add tracking to eBay</button>
        <p class="err-text" id="ebManErr"></p>
      </form>
    </section>`;
  H.$("#ebBack").onclick = list;
  H.$$("[data-copy]").forEach((b) => (b.onclick = async () => {
    try { await navigator.clipboard.writeText(b.dataset.copy); H.toast("Copied", "ok"); } catch { H.toast("Copy failed — hold to select", "err"); }
  }));
  H.$("#ebMan").onsubmit = async (e) => {
    e.preventDefault();
    const fd = Object.fromEntries(new FormData(e.target));
    const btn = e.target.querySelector("button"); btn.disabled = true; btn.textContent = "Sending to eBay…";
    try {
      const r = await call({ action: "manual", orderId: o.orderId, tracking: fd.tracking, carrier: fd.carrier, total: fd.total || null });
      o.shipped = r.shipment;
      H.toast("Tracking added to eBay ✓", "ok");
      list();
    } catch (err) {
      H.$("#ebManErr").textContent = err.message;
      btn.disabled = false; btn.textContent = "Add tracking to eBay";
    }
  };
  H.$("#ebBox").onsubmit = async (e) => {
    e.preventDefault();
    const box = Object.fromEntries(new FormData(e.target));
    localStorage.setItem("eb-lastbox", JSON.stringify({ l: box.l, w: box.w, h: box.h }));
    const btn = e.target.querySelector("button"); btn.disabled = true; btn.textContent = "Getting rates…";
    try {
      E.quote = { box, ...(await call({ action: "quote", orderId: o.orderId, box })) };
      showRates();
    } catch (err) { H.$("#ebQ").innerHTML = `<p class="err-text">${H.esc(err.message)}</p>`; }
    btn.disabled = false; btn.textContent = "Get rates";
  };
}

function showRates() {
  const o = E.sel, q = E.quote;
  if (!q.rates.length) { H.$("#ebQ").innerHTML = `<p class="err-text">No rates came back. Check the address / size and try again.</p>`; return; }
  const best = q.rates[0];
  const g = q.order.guess;
  const us = o.shipTo.country === "US";
  H.$("#ebQ").innerHTML = `
    <div class="stack">
      <div class="seg" id="ebRates">${q.rates.slice(0, 6).map((r, i) => `
        <label class="card" style="display:flex;gap:10px;align-items:center;padding:10px">
          <input type="radio" name="rate" value="${i}" ${i === 0 ? "checked" : ""}>
          <span style="flex:1"><b>${H.esc(r.carrier)}</b> ${H.esc(r.service)}${r.days ? ` · ${r.days} days` : ""}${i === 0 ? ` <span class="pill st-green">cheapest</span>` : ""}</span>
          <b>${money(r.total, r.currency)}</b>
        </label>`).join("")}</div>
      ${us ? `
      <details class="card" style="padding:10px"><summary>Customs (US) — auto-filled, tap to change</summary>
        <div class="stack" style="margin-top:8px">
          <label class="field"><span>Product</span><input id="ebPn" value="${H.esc(g.product_name)}"></label>
          <div class="row2">
            <label class="field"><span>HTS (Freightcom checks it)</span><input id="ebHts" inputmode="numeric" value="${H.esc(g.hts)}"></label>
            <label class="field"><span>Made in</span><input id="ebOr" maxlength="2" value="${H.esc(g.origin)}" style="text-transform:uppercase"></label>
          </div>
          <label class="field"><span>Description</span><input id="ebDs" value="${H.esc(g.description)}"></label>
          <p class="small muted">DDU (buyer pays duties) · signed HS-7 attached (UPS/FedEx) · value ${money(o.price, o.currency)}</p>
        </div>
      </details>` : ""}
      <p class="small muted">Pickup ${H.esc(q.pickup)} · Office · Main Business Card</p>
      <button class="btn primary" id="ebBuy">Buy label — ${money(best.total, best.currency)}</button>
      <p class="err-text" id="ebErr"></p>
    </div>`;
  const pick = () => q.rates[+H.$("#ebRates input:checked").value];
  H.$$("#ebRates input").forEach((r) => (r.onchange = () => { const p = pick(); H.$("#ebBuy").textContent = `Buy label — ${money(p.total, p.currency)}`; }));
  H.$("#ebBuy").onclick = async () => {
    const p = pick();
    if (E.busy) return;
    E.busy = true;
    const b = H.$("#ebBuy"); b.disabled = true; b.textContent = "Buying… (about 20 s)";
    const customs = us ? { product_name: H.$("#ebPn").value.trim(), hts: H.$("#ebHts").value.replace(/\D/g, ""), origin: H.$("#ebOr").value.trim().toUpperCase(), description: H.$("#ebDs").value.trim() } : undefined;
    try {
      const r = await call({ action: "book", orderId: o.orderId, box: q.box, pick: p, customs });
      o.shipped = r.shipment;
      H.toast(r.already ? "Already booked — showing it" : "Label booked ✓", "ok");
      shipped(o, r.shipment);
    } catch (err) {
      H.$("#ebErr").textContent = err.message;
      b.disabled = false; b.textContent = `Buy label — ${money(p.total, p.currency)}`;
    }
    E.busy = false;
  };
}

function shipped(o, s) {
  $w().innerHTML = `
    <section class="card stack">
      <button class="linkbtn" id="ebBack">‹ All orders</button>
      <b>${H.esc(o.title)}</b>
      <span class="pill st-green">Booked · ${H.esc(s.carrier)} ${H.esc(s.service || "")}${s.total_cents ? ` · ${money(s.total_cents / 100)}` : ""}</span>
      <div class="kv"><span>Tracking</span><b class="mono">${H.esc(s.tracking)}</b></div>
      <div class="kv"><span>Pickup</span><b>${H.esc(s.pickup_date || "")}${s.pickup_confirmation ? ` · #${H.esc(s.pickup_confirmation)}` : ""}</b></div>
      <div class="kv"><span>eBay</span><b>${s.ebay_tracking_ok ? "Tracking added ✓" : "Not added ✗ " + H.esc(s.ebay_error || "")}</b></div>
      ${s.freightcom_id ? `<button class="btn primary" id="ebLabel">Open label (PDF)</button>
      ${s.country === "US" ? `<button class="btn" id="ebInv">Open customs invoice</button>` : ""}` : `<p class="small muted">Label made on the Freightcom website — print it from there.</p>`}
      ${s.ebay_tracking_ok ? "" : `<button class="btn" id="ebTr">Add tracking to eBay again</button>`}
    </section>`;
  H.$("#ebBack").onclick = () => renderEbay(H);
  const openDoc = async (k) => {
    const w = window.open("about:blank", "_blank");
    try {
      const r = await call({ action: "label", orderId: o.orderId });
      const u = r[k];
      if (!u) throw new Error("Not ready yet");
      if (w) w.location = u; else location.href = u;
    } catch (e) { if (w) w.close(); H.toast(e.message, "err"); }
  };
  const lb = H.$("#ebLabel"); if (lb) lb.onclick = () => openDoc("label_url");
  const inv = H.$("#ebInv"); if (inv) inv.onclick = () => openDoc("customs_invoice_url");
  const tr = H.$("#ebTr");
  if (tr) tr.onclick = async () => {
    tr.disabled = true;
    try { await call({ action: "retry_tracking", orderId: o.orderId }); s.ebay_tracking_ok = true; H.toast("Tracking added ✓", "ok"); shipped(o, s); }
    catch (e) { H.toast(e.message, "err"); tr.disabled = false; }
  };
}
