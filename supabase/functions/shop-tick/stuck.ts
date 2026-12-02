/**
 * "Never dropped off" reminder for David and Arjun (not customers).
 *
 * Three days after a shipping label is made (Shipping labels / Envelope labels), or a website
 * order is marked shipped, its tracking is checked once. If the carrier still shows nothing
 * since the label was created (pre-transit / no scans), both partners get one email listing
 * it, in case the label was made and the package never went out.
 *
 * Each shipment is tracked in public.tracking_watch: once it's moving it's never checked
 * again, a failed lookup is retried after 6 hours, and each shipment is reminded once.
 * Shipments older than 10 days are ignored.
 */

import { db } from '../_shared/cards.ts';
import * as mail from '../_shared/mail.ts';

const HOUR = 3600e3;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const LEDGER_APP = 'https://partner-ledger-rosy.vercel.app';
const MAX_CHECKS = 25;

type Item = {
  key: string;
  tracking: string;
  carrier: 'usps' | 'tcg';
  tcgOrder?: string;
  what: string;
  to: string | null;
  made: string;
  by: string | null;
  kind: 'label' | 'order';
};
type Check = { moving: boolean; detail: string | null };

async function shippoTrack(tn: string): Promise<Check> {
  const key = Deno.env.get('SHIPPO_API_KEY');
  if (!key) throw new Error('Shippo isn’t connected');
  const r = await fetch(`https://api.goshippo.com/tracks/usps/${encodeURIComponent(tn)}`, { headers: { Authorization: `ShippoToken ${key}` } });
  const b = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Shippo tracking ${r.status}`);
  const t = b.tracking_status ?? {};
  const history = (b.tracking_history ?? []) as { status?: string }[];
  const status = String(t.status ?? 'UNKNOWN');
  const moving = ['TRANSIT', 'DELIVERED', 'RETURNED', 'FAILURE'].includes(status) ||
    history.some((h) => h.status && h.status !== 'PRE_TRANSIT' && h.status !== 'UNKNOWN');
  return { moving, detail: t.status_details || null };
}

async function tcgTrack(order: string): Promise<Check> {
  const key = Deno.env.get('TCGTRACKING_API_KEY'), shipper = Deno.env.get('TCGTRACKING_SHIPPER_NUMBER');
  if (!key || !shipper) throw new Error('TCG Tracking isn’t connected');
  const r = await fetch(`https://tcgtracking.com/api/v1/orders/track?order_number=${encodeURIComponent(order)}`, { headers: { 'X-Shipper-Number': shipper, 'X-API-Key': key } });
  const b = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`TCG Tracking ${r.status}`);
  const events = (b.events ?? b.tracking?.events ?? []) as { description?: string }[];
  const raw = String(b.status ?? b.tracking?.status ?? '');
  const moving = events.length > 0 || /transit|deliver|return|exception/i.test(raw);
  return { moving, detail: events[0]?.description || raw || null };
}

async function candidates(): Promise<Item[]> {
  const from = ago(10 * 24 * HOUR), to = ago(72 * HOUR);
  const [labels, orders, helpers] = await Promise.all([
    db.from('shipping_labels').select('id, ref, method, tracking_number, ship_to, description, created_at, label_helper_id')
      .not('tracking_number', 'is', null).gte('created_at', from).lte('created_at', to).limit(200),
    db.from('shop_orders').select('id, order_number, method, tracking_number, buyer_name, items, ship_to, shipped_at')
      .eq('status', 'shipped').not('tracking_number', 'is', null).gte('shipped_at', from).lte('shipped_at', to).limit(200),
    db.from('label_helpers').select('id, name'),
  ]);
  const helperName = new Map((helpers.data ?? []).map((h) => [h.id, h.name as string]));
  const out: Item[] = [];
  const seen = new Set<string>();
  for (const l of labels.data ?? []) {
    const tn = String(l.tracking_number).trim();
    if (!tn || seen.has(tn)) continue;
    seen.add(tn);
    const env = l.method === 'envelope';
    out.push({
      key: `label:${l.id}`, tracking: tn, carrier: env ? 'tcg' : 'usps', tcgOrder: env ? l.ref : undefined,
      what: l.description || `Label ${l.ref}`, to: (l.ship_to as { name?: string } | null)?.name ?? null,
      made: l.created_at, by: l.label_helper_id ? helperName.get(l.label_helper_id) ?? 'a helper' : null, kind: 'label',
    });
  }
  for (const o of orders.data ?? []) {
    const tn = String(o.tracking_number).trim();
    if (!tn || seen.has(tn)) continue;
    seen.add(tn);
    const env = o.method === 'envelope';
    const items = (o.items ?? []) as { title: string; qty: number }[];
    out.push({
      key: `order:${o.id}`, tracking: tn, carrier: env ? 'tcg' : 'usps', tcgOrder: env ? o.order_number : undefined,
      what: `Website order ${o.order_number}: ${items.map((it) => (it.qty > 1 ? `${it.qty} × ${it.title}` : it.title)).join(', ')}`,
      to: o.buyer_name ?? (o.ship_to as { name?: string } | null)?.name ?? null, made: o.shipped_at, by: null, kind: 'order',
    });
  }
  return out;
}

const when = (iso: string) =>
  new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric' }).format(new Date(iso));

function stuckMail(p: { name: string; email: string }, items: Item[]) {
  const n = items.length;
  const line = (i: Item) => `${i.kind === 'order' ? 'Marked shipped' : 'Label made'} ${when(i.made)}${i.by ? ` by ${i.by}` : ''}`;
  const rows = items.map((i) =>
    `<tr><td style="padding:8px 10px 8px 0;border-bottom:1px solid #eee;vertical-align:top"><b>${mail.esc(i.to ?? 'No name')}</b><br><span style="color:#666;font-size:13px">${mail.esc(i.what)}</span><br><span style="color:#666;font-size:13px">${mail.esc(line(i))} · ${i.carrier === 'tcg' ? 'Envelope' : 'Package'}</span></td>` +
    `<td style="padding:8px 0;border-bottom:1px solid #eee;vertical-align:top;text-align:right;white-space:nowrap;font-size:13px">${i.carrier === 'usps'
      ? `<a href="https://tools.usps.com/go/TrackConfirmAction?tLabels=${encodeURIComponent(i.tracking)}" style="color:#e11d48">${mail.esc(i.tracking)}</a>`
      : mail.esc(i.tracking)}</td></tr>`).join('');
  const html = `<!doctype html><html><body style="margin:0;background:#f4f4f5;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#111">
<div style="max-width:560px;margin:0 auto;padding:24px 16px"><div style="background:#fff;border-radius:14px;padding:28px 24px">
<div style="font-size:24px;font-weight:800">DaBirddy</div>
<h1 style="font-size:20px;margin:18px 0 8px">${n === 1 ? 'A shipment hasn’t been scanned yet' : `${n} shipments haven’t been scanned yet`}</h1>
<p style="margin:0 0 10px;color:#333;line-height:1.5">Hi ${mail.esc(p.name)}, it’s been 3 days and tracking still shows no movement for ${n === 1 ? 'this label' : 'these labels'}. ${n === 1 ? 'It' : 'They'} may never have been dropped off.</p>
<table style="width:100%;border-collapse:collapse;margin-top:12px">${rows}</table>
<p style="margin:22px 0 0"><a href="${LEDGER_APP}" style="display:inline-block;background:#e11d48;color:#fff;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:10px">Open the ledger</a></p>
<p style="margin:18px 0 0;color:#666;font-size:13px;line-height:1.5">Already mailed it? Envelopes and packages sometimes go unscanned for a few days, so this may clear on its own. You’ll only get this once per shipment. This reminder goes to David and Arjun only.</p>
</div></div></body></html>`;
  const text = `Hi ${p.name}, tracking still shows no movement 3 days later for:\n` +
    items.map((i) => `- ${i.to ?? 'No name'} · ${i.what} · ${line(i)} · tracking ${i.tracking}`).join('\n') +
    `\n\nThey may never have been dropped off. Open the ledger: ${LEDGER_APP}\nAlready mailed it? Sometimes the first scan takes a few days. You'll only get this once per shipment.`;
  return mail.send(p.email, n === 1 ? `Not scanned yet: ${items[0].to ?? items[0].what}` : `${n} shipments not scanned yet`, html, text);
}

/** Runs from shop-tick. `send` wraps mail sends with shop-tick's per-run cap and pacing. */
export async function stuckShipments(
  send: (fn: () => Promise<boolean>) => Promise<boolean>,
  claim: (kind: string, key: string, email: string) => Promise<boolean>,
  unclaim: (kind: string, key: string, email: string) => unknown,
) {
  const all = await candidates();
  if (!all.length) return;
  const { data: watched } = await db.from('tracking_watch').select('key, checked_at, moving_at, reminded_at').in('key', all.map((i) => i.key));
  const w = new Map((watched ?? []).map((r) => [r.key, r]));
  const due = all.filter((i) => {
    const r = w.get(i.key);
    if (!r) return true;
    if (r.moving_at || r.reminded_at) return false;
    return !r.checked_at || new Date(r.checked_at).getTime() < Date.now() - 6 * HOUR;
  }).slice(0, MAX_CHECKS);

  const stuck: Item[] = [];
  for (const i of due) {
    const now = new Date().toISOString();
    try {
      const c = i.carrier === 'tcg' ? await tcgTrack(i.tcgOrder!) : await shippoTrack(i.tracking);
      await db.from('tracking_watch').upsert({ key: i.key, tracking: i.tracking, checked_at: now, detail: c.detail?.slice(0, 300) ?? null, error: null, ...(c.moving ? { moving_at: now } : {}) });
      if (!c.moving) stuck.push(i);
    } catch (e) {
      await db.from('tracking_watch').upsert({ key: i.key, tracking: i.tracking, checked_at: now, error: (e as Error).message.slice(0, 300) });
    }
  }
  if (!stuck.length) return;

  const { data: partners } = await db.from('partners').select('name, email').not('email', 'is', null);
  const told = new Set<string>();
  for (const p of partners ?? []) {
    if (!p.email?.includes('@')) continue;
    const mine: Item[] = [];
    for (const i of stuck) if (await claim('trk-stuck', i.key, p.email)) mine.push(i);
    if (!mine.length) continue;
    if (await send(() => stuckMail(p, mine))) mine.forEach((i) => told.add(i.key));
    else for (const i of mine) await unclaim('trk-stuck', i.key, p.email);
  }
  if (told.size) await db.from('tracking_watch').update({ reminded_at: new Date().toISOString() }).in('key', [...told]);
}
