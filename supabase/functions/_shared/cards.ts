/**
 * Card orders: shipping rule, labels and logging the sale in the partner ledger.
 *
 * Env vars (set as Supabase secrets):
 *   TCGTRACKING_API_KEY, TCGTRACKING_SHIPPER_NUMBER — envelope labels (tcgtracking.com)
 *   SHIPPO_API_KEY                                   — package labels (goshippo.com)
 *   EASYPOST_API_KEY (EASYPOST_TEST_KEY for previews) — postage printed on envelope labels (easypost.com)
 *   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY          — provided automatically
 *
 * The return address, default package and shipping prices live in the
 * shop_settings table (edited in the ledger's Shop tab).
 */

import { createClient } from 'npm:@supabase/supabase-js@2';
import { buyLetterPostage, stampLabel, type Postage } from './postage.ts';

export const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false },
});

export type Settings = {
  payout_partner_id: string | null;
  from_name: string | null;
  from_street1: string | null;
  from_street2: string | null;
  from_city: string | null;
  from_state: string | null;
  from_zip: string | null;
  from_phone: string | null;
  from_email: string | null;
  package_length_in: number;
  package_width_in: number;
  package_height_in: number;
  package_weight_oz: number;
  envelope_cents: number;
  envelope_cost_cents: number; // what an envelope label costs us (TCG doesn't return a price)
  package_cents: number;
  envelope_under_cents: number;
  envelope_max_cards: number; // more cards than this ship in a package
  envelope_postage: boolean; // buy USPS letter postage (EasyPost) and print it on the envelope label
  envelope_weight_tiers: WeightTier[]; // letter weight by card count, for that postage
  envelope_nonmachinable: boolean; // pay USPS's non-machinable surcharge on envelope postage
  auto_print: boolean; // send new labels straight to David's Rollo
  offers_enabled: boolean;
  offer_min_percent: number;
  parcel_template_id: string | null; // Shippo parcel template for packages (null = the "4 oz Ground" one)
};

export type OrderItem = {
  listing_id: string;
  title: string;
  set: string | null;
  number: string | null;
  category: string;
  price_cents: number;
  qty: number;
  photo: string | null; // private entry-photos name, for the ledger entry
  owner_id?: string | null; // whose item (null = shared 50/50)
  list_cents?: number; // listed price when a flash sale lowered it
  sale?: string;
};

export type ShipTo = {
  name: string;
  line1: string;
  line2: string | null;
  city: string;
  state: string;
  postal_code: string;
  country: string;
};

export type Order = {
  id: string;
  order_number: string;
  status: string;
  items: OrderItem[];
  subtotal_cents: number;
  shipping_cents: number;
  total_cents: number | null;
  method: 'envelope' | 'package';
  buyer_name: string | null;
  buyer_email: string | null;
  buyer_phone: string | null;
  ship_to: ShipTo | null;
  tracking_number: string | null;
  label_path: string | null;
  label_url: string | null;
  label_error: string | null;
  stripe_fee_cents: number | null;
  ledger_entry_id: string | null;
  print_requested_at?: string | null;
  /** Ships with an order the buyer already placed (Whatnot or this site): no label of its own. */
  combine_shipping?: boolean;
  combine_with?: string | null; // the earlier order number, if they gave it
  whatnot_username?: string | null;
};

/** "Up to `cards` cards weigh `oz` ounces." The last tier covers anything bigger. */
export type WeightTier = { cards: number; oz: number };

export const DEFAULT_TIERS: WeightTier[] = [{ cards: 2, oz: 1 }, { cards: 4, oz: 2 }, { cards: 5, oz: 3.5 }];

/** Letter weight for this many cards: the first tier that fits, else the heaviest. Never over USPS's 3.5 oz letter limit. */
export function envelopeOunces(cards: number, tiers: WeightTier[] | null | undefined): number {
  const list = (tiers?.length ? tiers : DEFAULT_TIERS).filter((t) => t.cards > 0 && t.oz > 0).sort((a, b) => a.cards - b.cards);
  const tier = list.find((t) => cards <= t.cards) ?? list[list.length - 1] ?? { oz: 1 };
  return Math.min(3.5, tier.oz);
}

export async function loadSettings(): Promise<Settings> {
  const { data, error } = await db.from('shop_settings').select('*').eq('id', 1).single();
  if (error) throw error;
  return data as Settings;
}

/** Per-listing shipping choice from the ledger (shop_listings.shipping). */
export type ShipChoice = 'auto' | 'envelope' | 'package' | 'free';

/**
 * Envelope for a few cards under the cutoff; a package for more cards, a bigger total, or anything sealed.
 * Listings can override that: `package` puts the whole cart in a package, `envelope` items skip the
 * sealed and price checks (the card limit still applies), and any `free` item makes the order ship free.
 */
export function shippingFor(items: (Pick<OrderItem, 'price_cents' | 'qty' | 'category'> & { ship?: ShipChoice | null })[], s: Pick<Settings, 'envelope_cents' | 'package_cents' | 'envelope_under_cents' | 'envelope_max_cards'>) {
  const subtotal = items.reduce((n, it) => n + it.price_cents * it.qty, 0);
  const cards = items.reduce((n, it) => n + it.qty, 0);
  const ruled = items.filter((it) => it.ship !== 'envelope');
  const ruledTotal = ruled.reduce((n, it) => n + it.price_cents * it.qty, 0);
  const bulky = items.some((it) => it.ship === 'package') || ruled.some((it) => it.category === 'sealed') || cards > (s.envelope_max_cards ?? 5);
  const method: 'envelope' | 'package' = !bulky && ruledTotal < s.envelope_under_cents ? 'envelope' : 'package';
  const free = items.some((it) => it.ship === 'free');
  return { method, cents: free ? 0 : method === 'envelope' ? s.envelope_cents : s.package_cents, subtotal, free };
}

export const usd = (cents: number) => (cents / 100).toFixed(2);

// ---------------------------------------------------------------- labels --

export type LabelResult = {
  tracking_number: string;
  label_path?: string;
  label_url?: string;
  label_cost_cents?: number;
  carrier: string;
  postage_oz?: number; // envelope postage bought from EasyPost, at this weight
};

/**
 * Envelope label from TCG Tracking. Re-sending the same order number returns the existing label.
 * With envelope postage on in settings, USPS letter postage for the order's weight (by card count)
 * is bought from EasyPost and printed in the label's stamp corner; its price is the label cost.
 */
export async function tcgTrackingLabel(o: Order, s?: Settings, cards?: number, oz?: number): Promise<LabelResult> {
  const key = Deno.env.get('TCGTRACKING_API_KEY');
  const shipper = Deno.env.get('TCGTRACKING_SHIPPER_NUMBER');
  if (!key || !shipper) throw new Error('TCG Tracking isn’t connected yet (add TCGTRACKING_API_KEY and TCGTRACKING_SHIPPER_NUMBER)');
  const t = o.ship_to!;
  const headers = { 'Content-Type': 'application/json', 'X-Shipper-Number': shipper, 'X-API-Key': key };
  const res = await fetch('https://tcgtracking.com/api/v1/orders/', { // trailing slash: the bare path redirects and drops the POST
    method: 'POST',
    headers,
    body: JSON.stringify({
      source_order_id: o.order_number,
      customer_name: t.name || o.buyer_name,
      address_line1: t.line1,
      address_line2: t.line2 || undefined,
      customer_city: t.city,
      customer_state: t.state,
      zipcode: t.postal_code,
      customer_country: t.country === 'CA' ? 'CA' : 'US',
      envelope_size: 'L64', // 6x4 sticker for the Rollo
      items: o.items.map((it) => ({ name: it.title.slice(0, 80), quantity: it.qty, price: it.price_cents / 100 })),
    }),
  });
  const text = await res.text();
  let body: any = {};
  try {
    body = JSON.parse(text);
  } catch {
    // TCG Tracking's host sometimes puts its "One moment, please..." bot check in front of the API,
    // which answers 200 with a web page. Say so instead of "no tracking number".
    if (/<html/i.test(text)) {
      throw new Error('TCG Tracking’s website answered with its “One moment, please” bot check instead of the API, so no label was made. Try again later, or make this envelope by hand in TCG Tracking.');
    }
  }
  if (!res.ok && !(res.status === 500 && body.order_id)) {
    throw new Error(`TCG Tracking: ${body.message ?? res.status}`);
  }
  let pdf: string | undefined = body.pdf_base64;
  if (!pdf && body.order_id) {
    // Duplicate (a retry) or the PDF step failed: fetch the PDF separately.
    const r = await fetch(`https://tcgtracking.com/api/v1/orders/${body.order_id}/pdf?size=L64`, { headers });
    const b = await r.json().catch(() => ({}));
    pdf = b.pdf_base64;
  }
  if (!body.tracking_number) throw new Error('TCG Tracking didn’t return a tracking number');
  let label_path: string | undefined;
  let label_cost_cents: number | undefined;
  let postage_oz: number | undefined;
  if (pdf) {
    label_path = `${o.order_number}.pdf`;
    let bytes: Uint8Array = Uint8Array.from(atob(pdf), (c) => c.charCodeAt(0));
    if (s?.envelope_postage) {
      // A weight typed in by hand wins; otherwise the card count picks it from the weight tiers.
      const count = cards ?? o.items.reduce((n, it) => n + it.qty, 0);
      postage_oz = oz && oz > 0 ? Math.min(3.5, oz) : envelopeOunces(count, s.envelope_weight_tiers);
      const p = await envelopePostage(o, s, postage_oz);
      bytes = await stampLabel(bytes, p.pdf);
      label_cost_cents = p.cost_cents;
    }
    const { error } = await db.storage.from('shop-labels').upload(label_path, bytes, { contentType: 'application/pdf', upsert: true });
    if (error) throw new Error(`Saving the label: ${error.message}`);
  } else if (s?.envelope_postage) {
    throw new Error('TCG Tracking didn’t return the label PDF, so no postage was bought. Try again.');
  }
  return { tracking_number: body.tracking_number, label_path, label_cost_cents, postage_oz, carrier: 'TCG Tracking' };
}

/**
 * The order's letter postage. Bought once: the PDF and price are kept in shop-labels under postage/,
 * so a retry (say the label upload failed) reuses it instead of paying twice.
 */
async function envelopePostage(o: Order, s: Settings, oz: number): Promise<Postage> {
  const base = `postage/${o.order_number}`;
  const saved = await db.storage.from('shop-labels').download(`${base}.json`).then((r) => r.data?.text()).catch(() => null);
  if (saved) {
    const meta = JSON.parse(saved);
    const { data } = await db.storage.from('shop-labels').download(`${base}.pdf`);
    if (data) return { ...meta, pdf: new Uint8Array(await data.arrayBuffer()) };
  }
  if (!s.from_street1 || !s.from_city || !s.from_state || !s.from_zip) {
    throw new Error('Add your return address in the ledger (Settings → Shop & shipping) before buying postage');
  }
  const t = o.ship_to!;
  const p = await buyLetterPostage({
    reference: o.order_number,
    oz,
    nonmachinable: s.envelope_nonmachinable,
    to: { name: t.name || o.buyer_name || 'Customer', street1: t.line1, street2: t.line2, city: t.city, state: t.state, zip: t.postal_code },
    from: { name: s.from_name ?? 'DaBirddy', street1: s.from_street1, street2: s.from_street2, city: s.from_city, state: s.from_state, zip: s.from_zip, phone: s.from_phone },
  });
  await db.storage.from('shop-labels').upload(`${base}.pdf`, p.pdf, { contentType: 'application/pdf', upsert: true });
  await db.storage.from('shop-labels').upload(`${base}.json`, JSON.stringify({ cost_cents: p.cost_cents, tracking: p.tracking, shipment_id: p.shipment_id, oz }), { contentType: 'application/json', upsert: true });
  return p;
}

export type ParcelTemplate = { id: string; name: string; length: string; width: string; height: string; distance_unit: string; weight: string; weight_unit: string };

/** The parcel templates saved in the Shippo account (Settings → Parcel Templates). */
export async function parcelTemplates(): Promise<ParcelTemplate[]> {
  const key = Deno.env.get('SHIPPO_API_KEY');
  if (!key) return [];
  const r = await fetch('https://api.goshippo.com/user-parcel-templates/', { headers: { Authorization: `ShippoToken ${key}` } });
  if (!r.ok) throw new Error(`Shippo templates: ${r.status}`);
  const b = await r.json();
  return ((b.results ?? []) as any[]).map((t) => ({
    id: t.object_id, name: t.name ?? 'Template', length: String(t.length), width: String(t.width), height: String(t.height),
    distance_unit: t.distance_unit ?? 'in', weight: String(t.weight ?? ''), weight_unit: t.weight_unit ?? 'oz',
  }));
}

/** The default template: the one chosen in settings, else the one named like "4 oz Ground". */
export function defaultTemplate(templates: ParcelTemplate[], s: Pick<Settings, 'parcel_template_id'>): ParcelTemplate | null {
  if (s.parcel_template_id === 'custom') return null; // "Custom size" in settings
  return templates.find((t) => t.id === s.parcel_template_id)
    ?? templates.find((t) => /\b4\s*oz\b.*ground/i.test(t.name))
    ?? null;
}

/** The parcel to ship: a template (by id, or the default) or the package size in settings. */
async function parcelFor(s: Settings, templateId?: string | null) {
  const templates = await parcelTemplates().catch(() => []);
  const t = (templateId && templates.find((x) => x.id === templateId)) || defaultTemplate(templates, s);
  if (t) {
    // A template saved without a weight takes the weight from settings.
    const weight = t.weight && t.weight !== 'null' ? { weight: t.weight, mass_unit: t.weight_unit } : { weight: String(s.package_weight_oz), mass_unit: 'oz' };
    return { length: t.length, width: t.width, height: t.height, distance_unit: t.distance_unit, ...weight };
  }
  return {
    length: String(s.package_length_in), width: String(s.package_width_in), height: String(s.package_height_in),
    distance_unit: 'in', weight: String(s.package_weight_oz), mass_unit: 'oz',
  };
}

/** Package label from Shippo: cheapest USPS Ground Advantage, falling back to the cheapest USPS rate. */
export async function shippoLabel(o: Order, s: Settings, templateId?: string | null): Promise<LabelResult> {
  const key = Deno.env.get('SHIPPO_API_KEY');
  if (!key) throw new Error('Shippo isn’t connected yet (add SHIPPO_API_KEY)');
  if (!s.from_street1 || !s.from_city || !s.from_state || !s.from_zip) {
    throw new Error('Add your return address in the ledger (Settings → Shop & shipping)');
  }
  const t = o.ship_to!;
  const call = async (path: string, payload: unknown) => {
    const r = await fetch(`https://api.goshippo.com${path}`, {
      method: 'POST',
      headers: { Authorization: `ShippoToken ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const b = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Shippo: ${b.detail ?? JSON.stringify(b).slice(0, 200)}`);
    return b;
  };
  const shipment = await call('/shipments/', {
    async: false,
    address_from: {
      name: s.from_name ?? 'DaBirddy',
      street1: s.from_street1,
      street2: s.from_street2 ?? '',
      city: s.from_city,
      state: s.from_state,
      zip: s.from_zip,
      country: 'US',
      phone: s.from_phone ?? '',
      email: s.from_email ?? '',
    },
    address_to: {
      name: t.name || o.buyer_name,
      street1: t.line1,
      street2: t.line2 ?? '',
      city: t.city,
      state: t.state,
      zip: t.postal_code,
      country: t.country,
      phone: o.buyer_phone ?? '',
      email: o.buyer_email ?? '',
    },
    parcels: [await parcelFor(s, templateId)],
    metadata: o.order_number,
  });
  const rates: any[] = (shipment.rates ?? []).filter((r: any) => /usps/i.test(r.provider));
  if (!rates.length) throw new Error('Shippo returned no USPS rates for this address');
  const byPrice = (a: any, b: any) => Number(a.amount) - Number(b.amount);
  const ground = rates.filter((r) => /ground_advantage/i.test(r.servicelevel?.token ?? '')).sort(byPrice);
  const rate = (ground[0] ?? rates.sort(byPrice)[0]);
  const tx = await call('/transactions/', { rate: rate.object_id, label_file_type: 'PDF_4x6', async: false, metadata: o.order_number });
  if (tx.status !== 'SUCCESS') {
    throw new Error(`Shippo: ${(tx.messages ?? []).map((m: any) => m.text).join('; ') || tx.status}`);
  }
  return {
    tracking_number: tx.tracking_number,
    label_url: tx.label_url,
    label_cost_cents: Math.round(Number(rate.amount) * 100),
    carrier: 'USPS',
  };
}

/** USPS's take on an address, via Shippo: whether it exists, and its standard form. */
export type Verified = { valid: boolean; address: ShipTo; messages: string[] };

export async function verifyAddress(t: ShipTo): Promise<Verified> {
  const key = Deno.env.get('SHIPPO_API_KEY');
  if (!key) throw new Error('Address checking needs Shippo (add SHIPPO_API_KEY)');
  const r = await fetch('https://api.goshippo.com/addresses/', {
    method: 'POST',
    headers: { Authorization: `ShippoToken ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: t.name, street1: t.line1, street2: t.line2 ?? '', city: t.city, state: t.state,
      zip: t.postal_code, country: t.country || 'US', validate: true,
    }),
  });
  const b = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Address check failed: ${b.detail ?? r.status}`);
  const v = b.validation_results ?? {};
  return {
    valid: v.is_valid === true,
    address: {
      name: t.name,
      line1: b.street1 || t.line1,
      line2: b.street2 || null,
      city: b.city || t.city,
      state: b.state || t.state,
      postal_code: b.zip || t.postal_code,
      country: b.country || t.country || 'US',
    },
    messages: ((v.messages ?? []) as { text?: string }[]).map((m) => m.text ?? '').filter(Boolean),
  };
}

/**
 * Make the label for an order (if it hasn't got one) and save the result or
 * the error on the order. Never throws: a failed label is retried from the ledger.
 */
export async function makeLabel(orderId: string): Promise<{ ok: boolean; error?: string }> {
  const { data, error } = await db.from('shop_orders').select('*').eq('id', orderId).single();
  if (error) return { ok: false, error: error.message };
  const o = data as Order;
  if (o.tracking_number) return { ok: true };
  // Combined with an earlier order: these cards go in that order's package, so no label is bought.
  // The packing slip still prints; "Ship separately" in the ledger clears the flag and makes a label.
  if (o.combine_shipping) {
    const s = await loadSettings();
    if (s.auto_print && !o.print_requested_at) {
      await db.from('shop_orders').update({ print_requested_at: new Date().toISOString() }).eq('id', o.id);
    }
    return { ok: true };
  }
  if (!o.ship_to) return { ok: false, error: 'No shipping address on this order' };
  try {
    const s = await loadSettings();
    // Standardize the address the USPS way first; flag it if USPS can't find it.
    const check = await verifyAddress(o.ship_to).catch(() => null);
    if (check) {
      if (check.valid) o.ship_to = check.address;
      await db.from('shop_orders').update({
        ship_to: o.ship_to,
        address_warning: check.valid ? null : `USPS couldn’t confirm this address${check.messages[0] ? `: ${check.messages[0]}` : ''}. Check it with the buyer.`,
      }).eq('id', o.id);
    }
    const label = o.method === 'envelope' ? await tcgTrackingLabel(o, s) : await shippoLabel(o, s);
    const cost = label.label_cost_cents ?? (o.method === 'envelope' ? s.envelope_cost_cents : null);
    await db.from('shop_orders').update({
      tracking_number: label.tracking_number,
      label_path: label.label_path ?? null,
      label_url: label.label_url ?? null,
      label_cost_cents: cost,
      label_error: null,
      // The Rollo listener prints it now, or when someone taps Print in the ledger.
      ...(s.auto_print ? { print_requested_at: new Date().toISOString() } : {}),
    }).eq('id', o.id);
    // David's accounts pay for the label; the cost goes to the cards' owners.
    if (cost && s.payout_partner_id) await logPostage(o, cost, s.payout_partner_id, label);
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('label', o.order_number, msg);
    await db.from('shop_orders').update({ label_error: msg }).eq('id', o.id);
    return { ok: false, error: msg };
  }
}

// ---------------------------------------------------------------- ledger --

const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());

/**
 * Log the sale in the partner ledger, credited to the payout partner (whose
 * Stripe pays out). Each item's owner decides the split: shared items 50/50,
 * a partner's own items all theirs. An order mixing owners becomes one entry
 * per owner, with shipping and the Stripe fee shared out by item value. Once per order.
 */
type SalePart = { key: string; items: OrderItem[]; part: number; total: number; fee: number };

/** Splits a website order into one ledger line per card owner (shared cards together), pro-rating total and Stripe fee. */
function splitSale(o: Order, fee: number): SalePart[] {
  const groups = new Map<string, OrderItem[]>();
  for (const it of o.items) {
    const k = it.owner_id ?? 'shared';
    groups.set(k, [...(groups.get(k) ?? []), it]);
  }
  const keys = [...groups.keys()];
  const sub = o.subtotal_cents || 1;
  let leftTotal = o.total_cents!, leftFee = fee;
  return keys.map((key, i) => {
    const items = groups.get(key)!;
    const part = items.reduce((n, it) => n + it.price_cents * it.qty, 0);
    const last = i === keys.length - 1;
    const total = last ? leftTotal : Math.round((o.total_cents! * part) / sub);
    const f = last ? leftFee : Math.round((fee * part) / sub);
    leftTotal -= total;
    leftFee -= f;
    return { key, items, part, total, fee: f };
  });
}

const saleNote = (o: Order, p: SalePart, parts: number, fee: number) =>
  `Order ${o.order_number} · cards $${usd(p.part)}${parts > 1 ? ` (part of $${usd(o.subtotal_cents)})` : ''} + shipping${fee ? ` · Stripe fee $${usd(p.fee)}` : ''}`;

/**
 * Logs a website sale for the payout partner (David, whose Stripe account is paid). Amounts are net of
 * the Stripe fee, so the fee comes off David's cash and off each owner's share of the sale.
 */
export async function logSale(orderId: string): Promise<void> {
  const { data } = await db.from('shop_orders').select('*').eq('id', orderId).single();
  const o = data as Order | null;
  if (!o || o.ledger_entry_id || o.total_cents == null) return;
  const s = await loadSettings();
  if (!s.payout_partner_id) return;
  const fee = o.stripe_fee_cents ?? 0;
  const parts = splitSale(o, fee);
  let firstId: string | null = null;
  for (const p of parts) {
    const net = (p.total - p.fee) / 100;
    const id = crypto.randomUUID();
    const names = p.items.map((it) => (it.qty > 1 ? `${it.qty}× ${it.title}` : it.title)).join(', ');
    const desc = `Website ${o.order_number}: ${names}`;
    const { error } = await db.from('entries').insert({
      id,
      occurred_on: today(),
      kind: 'sell',
      partner_id: s.payout_partner_id,
      amount: net,
      owner_id: p.key === 'shared' ? null : p.key,
      fee: p.fee / 100,
      platform: 'DaBirddy.com',
      description: desc.length > 200 ? desc.slice(0, 197) + '…' : desc,
      note: saleNote(o, p, parts.length, fee),
      source: 'import',
      photos: p.items.map((it) => it.photo).filter(Boolean),
      payments: [{ method: 'payout', amount: net }],
      created_by: s.payout_partner_id,
    });
    if (error) {
      console.error('ledger entry', o.order_number, error.message);
      return;
    }
    firstId ??= id;
  }
  await db.from('shop_orders').update({ ledger_entry_id: firstId }).eq('id', o.id);
}

/**
 * Stripe often hasn't settled the fee when the payment webhook runs, so a sale can be logged with no fee.
 * Once the order has its fee, this takes it off the sale's ledger lines. Lines someone edited by hand are left alone.
 */
export async function syncSaleFee(orderId: string): Promise<boolean> {
  const { data } = await db.from('shop_orders').select('*').eq('id', orderId).single();
  const o = data as Order | null;
  if (!o || !o.ledger_entry_id || o.total_cents == null || o.stripe_fee_cents == null) return false;
  const { data: rows } = await db.from('entries').select('id, owner_id, amount, fee')
    .eq('kind', 'sell').is('deleted_at', null).like('note', `Order ${o.order_number} ·%`);
  if (!rows?.length) return false;
  const logged = rows.reduce((n, r) => n + Math.round(Number(r.fee) * 100), 0);
  if (logged === o.stripe_fee_cents) return false;
  const before = splitSale(o, logged), after = splitSale(o, o.stripe_fee_cents);
  if (before.length !== rows.length) return false;
  let changed = false;
  for (const [i, p] of after.entries()) {
    const owner = p.key === 'shared' ? null : p.key;
    const row = rows.find((r) => r.owner_id === owner);
    if (!row || Math.round(Number(row.amount) * 100) !== before[i].total - before[i].fee) continue;
    const net = (p.total - p.fee) / 100;
    const { error } = await db.from('entries').update({
      amount: net,
      fee: p.fee / 100,
      payments: [{ method: 'payout', amount: net }],
      note: saleNote(o, p, after.length, o.stripe_fee_cents),
    }).eq('id', row.id);
    if (error) console.error('fee sync', o.order_number, error.message);
    else changed = true;
  }
  if (changed) console.log(`fee sync ${o.order_number}: Stripe fee $${usd(o.stripe_fee_cents)}`);
  return changed;
}

/**
 * Splits postage across the cards' owners by what each owner's cards sold for (shared cards together):
 * a $5 card of David's and a $7 card of Arjun's put 5/12 of the label on David and 7/12 on Arjun.
 */
export function splitPostage(cents: number, parts: { owner: string | null; value: number }[]): { owner: string | null; cents: number; value: number }[] {
  const groups = new Map<string | null, number>();
  for (const p of parts) groups.set(p.owner, (groups.get(p.owner) ?? 0) + Math.max(0, p.value));
  if (!groups.size) groups.set(null, 0);
  const keys = [...groups.keys()];
  const sum = [...groups.values()].reduce((n, v) => n + v, 0);
  let left = cents;
  return keys.map((owner, i) => {
    const value = groups.get(owner)!;
    const c = i === keys.length - 1 ? left : Math.round(sum ? (cents * value) / sum : cents / keys.length);
    left -= c;
    return { owner, cents: c, value };
  }).filter((p) => p.cents !== 0);
}

const dollars = (c: number) => (c / 100).toFixed(2);

/** "Tracked envelope · 2 oz USPS letter postage (EasyPost)" when we bought the postage. */
export const postageHow = (label: LabelResult) =>
  label.postage_oz ? `Tracked envelope · ${label.postage_oz} oz USPS letter postage (EasyPost)` : 'Tracked envelope';

/** Who was paid for the label: EasyPost for envelope postage, else TCG Tracking (envelope) or Shippo (package). */
export const postagePlatform = (method: 'envelope' | 'package', label: LabelResult) =>
  method === 'package' ? 'Shippo' : label.postage_oz ? 'EasyPost' : 'TCG Tracking';

/** David pays the label; the cost is split across the cards' owners (see splitPostage). One line per owner. */
async function logPostage(o: Order, cents: number, partnerId: string, label: LabelResult) {
  const parts = splitPostage(cents, o.items.map((it) => ({ owner: it.owner_id ?? null, value: it.price_cents * it.qty })));
  const how = o.method === 'envelope' ? postageHow(label) : `${label.carrier} package`;
  for (const p of parts) {
    const { error } = await db.from('entries').insert({
      occurred_on: today(),
      kind: 'expense',
      partner_id: partnerId,
      amount: -p.cents / 100,
      owner_id: p.owner, // null = shared (50/50)
      platform: postagePlatform(o.method, label),
      description: `Postage for website ${o.order_number}`,
      note: parts.length > 1
        ? `${how} · $${dollars(cents)} label split by card price: this part $${dollars(p.cents)} for $${dollars(p.value)} of $${dollars(o.subtotal_cents)} in cards · tracking on the order`
        : `${how} · tracking on the order`,
      source: 'import',
      payments: [{ method: 'card', amount: p.cents / 100 }],
      created_by: partnerId,
    });
    if (error) console.error('postage entry', o.order_number, error.message);
  }
}
