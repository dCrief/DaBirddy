/**
 * The print queue for the label printer listener on David's PC.
 *
 *   GET  /label-printer          -> { jobs: [{ id, order, requested_at, url }] }
 *     Each job is one PDF: the label, then the packing slip (website orders, Log a deal labels and
 *     Whatnot orders sold outside a show, whose label Whatnot makes).
 *     Price labels (price_labels, 38 x 13 mm top-loader stickers) come as jobs with id
 *     "price:<uuid>" and printer "price": the listener prints them on its price-label printer.
 *   POST /label-printer { id, requested_at, error? }  -> marks the job printed (or failed)
 *   PUT  /label-printer?font=<file>.ttf (body: the font)  -> stores a licensed price-label font
 *        privately in shop-labels/fonts/ (fonts we may not put on the public site)
 *   GET  /label-printer?sample=<font key>  -> a 3-label test PDF in that price font
 *
 * Auth: the SHA-256 of X-Printer-Token must be in private.printer_tokens. Deploy with
 * --no-verify-jwt (the listener has no Supabase login).
 */

import { db } from '../_shared/cards.ts';
import { DEAL_COLS, dealSlips, fillStock, labelBytes, labelWithSlip, WHATNOT_COLS, whatnotSlip, type DealLabel, type WhatnotRow } from '../_shared/labelpdf.ts';
import type { SlipOrder } from '../_shared/slip.ts';
import { PRICE_FONTS, priceLabelPdf, type PriceFont } from '../_shared/pricelabel.ts';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

async function authorized(req: Request) {
  const token = req.headers.get('X-Printer-Token') ?? '';
  if (token.length < 32) return false;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const { data } = await db.rpc('printer_token_ok', { p_hash: hash });
  return data === true;
}

/** Label + packing slip as one PDF (combined/<name>.pdf); a signed link for the listener. */
async function jobFile(name: string, path: string | null, url: string | null, slip: SlipOrder | null, slipOnly: boolean): Promise<string | null> {
  try {
    const label = slipOnly ? null : await labelBytes(path, url);
    if (!label && !slipOnly) return null;
    const file = `combined/${name}.pdf`;
    const { error } = await db.storage.from('shop-labels').upload(file, await labelWithSlip(label, slip), { contentType: 'application/pdf', upsert: true });
    if (error) throw error;
    const { data } = await db.storage.from('shop-labels').createSignedUrl(file, 600);
    return data?.signedUrl ?? null;
  } catch (err) {
    console.error('label + slip', name, err);
    // Still print the bare label rather than nothing.
    if (path) return (await db.storage.from('shop-labels').createSignedUrl(path, 600)).data?.signedUrl ?? url;
    return url;
  }
}

Deno.serve(async (req) => {
  if (!(await authorized(req))) return json({ error: 'Unauthorized' }, 401);

  const params = new URL(req.url).searchParams;
  if (req.method === 'PUT') {
    const file = params.get('font') ?? '';
    if (!/^[A-Za-z0-9_-]{1,60}\.(ttf|otf)$/.test(file)) return json({ error: 'font=<name>.ttf or .otf' }, 400);
    const bytes = new Uint8Array(await req.arrayBuffer());
    if (bytes.length < 1000 || bytes.length > 5_000_000) return json({ error: 'not a font file' }, 400);
    const { error } = await db.storage.from('shop-labels').upload(`fonts/${file}`, bytes, { contentType: 'font/' + file.slice(-3), upsert: true });
    if (error) return json({ error: error.message }, 500);
    return json({ ok: true, bytes: bytes.length });
  }
  if (req.method === 'GET' && params.get('sample')) {
    const font = params.get('sample') as PriceFont;
    if (!(font in PRICE_FONTS)) return json({ error: `fonts: ${Object.keys(PRICE_FONTS).join(', ')}` }, 400);
    const pdf = await priceLabelPdf([{ stock: 'S0449', price: 40 }, { stock: 'S0143', price: 47.47 }, { stock: 'S0409', price: 6500 }], font);
    return new Response(pdf as unknown as BodyInit, { headers: { 'Content-Type': 'application/pdf', 'Cache-Control': 'no-store' } });
  }

  if (req.method === 'GET') {
    // Website orders and labels made from Log a deal share one queue.
    const since = new Date(Date.now() - 3 * 86400e3).toISOString();
    const [orders, labels] = await Promise.all([
      db.from('shop_orders')
        .select('id, order_number, print_requested_at, printed_at, label_path, label_url, created_at, items, subtotal_cents, shipping_cents, total_cents, coupon_code, buyer_name, ship_to, combine_shipping, combine_with, whatnot_username')
        // Combined-shipping orders have no label of their own; only their packing slip prints.
        .not('print_requested_at', 'is', null).or('tracking_number.not.is.null,combine_shipping.eq.true')
        .neq('status', 'cancelled').gt('print_requested_at', since).limit(20),
      db.from('shipping_labels')
        .select(DEAL_COLS)
        .not('print_requested_at', 'is', null).not('tracking_number', 'is', null)
        .gt('print_requested_at', since).limit(20),
    ]);
    if (orders.error) return json({ error: orders.error.message }, 500);
    if (labels.error) return json({ error: labels.error.message }, 500);
    const whatnot = await db.from('whatnot_orders').select(WHATNOT_COLS)
      .not('print_requested_at', 'is', null).gt('print_requested_at', since).limit(20);
    if (whatnot.error) return json({ error: whatnot.error.message }, 500);
    type Row = { id: string; name: string; print_requested_at: string; printed_at: string | null; label_path: string | null; label_url: string | null; slip: SlipOrder | null; slipOnly: boolean };
    const rows: Row[] = await fillStock([
      ...(orders.data ?? []).map((o) => ({ ...o, name: o.order_number, slip: o as unknown as SlipOrder | null, slipOnly: !!o.combine_shipping && !o.label_path && !o.label_url })),
      ...(await dealSlips((labels.data ?? []) as DealLabel[])).map((l) => ({ ...l, print_requested_at: l.print_requested_at!, slipOnly: false })),
      ...((whatnot.data ?? []) as WhatnotRow[]).map((w) => ({
        id: w.order_id, name: `WN${w.order_id}`, print_requested_at: w.print_requested_at!, printed_at: w.printed_at,
        label_path: w.label_path, label_url: w.label_url, slip: whatnotSlip(w), slipOnly: false,
      })),
    ]);
    rows.sort((a, b) => a.print_requested_at.localeCompare(b.print_requested_at));
    // One file per package: the label, then its packing slip.
    const jobs = [];
    for (const o of rows) {
      if (o.printed_at && o.printed_at >= o.print_requested_at) continue;
      const url = await jobFile(o.name, o.label_path, o.label_url, o.slip, o.slipOnly);
      if (url) jobs.push({ id: o.id, order: o.name, requested_at: o.print_requested_at, url });
    }
    // Price labels for top loaders, oldest first. Only ones someone sent to the Rollo (print_requested_at
    // is null until then, since the 38 x 13 mm roll has to be loaded); printing clears it again.
    const price = await db.from('price_labels').select('id, inventory_no, price, print_requested_at')
      .gt('print_requested_at', since).order('print_requested_at').limit(40);
    if (price.error) console.error('price labels', price.error.message);
    for (const p of price.data ?? []) {
      try {
        const file = `price/${p.id}.pdf`;
        const { error } = await db.storage.from('shop-labels').upload(file, await priceLabelPdf([{ price: Number(p.price), stock: p.inventory_no }]), { contentType: 'application/pdf', upsert: true });
        if (error) throw error;
        const url = (await db.storage.from('shop-labels').createSignedUrl(file, 600)).data?.signedUrl;
        if (url) jobs.push({ id: `price:${p.id}`, order: `PL-${p.inventory_no ?? p.id.slice(0, 8)}`, requested_at: p.print_requested_at, url, printer: 'price' });
      } catch (err) {
        console.error('price label', p.id, err);
      }
    }
    return json({ jobs });
  }

  if (req.method === 'POST') {
    const { id, requested_at, error } = await req.json().catch(() => ({}));
    if (typeof id !== 'string' || typeof requested_at !== 'string') return json({ error: 'id and requested_at required' }, 400);
    // Mark printed as of the request we printed, so a reprint asked for meanwhile still prints.
    const patch = error ? { print_error: String(error).slice(0, 300) } : { printed_at: requested_at, print_error: null };
    // Whatnot order ids are numbers; website orders and deal labels have uuids; price labels "price:<uuid>".
    const priceId = id.startsWith('price:') ? id.slice(6) : null;
    if (priceId) {
      // printed_at on a price label means "on the card"; the Rollo sets made_at. Either way the
      // request is done (a failed one shows in Labels to make, to retry).
      const done = error ? { print_error: String(error).slice(0, 300), print_requested_at: null } : { made_at: new Date().toISOString(), print_error: null, print_requested_at: null };
      const { error: e } = await db.from('price_labels').update(done).eq('id', priceId);
      if (e) return json({ error: e.message }, 500);
      return json({ ok: true });
    }
    const targets: [string, string][] = /^[0-9]+$/.test(id) ? [['whatnot_orders', 'order_id']] : [['shop_orders', 'id'], ['shipping_labels', 'id']];
    for (const [table, col] of targets) {
      const { error: e } = await db.from(table).update(patch).eq(col, id);
      if (e) return json({ error: e.message }, 500);
    }
    return json({ ok: true });
  }

  return json({ error: 'Method not allowed' }, 405);
});
