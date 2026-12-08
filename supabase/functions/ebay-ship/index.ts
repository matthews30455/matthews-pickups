// ebay-ship: eBay order -> Freightcom label -> tracking back to eBay.
// Owner-only. All secrets live in Supabase Edge Function secrets (never in the app):
//   EBAY_CERT_ID, EBAY_REFRESH_TOKEN, FREIGHTCOM_API_KEY
// Optional: EBAY_APP_ID (defaults to the public App ID), FREIGHTCOM_PAYMENT_METHOD_ID
//   (defaults to the saved card whose label contains "Main Business"),
//   HS7_PATH (storage path "bucket/file.pdf", default "private-docs/HS7_BLANKET_2026-2027.pdf").
// Actions (POST JSON {action, ...}): orders | quote | book | history
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const env = (k: string, d = "") => Deno.env.get(k) ?? d;
const EBAY_APP_ID = env("EBAY_APP_ID", "AliHosse-Matthews-PRD-f37b95097-0ac04ef3");
const FC = "https://external-api.freightcom.com";
const TZ = "America/Toronto";
const OUR_EMAIL = "matthews.autorecycling@gmail.com";
const SHIPPER = {
  name: "Matthews Metal & Auto Recycling",
  address: { address_line_1: "30455 Hwy 12", city: "Beaverton", region: "ON", country: "CA", postal_code: "L0K1A0" },
  residential: false,
  contact_name: "Ali Hosseini",
  phone_number: { number: "7054261313" },
  email_addresses: [OUR_EMAIL],
  receives_email_updates: false,
};

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ───────────────────────────────────────── customs helpers (learned from Dec 7 manual labels)
// First match wins. Codes verified/recommended by Freightcom's own HTS check on real shipments.
const HTS_RULES: [RegExp, string, string][] = [
  [/mirror/i, "7009100000", "side view mirror"],
  [/radio|receiver|head unit|stereo/i, "8527214080", "car radio"],
  [/amplifier|\bamp\b/i, "8518400000", "audio amplifier"],
  [/window switch|door switch|lock switch|\bswitch\b/i, "8536504000", "door window switch"],
  [/coil spring|air\/coil spring|\bspring\b/i, "7320205020", "coil spring"],
  [/axle shaft|cv axle|half shaft|\baxle\b/i, "8708998180", "axle shaft"],
  [/\babs\b|anti-lock|modulator/i, "8708305090", "ABS brake modulator"],
  [/caliper|brake/i, "8708305090", "brake part"],
  [/head ?light|tail ?light|headlamp|tail lamp|fog light|\blamp\b/i, "8512202040", "vehicle lamp"],
  [/alternator/i, "8511504000", "alternator"],
  [/starter/i, "8511400000", "starter motor"],
  [/compressor/i, "8414302000", "A/C compressor"],
  [/strut|shock/i, "8708805000", "strut / shock absorber"],
  [/control arm|spindle|knuckle/i, "8708806590", "suspension part"],
  [/steering wheel/i, "8708949000", "steering wheel"],
  [/\bwheel\b|\brim\b/i, "8708705000", "wheel"],
  [/radiator/i, "8708915000", "radiator"],
  [/wiper motor|blower motor|\bmotor\b/i, "8501310000", "electric motor"],
  [/module|computer|ecu|ecm|pcm|bcm|control unit/i, "8537109170", "control module"],
  [/camera/i, "8525895000", "camera"],
  [/fuel pump/i, "8413309000", "fuel pump"],
  [/throttle body/i, "8409919990", "throttle body"],
  [/steering pump|power steering/i, "8413609000", "power steering pump"],
  [/reservoir|air box|airbox/i, "8708998180", "auto part"],
];
const MAKE_ORIGIN: [RegExp, string][] = [
  [/\b(BMW|MERCEDES|AUDI|VOLKSWAGEN|VW|PORSCHE|MINI)\b/i, "DE"],
  [/\b(JETTA|PASSAT|GOLF|TIGUAN|BEETLE|TOUAREG|A3|A4|A5|A6|Q5|Q7|X1|X3|X5|[1-7] SERIES|[A-Z]?-CLASS|SPRINTER)\b/i, "DE"],
  [/\b(HYUNDAI|KIA|GENESIS|ELANTRA|SONATA|TUCSON|SANTA FE|ACCENT|VELOSTER|KONA|SORENTO|OPTIMA|SOUL|FORTE|SPORTAGE|RIO|SEDONA)\b/i, "KR"],
  [/\b(TOYOTA|LEXUS|NISSAN|INFINITI|MAZDA|SUBARU|MITSUBISHI|SUZUKI|COROLLA|YARIS|PRIUS|MATRIX|SENTRA|VERSA|CUBE|PATHFINDER|XTERRA|CX-\d|MAZDA\d|IMPREZA|FORESTER|OUTBACK|LANCER|OUTLANDER|RX\d+|ES\d+)\b/i, "JP"],
  [/\b(CAMRY|RAV4|HIGHLANDER|SIENNA|TACOMA|TUNDRA|ALTIMA|ROGUE|MURANO|MAXIMA|FRONTIER|ACCORD|CIVIC|CR-V|ODYSSEY|PILOT|RIDGELINE|MDX|TLX)\b/i, "US"],
  [/\b(HONDA|ACURA)\b/i, "US"],
  [/\b(VOLVO)\b/i, "SE"],
  [/\b(FIAT|ALFA)\b/i, "IT"],
  [/\b(LAND ROVER|JAGUAR)\b/i, "GB"],
];
function guessCustoms(title: string) {
  const r = HTS_RULES.find(([re]) => re.test(title));
  const origin = (MAKE_ORIGIN.find(([re]) => re.test(title)) || [null, "US"])[1];
  const years = title.match(/Fits\s+(\d{2})-(\d{2})\s+(.+?)\s+\d{4,}$/i) || title.match(/Fits\s+(\d{2})-(\d{2})\s+(.+)$/i);
  const fits = years ? `fits 20${years[1]}-20${years[2]} ${years[3].replace(/\s+\d+$/, "").trim()}` : "";
  const part = r ? r[2] : "auto part";
  return {
    hts: r ? r[1] : "8708998180",
    product_name: part.replace(/^./, (c) => c.toUpperCase()),
    origin,
    description: `Used OEM ${part}${fits ? ", " + fits : ""}`.slice(0, 120),
  };
}

// ───────────────────────────────────────── dates
function torontoNow() {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false, weekday: "short" })
    .formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour % 24, wd: p.weekday };
}
// Ali's rule: booking after 10:00 → pickup next day. Carriers don't pick up on weekends.
function pickupDate() {
  const n = torontoNow();
  const dt = new Date(Date.UTC(n.y, n.m - 1, n.d));
  if (n.h >= 10) dt.setUTCDate(dt.getUTCDate() + 1);
  while (dt.getUTCDay() === 0 || dt.getUTCDay() === 6) dt.setUTCDate(dt.getUTCDate() + 1);
  return { year: dt.getUTCFullYear(), month: dt.getUTCMonth() + 1, day: dt.getUTCDate(), iso: dt.toISOString().slice(0, 10) };
}

// ───────────────────────────────────────── eBay
let ebayTok: { t: string; exp: number } | null = null;
async function ebayToken() {
  if (ebayTok && ebayTok.exp > Date.now() + 60_000) return ebayTok.t;
  const scopes = ["https://api.ebay.com/oauth/api_scope", "https://api.ebay.com/oauth/api_scope/sell.fulfillment"].join(" ");
  const r = await fetch("https://api.ebay.com/identity/v1/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: "Basic " + btoa(`${EBAY_APP_ID}:${env("EBAY_CERT_ID")}`) },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: env("EBAY_REFRESH_TOKEN"), scope: scopes }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error("eBay sign-in failed: " + (j.error_description || j.error || r.status));
  ebayTok = { t: j.access_token, exp: Date.now() + j.expires_in * 1000 };
  return ebayTok.t;
}
async function ebay(path: string, init: RequestInit = {}) {
  const r = await fetch("https://api.ebay.com" + path, {
    ...init,
    headers: { Authorization: "Bearer " + (await ebayToken()), "Content-Type": "application/json", Accept: "application/json", ...(init.headers || {}) },
  });
  const txt = await r.text();
  const j = txt ? JSON.parse(txt) : {};
  if (!r.ok) throw new Error("eBay: " + (j.errors?.map((e: any) => e.longMessage || e.message).join("; ") || r.status));
  return { j, headers: r.headers, status: r.status };
}
function slimOrder(o: any) {
  const st = o.fulfillmentStartInstructions?.[0]?.shippingStep || {};
  const to = st.shipTo || {};
  const a = to.contactAddress || {};
  const li = o.lineItems || [];
  const title = li.map((x: any) => x.title).join(" + ");
  return {
    orderId: o.orderId,
    created: o.creationDate,
    title,
    sku: li.map((x: any) => x.sku).filter(Boolean).join(", "),
    price: li.reduce((s: number, x: any) => s + Number(x.lineItemCost?.value || 0), 0),
    currency: li[0]?.lineItemCost?.currency || "USD",
    shippingPaid: Number(o.pricingSummary?.deliveryCost?.value || 0),
    service: st.shippingServiceCode || "",
    lineItems: li.map((x: any) => ({ lineItemId: x.lineItemId, quantity: x.quantity || 1 })),
    shipTo: {
      name: to.fullName || "",
      line1: a.addressLine1 || "",
      line2: a.addressLine2 || "",
      city: a.city || "",
      region: a.stateOrProvince || "",
      postal: (a.postalCode || "").replace(/\s+/g, ""),
      country: a.countryCode || "",
      phone: (to.primaryPhone?.phoneNumber || "").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, ""),
    },
    guess: guessCustoms(title),
  };
}
async function getOrder(orderId: string) {
  const { j } = await ebay(`/sell/fulfillment/v1/order/${encodeURIComponent(orderId)}`);
  return slimOrder(j);
}

// ───────────────────────────────────────── Freightcom
async function fc(path: string, init: RequestInit = {}) {
  const r = await fetch(FC + path, {
    ...init,
    headers: { Authorization: env("FREIGHTCOM_API_KEY"), "Content-Type": "application/json", Accept: "application/json", ...(init.headers || {}) },
  });
  const txt = await r.text();
  let j: any = {};
  try { j = txt ? JSON.parse(txt) : {}; } catch { j = { raw: txt.slice(0, 300) }; }
  if (!r.ok) throw new Error(`Freightcom ${r.status}: ${j.message || j.error || JSON.stringify(j.data || j).slice(0, 300)}`);
  return j;
}
function destination(o: any) {
  return {
    name: o.shipTo.name,
    address: {
      address_line_1: o.shipTo.line1,
      ...(o.shipTo.line2 ? { address_line_2: o.shipTo.line2 } : {}),
      city: o.shipTo.city,
      region: o.shipTo.region,
      country: o.shipTo.country,
      postal_code: o.shipTo.postal,
    },
    residential: true,
    contact_name: o.shipTo.name,
    phone_number: { number: o.shipTo.phone || "7054261313" },
    email_addresses: [OUR_EMAIL], // eBay hides the buyer's email
    receives_email_updates: false,
  };
}
function details(o: any, box: any, pd: any) {
  return {
    origin: SHIPPER,
    destination: destination(o),
    expected_ship_date: { year: pd.year, month: pd.month, day: pd.day },
    packaging_type: "package",
    packaging_properties: {
      packages: [{
        measurements: { weight: { unit: "lb", value: Number(box.lb) }, cuboid: { unit: "in", l: Number(box.l), w: Number(box.w), h: Number(box.h) } },
        description: (box.description || ("Used OEM " + o.guess.product_name.toLowerCase())).slice(0, 60),
      }],
    },
    reference_codes: ["eBay " + o.orderId],
    // DDU (receiver pays duties): customs_data is omitted on purpose (Freightcom: "To book a DDU shipment, omit customs_data").
  };
}
const cents = (v: any) => Number(v || 0) / 100;

async function quote(o: any, box: any) {
  const pd = pickupDate();
  const { request_id } = await fc("/rate", { method: "POST", body: JSON.stringify({ details: details(o, box, pd) }) });
  let res: any = null;
  for (let i = 0; i < 30; i++) {
    await sleep(i < 5 ? 1500 : 2500);
    res = await fc(`/rate/${request_id}`);
    if (res.status?.done) break;
  }
  const rates = (res?.rates || [])
    .filter((r: any) => r.total?.value)
    .map((r: any) => ({
      service_id: r.service_id,
      carrier: r.carrier_name,
      service: r.service_name,
      total: cents(r.total.value),
      currency: r.total.currency || "CAD",
      days: r.transit_time_not_available ? null : (r.transit_time_days ?? null),
      paperless: !!r.paperless,
    }))
    .filter((r: any) => !/freight|ltl|pallet/i.test(r.service))
    .sort((a: any, b: any) => a.total - b.total);
  return { pickup: pd.iso, rates, done: !!res?.status?.done };
}

async function htsCheck(code: string, name: string, description: string) {
  try {
    const r = await fc("/shipment/hts-validate", { method: "POST", body: JSON.stringify({ data: [{ code, name, description }] }) });
    const rec = r?.[0]?.recommended_array?.[0];
    return rec?.valid_code ? { code: rec.valid_code.replace(/\D/g, ""), text: rec.valid_description } : { code, text: "" };
  } catch {
    return { code, text: "" };
  }
}

let hs7Cache: string | null = null;
async function hs7Base64(admin: any) {
  if (hs7Cache) return hs7Cache;
  const [bucket, ...rest] = env("HS7_PATH", "private-docs/HS7_BLANKET_2026-2027.pdf").split("/");
  const { data, error } = await admin.storage.from(bucket).download(rest.join("/"));
  if (error || !data) throw new Error("HS-7 file not found in storage (" + bucket + "/" + rest.join("/") + ")");
  const buf = new Uint8Array(await data.arrayBuffer());
  let s = "";
  for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  hs7Cache = btoa(s);
  return hs7Cache;
}

async function paymentMethodId() {
  const fixed = env("FREIGHTCOM_PAYMENT_METHOD_ID");
  if (fixed) return fixed;
  const pm = await fc("/finance/payment-methods");
  const list = Array.isArray(pm) ? pm : pm.payment_methods || pm.data || [];
  const card = list.find((p: any) => /main business/i.test(p.label || "")) || list.find((p: any) => /6056/.test(p.label || ""));
  if (!card) throw new Error("Main Business Card not found in Freightcom payment methods");
  return card.id;
}

const CARRIER_CODE: [RegExp, string][] = [[/ups/i, "UPS"], [/canpar/i, "Canpar"], [/purolator/i, "Purolator"], [/fedex/i, "FedEx"], [/dhl/i, "DHL"], [/canada post/i, "CanadaPost"], [/loomis/i, "Loomis"]];

async function book(admin: any, o: any, box: any, pick: any, customs: any) {
  const pd = pickupDate();
  const isUS = o.shipTo.country === "US";
  const carrier = pick.carrier || "";
  // One pickup per carrier per day: later labels ride on the pickup already booked today (like "Add to existing scheduled pickup").
  const { data: same } = await admin.from("ebay_shipments").select("order_id").eq("pickup_date", pd.iso).ilike("carrier", carrier).limit(1);
  const pickup_details = same?.length
    ? { pre_scheduled_pickup: true }
    : { date: { year: pd.year, month: pd.month, day: pd.day }, ready_at: { hour: 10, minute: 0 }, ready_until: { hour: 17, minute: 0 }, pickup_location: "Office", contact_name: "Ali Hosseini", contact_phone_number: { number: "7054261313" } };

  const body: any = {
    unique_id: "ebay-" + o.orderId,
    payment_method_id: await paymentMethodId(),
    service_id: pick.service_id,
    details: details(o, box, pd),
    pickup_details,
  };
  if (isUS) {
    const h = await htsCheck(customs.hts, customs.product_name, customs.description);
    customs.hts = h.code;
    body.customs_invoice = {
      source: "details",
      broker: { use_carrier: true },
      details: {
        tax_recipient: {
          type: "receiver", // DDU
          name: o.shipTo.name,
          address: destination(o).address,
          phone_number: { number: o.shipTo.phone || "7054261313" },
          reason_for_export: "commercially-sold-goods",
        },
        products: [{
          product_name: customs.product_name,
          weight: { unit: "lb", value: Number(box.lb) },
          hs_code: customs.hts,
          hsverified: true,
          provided_hscode: customs.hts,
          provided_description: customs.description,
          country_of_origin: customs.origin,
          num_units: 1,
          unit_price: { currency: "USD", value: String(Math.round(Number(o.price) * 100)) },
          description: customs.description,
          non_auto_parts: false,
        }],
      },
    };
    if (pick.paperless || /ups|fedex/i.test(carrier)) {
      body.paperless_customs_documents = [{ type: "declaration", file_name: "HS7_BLANKET_2026-2027.pdf", file_base64: await hs7Base64(admin) }];
    }
  }

  const created = await fc("/shipment", { method: "POST", body: JSON.stringify(body) });
  let sh: any = null;
  for (let i = 0; i < 30; i++) {
    await sleep(i < 5 ? 1500 : 2500);
    const g = await fc(`/shipment/${created.id}`);
    sh = g.shipment || g;
    if (sh.primary_tracking_number && sh.labels?.length) break;
    if (sh.state === "cancelled") throw new Error("Freightcom cancelled the booking");
  }
  if (!sh?.primary_tracking_number) throw new Error("Booked but no tracking yet (Freightcom id " + created.id + "). Check Freightcom.");

  const label = (sh.labels || []).find((l: any) => l.format === "pdf" && l.size === "letter") || (sh.labels || []).find((l: any) => l.format === "pdf") || sh.labels[0];
  const carrierCode = (CARRIER_CODE.find(([re]) => re.test(sh.rate?.carrier_name || carrier)) || [null, "Other"])[1];

  // tracking → eBay
  let ebayOk = false, ebayErr = "";
  try {
    await ebay(`/sell/fulfillment/v1/order/${encodeURIComponent(o.orderId)}/shipping_fulfillment`, {
      method: "POST",
      body: JSON.stringify({ lineItems: o.lineItems, shippedDate: new Date().toISOString(), shippingCarrierCode: carrierCode, trackingNumber: sh.primary_tracking_number }),
    });
    ebayOk = true;
  } catch (e) { ebayErr = String((e as Error).message || e); }

  const row = {
    order_id: o.orderId,
    title: o.title,
    sku: o.sku,
    buyer: o.shipTo.name,
    country: o.shipTo.country,
    carrier: sh.rate?.carrier_name || carrier,
    service: sh.rate?.service_name || pick.service,
    total_cents: sh.rate?.total?.value ? Number(sh.rate.total.value) : Math.round(Number(pick.total) * 100),
    tracking: sh.primary_tracking_number,
    label_url: label?.url || null,
    customs_invoice_url: sh.customs_invoice_url || null,
    freightcom_id: created.id,
    transaction_number: sh.transaction_number || null,
    pickup_date: pd.iso,
    pickup_confirmation: sh.pickup_confirmation_number || null,
    hts: isUS ? customs.hts : null,
    origin_country: isUS ? customs.origin : null,
    box: box,
    ebay_tracking_ok: ebayOk,
    ebay_error: ebayErr || null,
  };
  await admin.from("ebay_shipments").upsert(row, { onConflict: "order_id" });
  return row;
}

// ───────────────────────────────────────── handler
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const url = env("SUPABASE_URL");
    const admin = createClient(url, env("SUPABASE_SERVICE_ROLE_KEY"));
    const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: u } = await admin.auth.getUser(jwt);
    if (!u?.user) return json({ error: "Sign in first" }, 401);
    const { data: prof } = await admin.from("profiles").select("role").eq("id", u.user.id).maybeSingle();
    if (prof?.role !== "owner") return json({ error: "Owner only" }, 403);

    const b = await req.json().catch(() => ({}));
    if (b.action === "orders") {
      const f = encodeURIComponent("orderfulfillmentstatus:{NOT_STARTED|IN_PROGRESS}");
      const { j } = await ebay(`/sell/fulfillment/v1/order?filter=${f}&limit=100`);
      const orders = (j.orders || [])
        .filter((o: any) => o.orderPaymentStatus === "PAID" && (o.cancelStatus?.cancelState || "NONE_REQUESTED") === "NONE_REQUESTED")
        .map(slimOrder);
      const ids = orders.map((o: any) => o.orderId);
      const { data: done } = ids.length ? await admin.from("ebay_shipments").select("order_id, tracking, carrier, service, total_cents, pickup_date, pickup_confirmation, country, freightcom_id, label_url, ebay_tracking_ok, ebay_error").in("order_id", ids) : { data: [] };
      const m = Object.fromEntries((done || []).map((d: any) => [d.order_id, d]));
      return json({ orders: orders.map((o: any) => ({ ...o, shipped: m[o.orderId] || null })), pickup: pickupDate().iso });
    }
    if (b.action === "quote") {
      const o = await getOrder(b.orderId);
      return json({ order: o, ...(await quote(o, b.box)) });
    }
    if (b.action === "book") {
      const { data: prev } = await admin.from("ebay_shipments").select("*").eq("order_id", b.orderId).maybeSingle();
      if (prev?.tracking) return json({ shipment: prev, already: true });
      const o = await getOrder(b.orderId);
      const customs = { ...o.guess, ...(b.customs || {}) };
      return json({ shipment: await book(admin, o, b.box, b.pick, customs) });
    }
    if (b.action === "retry_tracking") {
      const { data: s } = await admin.from("ebay_shipments").select("*").eq("order_id", b.orderId).maybeSingle();
      if (!s?.tracking) return json({ error: "No shipment for this order" }, 404);
      const o = await getOrder(b.orderId);
      const code = (CARRIER_CODE.find(([re]) => re.test(s.carrier)) || [null, "Other"])[1];
      await ebay(`/sell/fulfillment/v1/order/${encodeURIComponent(o.orderId)}/shipping_fulfillment`, {
        method: "POST",
        body: JSON.stringify({ lineItems: o.lineItems, shippedDate: new Date().toISOString(), shippingCarrierCode: code, trackingNumber: s.tracking }),
      });
      await admin.from("ebay_shipments").update({ ebay_tracking_ok: true, ebay_error: null }).eq("order_id", b.orderId);
      return json({ ok: true });
    }
    if (b.action === "label") {
      // fresh label/customs links from Freightcom (stored links may expire)
      const { data: s } = await admin.from("ebay_shipments").select("freightcom_id").eq("order_id", b.orderId).maybeSingle();
      if (!s?.freightcom_id) return json({ error: "No shipment" }, 404);
      const g = await fc(`/shipment/${s.freightcom_id}`);
      const sh = g.shipment || g;
      const label = (sh.labels || []).find((l: any) => l.format === "pdf" && l.size === "letter") || (sh.labels || []).find((l: any) => l.format === "pdf");
      return json({ label_url: label?.url || null, customs_invoice_url: sh.customs_invoice_url || null });
    }
    if (b.action === "manual") {
      // Label was made by hand on the Freightcom website: just push the tracking to eBay and remember it.
      const tracking = String(b.tracking || "").replace(/\s+/g, "").toUpperCase();
      if (tracking.length < 8) return json({ error: "Tracking number looks too short" }, 400);
      const carrier = String(b.carrier || "").trim() ||
        (/^1Z/.test(tracking) ? "UPS" : /^D\d{15,}$/.test(tracking) ? "Canpar" : "");
      if (!carrier) return json({ error: "Pick the carrier" }, 400);
      const code = (CARRIER_CODE.find(([re]) => re.test(carrier)) || [null, "Other"])[1];
      const o = await getOrder(b.orderId);
      await ebay(`/sell/fulfillment/v1/order/${encodeURIComponent(o.orderId)}/shipping_fulfillment`, {
        method: "POST",
        body: JSON.stringify({ lineItems: o.lineItems, shippedDate: new Date().toISOString(), shippingCarrierCode: code, trackingNumber: tracking }),
      });
      const row = {
        order_id: o.orderId, title: o.title, sku: o.sku, buyer: o.shipTo.name, country: o.shipTo.country,
        carrier, service: "manual (Freightcom website)", tracking,
        total_cents: b.total ? Math.round(Number(b.total) * 100) : null,
        ebay_tracking_ok: true, ebay_error: null,
      };
      await admin.from("ebay_shipments").upsert(row, { onConflict: "order_id" });
      return json({ shipment: row });
    }
    if (b.action === "history") {
      const { data } = await admin.from("ebay_shipments").select("*").order("created_at", { ascending: false }).limit(50);
      return json({ shipments: data || [] });
    }
    return json({ error: "Unknown action" }, 400);
  } catch (e) {
    return json({ error: String((e as Error).message || e) }, 500);
  }
});
