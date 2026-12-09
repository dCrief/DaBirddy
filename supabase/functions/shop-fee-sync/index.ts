/**
 * POST /shop-fee-sync — run every 10 minutes by pg_cron (job shop-fee-sync).
 * Fills in the Stripe fee on recent paid website orders that don't have one yet (Stripe often
 * settles it after the payment webhook ran), then takes the fee off the sale's ledger lines.
 * Also brings back the cards of website orders refunded in full in Stripe (see refunds below).
 * Needs header x-hub-token matching vault secret shop_sync_token (checked by shop_sync_token_ok; the cron job sends it).
 * Deploy with --no-verify-jwt.
 */

import Stripe from 'npm:stripe@17';
import { db, syncSaleFee } from '../_shared/cards.ts';
import { logRefund, recordReturns } from '../_shared/returns.ts';

const stripe = new Stripe(Deno.env.get('STRIPE_SECRET_KEY') ?? '', { httpClient: Stripe.createFetchHttpClient() });

Deno.serve(async (req) => {
  const { data: ok } = await db.rpc('shop_sync_token_ok', { p_token: req.headers.get('x-hub-token') ?? '' });
  if (ok !== true) return new Response('Forbidden', { status: 403 });

  const since = new Date(Date.now() - 30 * 86400_000).toISOString();
  const { data: orders, error } = await db.from('shop_orders')
    .select('id, order_number, stripe_payment_intent, stripe_fee_cents')
    .in('status', ['paid', 'shipped']).gte('paid_at', since).order('paid_at', { ascending: false }).limit(50);
  if (error) return new Response(error.message, { status: 500 });

  let filled = 0, synced = 0;
  for (const o of orders ?? []) {
    if (o.stripe_fee_cents == null && o.stripe_payment_intent) {
      const pi = await stripe.paymentIntents.retrieve(o.stripe_payment_intent, { expand: ['latest_charge.balance_transaction'] }).catch(() => null);
      const bt = (pi?.latest_charge as any)?.balance_transaction;
      if (bt && typeof bt === 'object') {
        await db.from('shop_orders').update({ stripe_fee_cents: bt.fee }).eq('id', o.id);
        filled++;
      }
    }
    if (await syncSaleFee(o.id)) synced++;
  }
  if (filled || synced) console.log(`fee sync: ${filled} fees filled, ${synced} sales corrected`);
  let returns: number | string = 0;
  try {
    returns = await refunds();
  } catch (err) {
    console.error('refunds', err);
    returns = String(err);
  }
  return new Response(JSON.stringify({ checked: orders?.length ?? 0, filled, synced, returns }), { headers: { 'Content-Type': 'application/json' } });
});

/**
 * Website orders refunded in Stripe in the last 3 days. Any refund, partial too, goes in the ledger
 * as a negative sale line (Stripe keeps its fee). A full refund also stamps refunded_at (an
 * unshipped order is cancelled, so it leaves To ship) and brings the cards back: not shipped yet,
 * straight back on the site (and eBay/Whatnot); shipped, or the order had a card that had already
 * sold elsewhere, they wait in the ledger's "Coming back" list.
 */
async function refunds(): Promise<number> {
  const gte = Math.floor(Date.now() / 1000) - 3 * 86400;
  const done = new Set<string>();
  let found = 0;
  for await (const r of stripe.refunds.list({ created: { gte }, limit: 100, expand: ['data.charge'] })) {
    const pi = typeof r.payment_intent === 'string' ? r.payment_intent : r.payment_intent?.id;
    const charge = typeof r.charge === 'object' ? r.charge : null;
    if (!pi || done.has(pi) || !charge) continue;
    done.add(pi);
    const { data: o } = await db.from('shop_orders')
      .select('id, order_number, status, items, stock_problem, refunded_at, paid_at')
      .eq('stripe_payment_intent', pi).not('paid_at', 'is', null).maybeSingle();
    if (!o) continue;
    if (charge.amount_refunded > 0) {
      await logRefund({ table: 'shop_orders', keyCol: 'id', key: o.id, label: `Website order ${o.order_number}`, notePrefix: `Order ${o.order_number} ·`, refundedCents: charge.amount_refunded, feeKept: true })
        .catch((err) => console.error('site refund ledger', o.order_number, err));
    }
    if (!charge.refunded || o.refunded_at) continue;
    const shipped = o.status === 'shipped' || !!o.stock_problem;
    const lines = ((o.items ?? []) as { listing_id?: string; qty?: number }[])
      .filter((it) => it.listing_id)
      .map((it) => ({ listingId: it.listing_id!, qty: it.qty ?? 1, reason: 'Refunded', shipped }));
    if (lines.length) found += await recordReturns('site', o.order_number, lines);
    await db.from('shop_orders').update({
      refunded_at: new Date().toISOString(),
      ...(o.status === 'paid' ? { status: 'cancelled' } : {}),
    }).eq('id', o.id);
  }
  return found;
}
