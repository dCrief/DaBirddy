/**
 * /whatnot — takes a shop card off dabirddy.com (and so off eBay) when it sells on Whatnot.
 *
 * Shop cards are listed on David's Whatnot shop as Buy It Now products whose external_id is the
 * shop inventory # (S0060, D0005, ...). Every 5 minutes pg_cron posts { action: 'tick' } here. The
 * tick reads new Whatnot orders (Seller API, newest first, back to the last check), looks at each
 * order's items, and for every item that is one of our cards (product_external_id = inventory #, or
 * product_id = shop_listings.whatnot_product_id) takes the quantity off the listing with
 * whatnot_take_stock. At 0 the listing turns sold, which hides it on the site and, through the
 * existing eBay triggers, ends its eBay listing. Each order is looked at once (whatnot_orders).
 * The partners get a push ("Sold on Whatnot"), or a warning when the card had already sold
 * somewhere else, so the Whatnot order can be cancelled.
 *
 * Nothing is written to the ledger: Whatnot payouts are logged by hand per stream.
 *
 * Orders placed outside a live show (show_id null, e.g. Buy It Now) are kept with their buyer,
 * items and shipment, and refreshed each tick, so they appear in the ledger's Shop → To ship
 * list until they ship. Whatnot makes and pays for their labels (see action 'label' below).
 *
 * The other way: each listing has a "List on Whatnot" switch (shop_listings.whatnot). When it's
 * on and the card is live, the card is a Buy It Now product on Whatnot at the shop quantity and the
 * shop price + 11% rounded up (the product is created the first time, after checking Whatnot for one
 * with the same external_id). Otherwise its Whatnot stock is 0, and switching it off also takes it
 * off the Whatnot shop. Any change to the switch, quantity, status or price marks the listing
 * whatnot_dirty and a trigger posts { action: 'push', id }; the tick pushes anything still dirty.
 * The tick also links listings to products already on Whatnot (external_id = inventory #) and turns
 * their switch on. Cards whose Whatnot price is over $20 get the 7x5 bubble mailer, 3 oz package
 * profile instead of the Cards envelope one (set on create, and changed when the price crosses $20).
 *
 * The ledger's Label button posts { action: 'label', order_id } with the partner's own token: the
 * function asks Whatnot to make the label for that order's shipment (Whatnot buys it, from the
 * shipping the buyer paid), waits up to ~25 s for it, keeps a copy, queues it for the Rollo when
 * auto print is on, and returns the label + packing slip PDF link.
 *
 * The ledger's Label button posts { action: 'label', order_id } with the partner's own token: the
 * function asks Whatnot to make the label for that order's shipment (Whatnot buys it, from the
 * shipping the buyer paid), waits up to ~25 s for it, keeps a copy, queues it for the Rollo when
 * auto print is on, and returns the label + packing slip PDF link.
 *
 * Callers:
 *   x-hub-token (vault shop_sync_token): { action: 'tick' | 'status' } | { action: 'push', id }
 *   a signed-in partner (Authorization): { action: 'label', order_id }
 *
 * Secret: WHATNOT_TOKEN, a Whatnot personal access token (wn_pat_tk_...) with read:orders,
 * read:inventory and write:inventory, made at whatnot.com/dashboard/developer?tab=tokens.
 * Deploy with --no-verify-jwt.
 */

import { createClient } from 'npm:@supabase/supabase-js@2';
import { db, loadSettings } from '../_shared/cards.ts';
import { combinedPdf } from '../_shared/labelpdf.ts';
import { money, notifyLedger } from '../_shared/push.ts';
import { recordReturns } from '../_shared/returns.ts';

const API = 'https://api.whatnot.com/seller-api/rest/v2';
const TOKEN = Deno.env.get('WHATNOT_TOKEN') ?? '';
const BUDGET_MS = 110_000; // stay well inside the function time limit
const SKIP_STATUS = new Set(['failed', 'cancelled', 'canceled', 'refunded']);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const cents = (m?: { amount?: string } | null) => (m?.amount ? Math.round(Number(m.amount) * 100) : 0);

type Order = {
  id: string;
  status: string;
  transaction_type: string | null;
  show_id?: string | null;
  url?: string | null;
  buyer?: { username?: string; display_name?: string } | null;
  amounts?: { total?: { amount: string }; subtotal?: { amount: string }; shipping?: { amount: string } } | null;
  created_at: string;
  cancelled_at?: string | null;
};
type Item = {
  id: string;
  product_id: string | null;
  product_external_id: string | null;
  quantity: number;
  unit_price?: { amount: string } | null;
  purchased_item?: { title?: string; sku?: string | null } | null;
  shipment_id?: string | null;
};

class WhatnotError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

// The API allows 2 requests a second.
let lastCall = 0;
async function wn(path: string, body?: unknown, method?: string): Promise<any> {
  const wait = lastCall + 550 - Date.now();
  if (wait > 0) await sleep(wait);
  for (let attempt = 0; ; attempt++) {
    lastCall = Date.now();
    const r = await fetch(API + path, {
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      headers: { Authorization: `Bearer ${TOKEN}`, accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (r.status === 429 && attempt < 3) {
      await sleep(1500 * (attempt + 1));
      continue;
    }
    const text = await r.text();
    if (!r.ok) throw new WhatnotError(r.status, `Whatnot ${r.status} ${path}: ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : null;
  }
}

async function items(orderId: string): Promise<Item[]> {
  const out: Item[] = [];
  let cursor: string | null = null;
  do {
    const r = await wn(`/orders/${orderId}/items?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    out.push(...((r?.data ?? []) as Item[]));
    cursor = r?.next_cursor ?? null;
  } while (cursor);
  return out;
}

/** Look at one order once. Returns true when it had one of our cards. */
async function takeOrder(o: Order): Promise<boolean> {
  const list = await items(o.id);
  // Claim the order first so two runs can't both take it.
  // Sold outside a live show (Buy It Now in the shop): it goes in the ledger's To ship list, so
  // keep the buyer, items and shipment for every one of these, ours or not.
  const inShow = !!o.show_id;
  const { error: ce } = await db.from('whatnot_orders').insert({
    order_id: o.id,
    ordered_at: o.created_at,
    status: o.status,
    transaction_type: o.transaction_type,
    total_cents: cents(o.amounts?.total),
    subtotal_cents: cents(o.amounts?.subtotal),
    shipping_cents: cents(o.amounts?.shipping),
    show_id: o.show_id ?? null,
    in_show: inShow,
    order_url: o.url ?? null,
    ...(inShow ? {} : {
      buyer: o.buyer?.username ?? null,
      buyer_name: o.buyer?.display_name ?? null,
      items: list,
      shipment_id: list.find((it) => it.shipment_id)?.shipment_id ?? null,
    }),
  });
  if (ce) {
    if (/duplicate/i.test(ce.message)) return false;
    throw new Error(`save order ${o.id}: ${ce.message}`);
  }
  type Taken = { title: string; before: number; after: number; qty: number; price: number; inv: string | null };
  const taken: Taken[] = [];
  const ids: string[] = [];
  for (const it of list) {
    const ext = it.product_external_id?.trim().toUpperCase() || null;
    if (!ext && !it.product_id) continue;
    const { data, error } = await db.rpc('whatnot_take_stock', {
      p_external: ext,
      p_product: it.product_id,
      p_qty: Math.max(1, it.quantity || 1),
    });
    if (error) throw new Error(`take stock ${o.id}: ${error.message}`);
    const row = (data ?? [])[0];
    if (!row) continue;
    ids.push(row.id);
    taken.push({ title: row.title, before: row.quantity_before, after: row.quantity, qty: it.quantity || 1, price: cents(it.unit_price), inv: row.inventory_no });
  }

  if (!taken.length) return false;
  const clash = taken.filter((t) => t.before < t.qty);
  const short = ids.filter((_, i) => taken[i].before < taken[i].qty);
  await db.from('whatnot_orders').update({ matched: true, buyer: o.buyer?.username ?? null, items: list, listing_ids: ids, short_listing_ids: short }).eq('order_id', o.id);

  const names = taken.map((t) => `${t.qty > 1 ? `${t.qty}× ` : ''}${t.title}${t.inv ? ` (${t.inv})` : ''}`).join(', ');
  const total = taken.reduce((n, t) => n + t.price * t.qty, 0);
  await notifyLedger('orders', clash.length
    ? {
      title: 'Whatnot sale: card already sold',
      body: `${clash.map((t) => t.title).join(', ')} sold on Whatnot but was already gone from the shop. Cancel the Whatnot order if you can't fill it.`,
      tag: `whatnot-${o.id}`,
    }
    : { title: 'Sold on Whatnot', body: `${names} · ${money(total)}. Taken off the site and eBay.`, tag: `whatnot-${o.id}` });
  return true;
}

// ---- Non-show orders: keep To ship up to date ----

// Shipment statuses that mean the package is on its way (scanned by USPS or later).
// A printed label alone doesn't count: the card may not be packed yet.
const MOVING = /transit|deliver|accepted|picked_up|out_for|returned/i;

/**
 * Refresh the open non-show orders (not marked shipped in the ledger): order status, shipment
 * status, drop-off due date and tracking. Once Whatnot sees the package moving, or the order
 * is no longer waiting on us, it is marked shipped and leaves To ship by itself.
 */
async function refreshOpen(started: number): Promise<number> {
  const { data: open, error } = await db.from('whatnot_orders')
    .select('order_id, shipment_id, items, label_path')
    .eq('in_show', false)
    .is('shipped_at', null)
    .order('refreshed_at', { ascending: true, nullsFirst: true })
    .limit(25);
  if (error) throw new Error(`open orders: ${error.message}`);
  let n = 0;
  for (const row of open ?? []) {
    if (Date.now() - started > BUDGET_MS) break;
    try {
      const o = (await wn(`/orders/${row.order_id}`)) as Order;
      let list = (row.items ?? []) as Item[];
      if (!list.length) list = await items(row.order_id);
      const sid = row.shipment_id ?? list.find((it) => it.shipment_id)?.shipment_id ?? null;
      const ship = sid ? await wn(`/shipments/${sid}`).catch(() => null) : null;
      const moving = !!ship && MOVING.test(ship.status ?? '');
      const done = SKIP_STATUS.has(o.status) || moving || /^(completed|complete|shipped|delivered|fulfilled)$/.test(o.status);
      await db.from('whatnot_orders').update({
        status: o.status,
        order_url: o.url ?? null,
        total_cents: cents(o.amounts?.total),
        subtotal_cents: cents(o.amounts?.subtotal),
        shipping_cents: cents(o.amounts?.shipping),
        buyer: o.buyer?.username ?? null,
        buyer_name: o.buyer?.display_name ?? null,
        items: list,
        shipment_id: sid,
        shipment_status: ship?.status ?? null,
        dropoff_due: ship?.dropoff_due ?? null,
        tracking_code: ship?.tracking?.tracking_code ?? null,
        ...(ship?.documents?.label_url ? { label_url: ship.documents.label_url } : {}),
        ...(ship?.documents?.label_url && !row.label_path ? { label_path: await saveLabel(row.order_id, ship.documents.label_url) } : {}),
        refreshed_at: new Date().toISOString(),
        ...(done ? { shipped_at: new Date().toISOString() } : {}),
      }).eq('order_id', row.order_id);
      n++;
    } catch (err) {
      console.error('whatnot refresh', row.order_id, (err as Error).message);
      await db.from('whatnot_orders').update({ refreshed_at: new Date().toISOString() }).eq('order_id', row.order_id);
    }
  }
  return n;
}

// ---- Cancelled / refunded orders → back in stock ----

const GONE_STATUS = new Set(['cancelled', 'canceled', 'refunded', 'failed']);

/**
 * Our Whatnot orders from the last 60 days, a few per tick (least recently checked first): when
 * Whatnot shows one cancelled or refunded, its cards come back. A card whose package USPS hasn't
 * scanned is still here and goes straight back in stock (and back on eBay/Whatnot); one that was
 * on its way waits in the ledger's "Coming back" list until it's in hand. Cards that had already
 * sold elsewhere when the order came in (short_listing_ids) are left alone.
 */
async function checkRefunds(started: number): Promise<number> {
  const since = new Date(Date.now() - 60 * 86400_000).toISOString();
  const { data: rows, error } = await db.from('whatnot_orders')
    .select('order_id, listing_ids, short_listing_ids, shipment_id, items')
    .eq('matched', true).gte('ordered_at', since)
    .order('refund_checked_at', { ascending: true, nullsFirst: true })
    .limit(8);
  if (error) throw new Error(`refund check: ${error.message}`);
  let found = 0;
  for (const row of rows ?? []) {
    if (Date.now() - started > BUDGET_MS) break;
    try {
      const o = (await wn(`/orders/${row.order_id}`)) as Order;
      const gone = GONE_STATUS.has(o.status) || !!o.cancelled_at;
      if (gone) {
        const short = new Set((row.short_listing_ids ?? []) as string[]);
        const ids = ((row.listing_ids ?? []) as string[]).filter((id) => !short.has(id));
        if (ids.length) {
          const list = ((row.items ?? []) as Item[]).length ? (row.items as Item[]) : await items(row.order_id);
          const sid = row.shipment_id ?? list.find((it) => it.shipment_id)?.shipment_id ?? null;
          const ship = sid ? await wn(`/shipments/${sid}`).catch(() => null) : null;
          const shipped = !!ship && MOVING.test(ship.status ?? '');
          const reason = o.status === 'refunded' ? 'Refunded' : 'Cancelled';
          found += await recordReturns('whatnot', row.order_id, ids.map((id) => ({ listingId: id, qty: 1, reason, shipped })));
        }
      }
      await db.from('whatnot_orders').update({ status: o.status, refund_checked_at: new Date().toISOString() }).eq('order_id', row.order_id);
    } catch (err) {
      console.error('whatnot refund check', row.order_id, (err as Error).message);
      await db.from('whatnot_orders').update({ refund_checked_at: new Date().toISOString() }).eq('order_id', row.order_id);
    }
  }
  return found;
}

/**
 * Make (or fetch) the Whatnot label for a non-show order. Whatnot queues label generation, so poll
 * the shipment for its label PDF. The PDF is saved in shop-labels (whatnot/WN<id>.pdf), sent to
 * the Rollo when auto print is on (label + packing slip, like every other package), and the
 * combined label + slip PDF link is returned. If Whatnot isn't done in time, pending is returned
 * and the tick saves the label later.
 */
async function label(orderId: string, mayPrint = true): Promise<{ ok: boolean; url?: string; tracking_code?: string | null; pending?: boolean; printing?: boolean; error?: string }> {
  const { data: row } = await db.from('whatnot_orders').select('order_id, in_show, shipment_id, items, label_path, print_requested_at').eq('order_id', orderId).maybeSingle();
  if (!row) return { ok: false, error: 'Order not found' };
  if (row.in_show) return { ok: false, error: 'Show orders get their labels in Whatnot' };
  if (!row.label_path) {
    let sid: string | null = row.shipment_id ?? ((row.items ?? []) as Item[]).find((it) => it.shipment_id)?.shipment_id ?? null;
    if (!sid) sid = (await items(orderId)).find((it) => it.shipment_id)?.shipment_id ?? null;
    if (!sid) return { ok: false, error: 'Whatnot has no shipment for this order yet' };

    let ship = await wn(`/shipments/${sid}`);
    if (!ship?.documents?.label_url) {
      try {
        await wn(`/shipments/${sid}/generate_label`, undefined, 'POST');
      } catch (err) {
        // 409: the shipment's state blocks it (often: a label already exists). Look once more below.
        if (!(err instanceof WhatnotError && err.status === 409)) {
          return { ok: false, error: (err as Error).message.replace(/^Whatnot \d+ \S+: /, '').slice(0, 300) };
        }
      }
      await db.from('whatnot_orders').update({ label_requested_at: new Date().toISOString() }).eq('order_id', orderId);
      for (let i = 0; i < 10 && !ship?.documents?.label_url; i++) {
        await sleep(2500);
        ship = await wn(`/shipments/${sid}`);
      }
    }
    const patch: Record<string, unknown> = {
      shipment_id: sid,
      shipment_status: ship?.status ?? null,
      tracking_code: ship?.tracking?.tracking_code ?? null,
      label_url: ship?.documents?.label_url ?? null,
      dropoff_due: ship?.dropoff_due ?? null,
    };
    if (ship?.documents?.label_url) {
      const saved = await saveLabel(orderId, ship.documents.label_url);
      if (saved) patch.label_path = saved;
    }
    await db.from('whatnot_orders').update(patch).eq('order_id', orderId);
    if (!patch.label_path && !patch.label_url) return { ok: true, pending: true };
  }
  // Send it to the Rollo like a website order's label, if auto print is on.
  let printing = false;
  const s = await loadSettings();
  if (s.auto_print && mayPrint && !row.print_requested_at) {
    await db.from('whatnot_orders').update({ print_requested_at: new Date().toISOString() }).eq('order_id', orderId);
    printing = true;
  }
  const pdf = await combinedPdf('whatnot', orderId);
  if (!pdf.ok) return { ok: false, error: pdf.error };
  const { data: after } = await db.from('whatnot_orders').select('tracking_code').eq('order_id', orderId).single();
  return { ok: true, url: pdf.url, tracking_code: after?.tracking_code ?? null, printing };
}

/** Keep a copy of Whatnot's label PDF (its link may not last). Returns the storage path. */
async function saveLabel(orderId: string, url: string): Promise<string | null> {
  try {
    let r = await fetch(url);
    if (r.status === 401 || r.status === 403) r = await fetch(url, { headers: { Authorization: `Bearer ${TOKEN}` } });
    if (!r.ok) throw new Error(`download ${r.status}`);
    const path = `whatnot/WN${orderId}.pdf`;
    const { error } = await db.storage.from('shop-labels').upload(path, new Uint8Array(await r.arrayBuffer()), { contentType: 'application/pdf', upsert: true });
    if (error) throw new Error(error.message);
    return path;
  } catch (err) {
    console.error('whatnot label save', orderId, (err as Error).message);
    return null;
  }
}

// ---- Shop → Whatnot stock ----

// What a new Whatnot product looks like (same as the first bulk listing run).
const CATEGORY_POKEMON = '2';
const PROFILE_CARDS = '1302457'; // "Cards" shipping profile, 0.4 oz (envelope)
// David, 2026-12-01: cards over $20 on Whatnot ship in a 7x5 bubble mailer, at least 3 oz.
// Whatnot keeps this as one profile (8373022) but only accepts it written out, not by id.
const BUBBLE_OVER = 20;
const PROFILES = {
  cards: { id: PROFILE_CARDS },
  bubble: {
    name: 'Bubble mailer 7x5 (3 oz)',
    weight: { value: 3, unit: 'ounce' },
    dimensions: { length: 7, width: 5, height: 1, unit: 'inch' },
  },
} as const;
type ProfileKey = keyof typeof PROFILES;
const CONDITION_ATTR = '84';
const CONDITION: Record<string, { label: string; note: string }> = {
  nm: { label: 'Near Mint', note: 'Clean card with little to no wear.' },
  ex: { label: 'Light Played', note: 'Light edge or corner wear and minor surface scuffs. No major flaws.' },
  vg: { label: 'Moderately Played', note: 'Noticeable edge and corner wear, scuffs or light creasing.' },
  poor: { label: 'Heavily Played', note: 'Heavy wear, creases or other major flaws.' },
};
const PHOTO_BASE = `${Deno.env.get('SUPABASE_URL')}/storage/v1/object/public/shop-photos/`;

/** Whatnot price: shop price + 11%, rounded up to the next whole dollar. */
const whatnotPrice = (price: number) => Math.ceil(Math.round(Number(price) * 111) / 100);
/** Which package a card ships in on Whatnot, from its Whatnot price. */
const profileFor = (price: number): ProfileKey => (whatnotPrice(price) > BUBBLE_OVER ? 'bubble' : 'cards');

type Listing = {
  id: string;
  title: string;
  set_name: string | null;
  card_number: string | null;
  variant: string | null;
  category: string;
  price: number;
  quantity: number;
  photos: string[] | null;
  status: string;
  inventory_no: string | null;
  ebay_condition: string | null;
  whatnot: boolean;
  whatnot_product_id: string | null;
  whatnot_variant_id: string | null;
  whatnot_price: number | null;
  whatnot_synced_qty: number | null;
  whatnot_profile: string | null;
  updated_at: string;
};
const LISTING_COLS = 'id, title, set_name, card_number, variant, category, price, quantity, photos, status, inventory_no, ebay_condition, whatnot, whatnot_product_id, whatnot_variant_id, whatnot_price, whatnot_synced_qty, whatnot_profile, updated_at';

// The Whatnot external_id: the inventory #, else the listing id (as the first bulk listing run did).
const externalId = (l: Pick<Listing, 'inventory_no' | 'id'>) => (l.inventory_no || l.id).toUpperCase();

function productBody(l: Listing) {
  const num = l.card_number ? (/^[0-9]/.test(l.card_number) ? `#${l.card_number}` : l.card_number) : null;
  const full = [l.title, num, l.set_name, l.variant, 'Pokemon Card'].filter(Boolean).join(' ');
  const title = full.length <= 80 ? full : [l.title, num, l.set_name, l.variant].filter(Boolean).join(' ').slice(0, 80);
  const cond = CONDITION[l.ebay_condition ?? 'nm'] ?? CONDITION.nm;
  const description = [
    `Card: ${l.title}`,
    l.set_name && `Set: ${l.set_name}`,
    l.card_number && `Number: ${l.card_number}`,
    l.variant && `Printing: ${l.variant}`,
    `Condition: ${cond.label}. ${cond.note}`,
    'The photos are of the exact card you will receive.',
    'Shipped in a sleeve inside a semi-rigid card holder or toploader. Ships within 2 business days.',
    l.inventory_no && `Stock # ${l.inventory_no}`,
  ].filter(Boolean).join('\n');
  const media = (l.photos ?? []).filter((p) => /\.jpe?g$/i.test(p) && !/_(m|p|t)\.jpg$/i.test(p)).slice(0, 10)
    .map((p) => ({ url: PHOTO_BASE + p, alt: l.title }));
  return {
    title,
    category: { id: CATEGORY_POKEMON },
    description,
    external_id: externalId(l),
    attributes: [{ id: CONDITION_ATTR, value: cond.label }],
    dimension_profile: PROFILES[profileFor(l.price)],
    media,
  };
}

/** An existing Whatnot product with this external_id (so a card is never listed twice). */
async function findProduct(ext: string): Promise<string | null> {
  let cursor: string | null = null, pages = 0;
  do {
    const r = await wn(`/products?limit=50&reverse=true${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    const hit = ((r?.data ?? []) as { id: string; external_id: string | null }[]).find((p) => p.external_id?.trim().toUpperCase() === ext);
    if (hit) return hit.id;
    cursor = r?.next_cursor ?? null;
  } while (cursor && ++pages < 20);
  return null;
}

const firstVariant = async (pid: string): Promise<string | null> => (await wn(`/products/${pid}/variants?limit=5`))?.data?.[0]?.id ?? null;

/**
 * Make Whatnot match one listing. With the Whatnot switch on and the card live, it is on Whatnot as
 * Buy It Now at the shop quantity and shop price + 11% (the product is created the first time).
 * Otherwise its Whatnot stock is 0 and, if the switch is off, it's taken off the Whatnot shop.
 */
async function push(id: string): Promise<{ ok: boolean; qty?: number; created?: boolean; error?: string; skipped?: string }> {
  const { data } = await db.from('shop_listings').select(LISTING_COLS).eq('id', id).maybeSingle();
  const l = data as Listing | null;
  if (!l) return { ok: true, skipped: 'gone' };
  const want = l.whatnot && l.status === 'live' ? Math.max(0, l.quantity) : 0;
  const done = (fields: Record<string, unknown>) =>
    db.from('shop_listings').update({ whatnot_dirty: false, whatnot_error: null, ...fields }).eq('id', id).eq('updated_at', l.updated_at);
  try {
    let pid = l.whatnot_product_id, vid = l.whatnot_variant_id, created = false;
    if (!vid) {
      if (!want) {
        await done({});
        return { ok: true, skipped: 'not on Whatnot' };
      }
      if (l.category !== 'single') throw new Error('Only single cards can go on Whatnot for now');
      pid = await findProduct(externalId(l));
      if (!pid) {
        const body = productBody(l);
        if (!body.media.length) throw new Error('Add a photo first');
        pid = String((await wn('/products', body))?.id ?? '');
        if (!pid) throw new Error('Whatnot did not return a product id');
        created = true;
      }
      vid = await firstVariant(pid);
      if (!vid) throw new Error('Whatnot product has no variant');
      // Save the link right away so a retry never makes a second product.
      const { data: u } = await db.from('shop_listings').update({ whatnot_product_id: pid, whatnot_variant_id: vid }).eq('id', id).select('updated_at').single();
      if (u?.updated_at) l.updated_at = u.updated_at;
    }
    const fields: Record<string, unknown> = {};
    if (want) {
      const price = whatnotPrice(l.price);
      if (created || Number(l.whatnot_price) !== price) {
        const r = await wn(`/products/${pid}/variants`, { variants: [{ id: vid, price: { amount: String(price), currency: 'USD' } }] }, 'PATCH');
        if (r?.errors?.length) throw new Error(`Whatnot price: ${r.errors.map((e: { message?: string; code?: string }) => e.message ?? e.code).join(', ')}`);
        fields.whatnot_price = price;
      }
      // Over $20: bubble mailer, 3 oz. Back under: the Cards envelope profile again.
      const profile = profileFor(l.price);
      if (created) fields.whatnot_profile = profile;
      else if (profile !== (l.whatnot_profile ?? 'cards')) {
        await wn(`/products/${pid}`, { dimension_profile: PROFILES[profile] }, 'PATCH');
        fields.whatnot_profile = profile;
      }
    }
    const r = await wn('/inventory/set', {
      items: [{ variant_id: vid, quantity: want, idempotency_key: `${id}-${want}-${Date.parse(l.updated_at)}` }],
    });
    const res = r?.results?.[0];
    if (res && res.status !== 'applied') throw new Error(`Whatnot said ${res.status}${res.warnings?.length ? ` (${res.warnings.join(', ')})` : ''}`);
    fields.whatnot_synced_qty = res?.new_quantity ?? want;
    // Publish as Buy It Now when it's new or coming back; take it off the Whatnot shop when switched off.
    if (want && (created || !l.whatnot_synced_qty)) {
      await wn(`/merchandising/products/${pid}`, { transaction_type: 'buy_it_now', reserve_for_live: false });
    } else if (!l.whatnot && l.whatnot_synced_qty) {
      await wn(`/merchandising/products/${pid}`, { reserve_for_live: true });
    }
    // Only clear the flag if nothing changed while we were at it.
    await done(fields);
    return { ok: true, qty: want, created };
  } catch (err) {
    const msg = (err as Error).message.slice(0, 500);
    await db.from('shop_listings').update({ whatnot_error: msg }).eq('id', id).eq('updated_at', l.updated_at);
    return { ok: false, error: msg };
  }
}

async function pushDirty(started: number) {
  const { data } = await db.from('shop_listings').select('id').eq('whatnot_dirty', true).order('updated_at').limit(40);
  let pushed = 0, failed = 0;
  for (const r of data ?? []) {
    if (Date.now() - started > BUDGET_MS) break;
    const res = await push(r.id);
    if (res.ok) pushed++;
    else failed++;
  }
  return { pushed, failed };
}

/**
 * Link shop listings to their Whatnot product + variant by inventory # (external_id): live ones, and
 * ones that changed in the last 3 days (a card that sold on the site just after it was put on
 * Whatnot still gets linked, and so taken off Whatnot).
 */
async function link(started: number) {
  const recent = new Date(Date.now() - 3 * 86400_000).toISOString();
  const { data: open } = await db.from('shop_listings').select('id, inventory_no')
    .is('whatnot_variant_id', null).eq('category', 'single')
    .or(`status.eq.live,updated_at.gte.${recent}`);
  if (!open?.length) return 0;
  const want = new Map(open.map((l) => [externalId(l), l.id as string]));
  const found = new Map<string, string>(); // listing id -> product id
  let cursor: string | null = null, pages = 0;
  do {
    const r = await wn(`/products?limit=50&reverse=true${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    for (const p of (r?.data ?? []) as { id: string; external_id: string | null }[]) {
      const lid = p.external_id ? want.get(p.external_id.trim().toUpperCase()) : undefined;
      if (lid && !found.has(lid)) found.set(lid, p.id);
    }
    cursor = r?.next_cursor ?? null;
  } while (cursor && ++pages < 20 && found.size < want.size && Date.now() - started < BUDGET_MS);
  let linked = 0;
  for (const [lid, pid] of found) {
    if (Date.now() - started > BUDGET_MS) break;
    const v = await wn(`/products/${pid}/variants?limit=5`);
    const vid = v?.data?.[0]?.id;
    if (!vid) continue;
    // A card already on Whatnot has the switch on. Linking marks it dirty (trigger) without a ping;
    // pushDirty then makes Whatnot match the shop.
    const { error } = await db.from('shop_listings').update({ whatnot: true, whatnot_product_id: pid, whatnot_variant_id: vid }).eq('id', lid);
    if (error) console.error('whatnot link', lid, error.message);
    else linked++;
  }
  return linked;
}

async function tick() {
  const started = Date.now();
  const startedIso = new Date().toISOString();
  const { data: state } = await db.from('whatnot_sync').select('*').eq('id', 1).single();
  // Overlap the last check by an hour; orders already seen are skipped.
  const since = state?.orders_checked_at
    ? Date.parse(state.orders_checked_at) - 3600_000
    : Date.now() - 2 * 86400_000;

  let seenAll = true, looked = 0, matched = 0;
  try {
    let cursor: string | null = null;
    outer: do {
      const r = await wn(`/orders?limit=50&reverse=true${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      const orders = (r?.data ?? []) as Order[];
      if (!orders.length) break;
      const { data: done } = await db.from('whatnot_orders').select('order_id').in('order_id', orders.map((o) => o.id));
      const known = new Set((done ?? []).map((d) => d.order_id));
      for (const o of orders) {
        if (Date.parse(o.created_at) < since) break outer;
        if (known.has(o.id) || SKIP_STATUS.has(o.status) || o.transaction_type === 'giveaway') continue;
        if (Date.now() - started > BUDGET_MS) {
          seenAll = false; // a busy stream: pick the rest up next tick
          break outer;
        }
        if (await takeOrder(o)) matched++;
        looked++;
      }
      cursor = r?.next_cursor ?? null;
    } while (cursor);
  } catch (err) {
    const msg = (err as Error).message;
    console.error('whatnot tick', msg);
    const firstFail = !state?.last_error;
    await db.from('whatnot_sync').update({ last_run_at: startedIso, last_error: msg.slice(0, 500) }).eq('id', 1);
    // Tell the partners once when the token stops working (expired or revoked).
    if (firstFail && err instanceof WhatnotError && (err.status === 401 || err.status === 403)) {
      await notifyLedger('orders', {
        title: 'Whatnot sync stopped',
        body: 'The Whatnot API token was refused, so Whatnot sales are not coming off the site and eBay. Make a new token and update the WHATNOT_TOKEN secret.',
        tag: 'whatnot-token',
      });
    }
    return { ok: false, error: msg, looked, matched };
  }
  await db.from('whatnot_sync').update({
    last_run_at: startedIso,
    last_error: null,
    ...(seenAll ? { orders_checked_at: startedIso } : {}),
  }).eq('id', 1);
  let toShip: Record<string, unknown> = {};
  try {
    toShip = { refreshed: await refreshOpen(started) };
  } catch (err) {
    console.error('whatnot to ship', (err as Error).message);
    toShip = { to_ship_error: (err as Error).message.slice(0, 300) };
  }
  let returns: Record<string, unknown> = {};
  try {
    returns = { returns: await checkRefunds(started) };
  } catch (err) {
    console.error('whatnot refunds', (err as Error).message);
    returns = { returns_error: (err as Error).message.slice(0, 300) };
  }
  let stock: Record<string, unknown> = {};
  try {
    const linked = await link(started);
    stock = { linked, ...(await pushDirty(started)) };
  } catch (err) {
    console.error('whatnot stock', (err as Error).message);
    stock = { stock_error: (err as Error).message.slice(0, 300) };
  }
  return { ok: true, looked, matched, caught_up: seenAll, ...toShip, ...returns, ...stock };
}

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
  const hub = req.headers.get('x-hub-token');
  if (!hub) {
    // The ledger: partners only (row level security on partners decides), label requests only.
    const asUser = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
      global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } },
    });
    const { data: partners } = await asUser.from('partners').select('id').limit(1);
    const reply = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { ...cors, 'content-type': 'application/json' } });
    if (!partners?.length) return reply({ error: 'Not a partner' }, 403);
    const b = await req.json().catch(() => ({}));
    if (!TOKEN) return reply({ ok: false, error: 'WHATNOT_TOKEN not set' }, 503);
    if (b.action !== 'label' || typeof b.order_id !== 'string') return reply({ error: 'Unknown action' }, 400);
    // Partners with David's Rollo off (partners.uses_rollo) get the PDF without it printing.
    const { data: rollo } = await asUser.rpc('can_print_rollo');
    try {
      return reply(await label(b.order_id, rollo !== false));
    } catch (err) {
      return reply({ ok: false, error: (err as Error).message.slice(0, 300) }, 502);
    }
  }
  const { data: ok } = await db.rpc('shop_sync_token_ok', { p_token: hub });
  if (ok !== true) return json({ error: 'Forbidden' }, 403);
  const b = await req.json().catch(() => ({}));
  if (!TOKEN) return json({ skipped: 'WHATNOT_TOKEN not set' });
  if (b.action === 'tick') return json(await tick());
  if (b.action === 'push' && typeof b.id === 'string') return json(await push(b.id));
  if (b.action === 'status') {
    const { data } = await db.from('whatnot_sync').select('*').eq('id', 1).single();
    return json(data);
  }
  return json({ error: 'Unknown action' }, 400);
});
