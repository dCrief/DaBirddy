import { degrees, PDFDocument } from 'npm:pdf-lib@1.17.1';
import { db } from './cards.ts';
import { packingSlip, type SlipOrder } from './slip.ts';

/**
 * Every package's label PDF has its packing slip in it: page 1 is the 4x6 label, then the slip.
 * Used for website orders (shop_orders), labels made from Log a deal (shipping_labels, eBay sales
 * included) and Whatnot orders sold outside a show (whatnot_orders, label made by Whatnot).
 * The label printer prints this one file, and the ledger's PDF links open it.
 */

export type LabelKind = 'order' | 'deal' | 'whatnot';

/** The label's pages (landscape ones turned 4x6 portrait), then the packing slip's pages. */
export async function labelWithSlip(label: Uint8Array | null, slip: SlipOrder | null): Promise<Uint8Array> {
  const out = await PDFDocument.create();
  if (label) {
    const src = await PDFDocument.load(label, { ignoreEncryption: true });
    for (const [i, p] of src.getPages().entries()) {
      const { width, height } = p.getSize();
      let turned = false;
      if (width > height) {
        try {
          const embedded = await out.embedPage(p);
          out.addPage([height, width]).drawPage(embedded, { x: height, y: 0, rotate: degrees(90) });
          turned = true;
        } catch (err) {
          console.error('turn label page', err); // print it as it is
        }
      }
      if (!turned) {
        const [copy] = await out.copyPages(src, [i]);
        out.addPage(copy);
      }
    }
  }
  if (slip) {
    const s = await PDFDocument.load(await packingSlip(slip));
    for (const copy of await out.copyPages(s, s.getPageIndices())) out.addPage(copy);
  }
  out.setTitle(slip ? `Label and packing slip ${slip.order_number}` : 'Label');
  return await out.save();
}

const cents = (v: unknown) => Math.round(Number((v as { value?: string; amount?: string } | null)?.value ?? (v as { amount?: string } | null)?.amount ?? 0) * 100);

export type DealLabel = {
  id: string; ref: string; print_requested_at: string | null; printed_at: string | null; label_path: string | null; label_url: string | null;
  entry_id: string | null; description: string | null; value_cents: number | null; ship_to: { name?: string | null } | null; created_at: string;
};
export const DEAL_COLS = 'id, ref, print_requested_at, printed_at, label_path, label_url, entry_id, description, value_cents, ship_to, created_at';

/**
 * Labels made from Log a deal get a packing slip too. When the sale is an eBay order, the slip
 * shows the eBay order's items and totals (the SKU is our stock number); otherwise it lists the
 * label's description with no prices.
 */
export async function dealSlips<T extends DealLabel>(labels: T[]) {
  const entryIds = labels.map((l) => l.entry_id).filter(Boolean) as string[];
  const ebay = new Map<string, Record<string, unknown>>();
  if (entryIds.length) {
    const { data, error } = await db.from('ebay_orders')
      .select('order_id, ordered_at, buyer, total_cents, items_cents, shipping_cents, items, ship_to, ledger_entry_id')
      .in('ledger_entry_id', entryIds);
    if (error) console.error('ebay orders for slips', error.message);
    for (const o of data ?? []) ebay.set(o.ledger_entry_id, o);
  }
  return labels.map((l) => {
    const e = l.entry_id ? ebay.get(l.entry_id) : undefined;
    let slip: SlipOrder;
    if (e) {
      const items = ((e.items as Record<string, unknown>[]) ?? []).map((it) => {
        const qty = Number(it.quantity ?? 1) || 1;
        return {
          title: String(it.title ?? 'Item').replace(/\s+Pokemon Card$/i, ''),
          set: null, number: null,
          price_cents: Math.round(cents(it.lineItemCost) / qty),
          qty,
          inventory_no: typeof it.sku === 'string' && it.sku ? it.sku : null,
        };
      });
      slip = {
        order_number: String(e.order_id), source: 'eBay order', created_at: String(e.ordered_at ?? l.created_at), items,
        subtotal_cents: Number(e.items_cents ?? 0), shipping_cents: Number(e.shipping_cents ?? 0),
        total_cents: Number(e.items_cents ?? 0) + Number(e.shipping_cents ?? 0), coupon_code: null,
        buyer_name: (e.buyer as string) ?? null, ship_to: (e.ship_to as { name?: string }) ?? l.ship_to,
      };
    } else {
      slip = {
        order_number: l.ref, created_at: l.created_at, hide_prices: true,
        items: [{ title: l.description || 'Your order', set: null, number: null, price_cents: 0, qty: 1 }],
        subtotal_cents: 0, shipping_cents: 0, total_cents: null, coupon_code: null, buyer_name: null, ship_to: l.ship_to,
      };
    }
    return { ...l, name: l.ref, slip: slip as SlipOrder | null };
  });
}

export type WhatnotRow = {
  order_id: string; ordered_at: string | null; buyer: string | null; buyer_name: string | null; total_cents: number | null;
  subtotal_cents: number | null; shipping_cents: number | null; items: Record<string, any>[] | null;
  label_path: string | null; label_url: string | null; print_requested_at: string | null; printed_at: string | null;
};
export const WHATNOT_COLS = 'order_id, ordered_at, buyer, buyer_name, total_cents, subtotal_cents, shipping_cents, items, label_path, label_url, print_requested_at, printed_at';

/** A Whatnot order's slip: its items (SKU / external id = stock #), what the buyer paid, and their @. */
export function whatnotSlip(o: WhatnotRow): SlipOrder {
  const items = (o.items ?? []).map((it) => ({
    title: String(it.purchased_item?.title ?? 'Item').replace(/\s+Pokemon Card$/i, ''),
    set: null, number: null,
    price_cents: cents(it.unit_price),
    qty: Number(it.quantity ?? 1) || 1,
    inventory_no: (it.purchased_item?.sku || it.product_external_id || null) as string | null,
  }));
  const subtotal = o.subtotal_cents ?? items.reduce((n, it) => n + it.price_cents * it.qty, 0);
  return {
    order_number: o.order_id, source: 'Whatnot order', created_at: o.ordered_at ?? new Date().toISOString(), items,
    subtotal_cents: subtotal, shipping_cents: o.shipping_cents ?? Math.max(0, (o.total_cents ?? subtotal) - subtotal),
    total_cents: o.total_cents, coupon_code: null,
    buyer_name: o.buyer_name ?? (o.buyer ? `@${o.buyer}` : null), ship_to: null,
    whatnot_username: o.buyer,
  };
}

/** Fill in stock numbers for slip items that only know their listing id. */
export async function fillStock<T extends { slip: SlipOrder | null }>(rows: T[]): Promise<T[]> {
  const ids = rows.flatMap((r) => (r.slip?.items ?? []).map((it) => it.listing_id)).filter(Boolean) as string[];
  if (!ids.length) return rows;
  const stock = new Map<string, string>();
  const { data } = await db.from('shop_listings').select('id, inventory_no').in('id', ids);
  for (const l of data ?? []) if (l.inventory_no) stock.set(l.id, l.inventory_no);
  return rows.map((r) => r.slip
    ? { ...r, slip: { ...r.slip, items: r.slip.items.map((it) => ({ ...it, inventory_no: it.inventory_no ?? (it.listing_id ? stock.get(it.listing_id) ?? null : null) })) } }
    : r);
}

/** The label file itself: saved in shop-labels, else downloaded from the carrier's link. */
export async function labelBytes(path: string | null, url: string | null): Promise<Uint8Array | null> {
  if (path) {
    const { data } = await db.storage.from('shop-labels').download(path);
    if (data) return new Uint8Array(await data.arrayBuffer());
  }
  if (url) {
    const r = await fetch(url);
    if (r.ok) return new Uint8Array(await r.arrayBuffer());
    console.error('label download', r.status, url.slice(0, 80));
  }
  return null;
}

const ORDER_COLS = 'id, order_number, label_path, label_url, created_at, items, subtotal_cents, shipping_cents, total_cents, coupon_code, buyer_name, ship_to, combine_shipping, combine_with, whatnot_username';

/** One package's label + packing slip as PDF bytes, and the name it's saved under. */
export async function packagePdf(kind: LabelKind, id: string): Promise<{ ok: true; name: string; bytes: Uint8Array } | { ok: false; error: string }> {
  let name: string, label: Uint8Array | null, slip: SlipOrder | null;
  if (kind === 'order') {
    const { data: o } = await db.from('shop_orders').select(ORDER_COLS).eq('id', id).maybeSingle();
    if (!o) return { ok: false, error: 'Order not found' };
    const [r] = await fillStock([{ slip: o as unknown as SlipOrder }]);
    name = o.order_number;
    slip = r.slip;
    label = await labelBytes(o.label_path, o.label_url);
    if (!label && !o.combine_shipping) return { ok: false, error: 'No label yet' };
  } else if (kind === 'deal') {
    const { data: l } = await db.from('shipping_labels').select(DEAL_COLS).eq('id', id).maybeSingle();
    if (!l) return { ok: false, error: 'Label not found' };
    const [r] = await fillStock(await dealSlips([l as DealLabel]));
    name = l.ref;
    slip = r.slip;
    label = await labelBytes(l.label_path, l.label_url);
    if (!label) return { ok: false, error: 'Label file not found' };
  } else {
    const { data: w } = await db.from('whatnot_orders').select(WHATNOT_COLS).eq('order_id', id).maybeSingle();
    if (!w) return { ok: false, error: 'Order not found' };
    name = `WN${w.order_id}`;
    slip = whatnotSlip(w as WhatnotRow);
    label = await labelBytes(w.label_path, w.label_url);
    if (!label) return { ok: false, error: 'No Whatnot label yet' };
  }
  return { ok: true, name, bytes: await labelWithSlip(label, slip) };
}

/**
 * Build label + packing slip as one PDF, save it at combined/<name>.pdf in shop-labels and return
 * a signed link (10 minutes). A combined-shipping website order has no label: just its slip.
 */
export async function combinedPdf(kind: LabelKind, id: string): Promise<{ ok: true; path: string; url: string } | { ok: false; error: string }> {
  const r = await packagePdf(kind, id);
  if (!r.ok) return r;
  const path = `combined/${r.name}.pdf`;
  const { error } = await db.storage.from('shop-labels').upload(path, r.bytes, { contentType: 'application/pdf', upsert: true });
  if (error) return { ok: false, error: `save PDF: ${error.message}` };
  const { data: s } = await db.storage.from('shop-labels').createSignedUrl(path, 600);
  if (!s?.signedUrl) return { ok: false, error: 'Could not sign the PDF link' };
  return { ok: true, path, url: s.signedUrl };
}

/**
 * Every package with a label made that isn't marked shipped in the ledger yet, oldest first:
 * website orders (paid, label bought), Whatnot orders sold outside a show (label made by
 * Whatnot) and eBay sales (newest label made for the sale). Log-a-deal labels with no eBay
 * order have no Shipped button, so they aren't included. Nor are packages taken off To ship with
 * Remove (removed_at, ledger migration 20261221220000).
 */
export async function currentPackages(): Promise<{ kind: LabelKind; id: string; at: string }[]> {
  const since = new Date(Date.now() - 90 * 86400e3).toISOString();
  const [shop, wn, ebay] = await Promise.all([
    db.from('shop_orders').select('id, paid_at, created_at').eq('status', 'paid').is('removed_at', null).not('tracking_number', 'is', null),
    db.from('whatnot_orders').select('order_id, ordered_at, label_path, label_url').eq('in_show', false).is('shipped_at', null).is('removed_at', null)
      .not('status', 'in', '(failed,cancelled,canceled,refunded)'),
    db.from('ebay_orders').select('order_id, ordered_at, ledger_entry_id, ebay_status').is('shipped_at', null).is('removed_at', null)
      .gt('ordered_at', since).not('ledger_entry_id', 'is', null),
  ]);
  for (const r of [shop, wn, ebay]) if (r.error) throw new Error(r.error.message);
  const out: { kind: LabelKind; id: string; at: string }[] = [];
  for (const o of shop.data ?? []) out.push({ kind: 'order', id: o.id, at: o.paid_at ?? o.created_at });
  for (const o of wn.data ?? []) if (o.label_path || o.label_url) out.push({ kind: 'whatnot', id: o.order_id, at: o.ordered_at ?? '' });
  const sales = (ebay.data ?? []).filter((s) => s.ebay_status !== 'CANCELED');
  if (sales.length) {
    const { data: ls, error } = await db.from('shipping_labels').select('id, entry_id, created_at')
      .in('entry_id', sales.map((s) => s.ledger_entry_id)).not('tracking_number', 'is', null).order('created_at');
    if (error) throw new Error(error.message);
    const newest = new Map<string, string>();
    for (const l of ls ?? []) newest.set(l.entry_id, l.id); // the newest label for a sale wins
    for (const s of sales) {
      const id = newest.get(s.ledger_entry_id);
      if (id) out.push({ kind: 'deal', id, at: s.ordered_at });
    }
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

/**
 * All current labels (see currentPackages) in one PDF, each label followed by its packing slip.
 * Saved at combined/all-<time>.pdf; returns a signed link (10 minutes) and what was left out.
 */
export async function allCurrentPdf(): Promise<{ ok: true; url: string; count: number; skipped: string[] } | { ok: false; error: string }> {
  const list = await currentPackages();
  if (!list.length) return { ok: false, error: 'No labels waiting to ship right now.' };
  const out = await PDFDocument.create();
  const skipped: string[] = [];
  let count = 0;
  for (const p of list) {
    try {
      const r = await packagePdf(p.kind, p.id);
      if (!r.ok) {
        skipped.push(r.error);
        continue;
      }
      const src = await PDFDocument.load(r.bytes);
      for (const page of await out.copyPages(src, src.getPageIndices())) out.addPage(page);
      count++;
    } catch (err) {
      console.error('all labels', p.kind, p.id, err);
      skipped.push((err as Error).message.slice(0, 120));
    }
  }
  if (!count) return { ok: false, error: `Couldn't load any of the labels (${skipped[0] ?? 'unknown error'}).` };
  out.setTitle(`${count} shipping label${count === 1 ? '' : 's'}`);
  const path = `combined/all-${new Date().toISOString().replace(/[:.]/g, '-')}.pdf`;
  const { error } = await db.storage.from('shop-labels').upload(path, await out.save(), { contentType: 'application/pdf', upsert: true });
  if (error) return { ok: false, error: `save PDF: ${error.message}` };
  const { data: s } = await db.storage.from('shop-labels').createSignedUrl(path, 600);
  if (!s?.signedUrl) return { ok: false, error: 'Could not sign the PDF link' };
  return { ok: true, url: s.signedUrl, count, skipped };
}
