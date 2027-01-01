/**
 * /order-cancel — cancel an order from the Partner Ledger (Shop → To ship → Cancel order).
 *
 *   eBay:    Post-Order API seller cancellation (POST /post-order/v2/cancellation). eBay needs a
 *            reason and refunds the buyer itself. "Out of stock" counts as a seller defect.
 *   Whatnot: Seller API POST /orders/{id}/cancel with Whatnot's reason; Whatnot refunds the buyer.
 *   Website: the whole payment is refunded in Stripe, and the buyer gets a short email from
 *            DaBirddy with the note the partner wrote (if any).
 *
 * The cards: restock = true puts them back up for sale (live on the site; eBay/Whatnot relist them
 * through their triggers). restock = false keeps them unlisted (sold, quantity 0): a "dismissed"
 * shop_returns row is written BEFORE the platform is asked, so the eBay/Whatnot ticks, which notice
 * the cancel a few minutes later, don't put the cards back (shop_return_add skips a card that's
 * already recorded). If the platform refuses, those rows are taken out again.
 * The money: the refund line in the ledger comes from the usual refund checks (eBay tick, and here
 * for a website order, which also marks it refunded so shop-fee-sync leaves it alone).
 *
 * Caller: signed-in partner: { kind: 'ebay' | 'whatnot' | 'site', id, reason, note?, restock }
 *   id: ebay_orders.order_id / whatnot_orders.order_id / shop_orders.id
 * Secrets: EBAY_CLIENT_ID, EBAY_CLIENT_SECRET (shared with `ebay`), WHATNOT_TOKEN, STRIPE_SECRET_KEY
 * (needs Refunds: Write if it's a restricted key), RESEND_API_KEY.
 */

import { db } from '../_shared/cards.ts';
import { logRefund, recordReturns } from '../_shared/returns.ts';
import { orderCancelled } from '../_shared/mail.ts';
import { createClient } from 'npm:@supabase/supabase-js@2';

const URL_BASE = Deno.env.get('SUPABASE_URL')!;
const EBAY = 'https://api.ebay.com';
const WHATNOT = 'https://api.whatnot.com/seller-api/rest/v2';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

/** What each platform accepts. Keep in step with the ledger's src/lib/cancelOrder.ts. */
export const EBAY_REASONS = ['BUYER_ASKED_CANCEL', 'ADDRESS_ISSUES', 'OUT_OF_STOCK_OR_CANNOT_FULFILL', 'ORDER_UNPAID'];
export const WHATNOT_REASONS = ['item_sold', 'item_damaged', 'item_missing', 'other'];

/** The platform said no: nothing was cancelled. */
class Refused extends Error {}

// ---- which cards, and keeping them off sale ----

async function listingIds(kind: string, row: Record<string, any>): Promise<string[]> {
  if (kind === 'whatnot') {
    const short = new Set((row.short_listing_ids ?? []) as string[]);
    return ((row.listing_ids ?? []) as string[]).filter((id) => !short.has(id));
  }
  if (kind === 'site') return ((row.items ?? []) as { listing_id?: string }[]).map((it) => it.listing_id).filter((x): x is string => !!x);
  const skus = ((row.items ?? []) as { sku?: string }[]).map((li) => li.sku).filter((x): x is string => !!x);
  if (!skus.length) return [];
  const { data } = await db.from('shop_listings').select('id').in('ebay_sku', skus);
  return (data ?? []).map((l) => l.id);
}

/** Record the cards as not coming back to the shop, before the cancel. Returns the new rows' ids. */
async function keepOff(source: 'ebay' | 'whatnot' | 'site', orderRef: string, ids: string[], me: string): Promise<string[]> {
  if (!ids.length) return [];
  const { data, error } = await db.from('shop_returns')
    .upsert(ids.map((listing_id) => ({ source, order_ref: orderRef, listing_id, qty: 1, reason: 'Cancelled (kept off sale)', shipped: false, state: 'dismissed', done_at: new Date().toISOString(), done_by: me })),
      { onConflict: 'source,order_ref,listing_id', ignoreDuplicates: true })
    .select('id');
  if (error) throw new Error(`Couldn’t keep the cards off sale: ${error.message}`);
  return (data ?? []).map((r) => r.id);
}

// ---- eBay ----

async function ebayToken(): Promise<string> {
  const { data: a, error } = await db.from('ebay_account').select('refresh_token, access_token, access_expires_at').eq('id', 1).single();
  if (error) throw error;
  if (!a.refresh_token) throw new Refused('eBay isn’t connected');
  if (a.access_token && a.access_expires_at && Date.parse(a.access_expires_at) > Date.now() + 120_000) return a.access_token;
  const r = await fetch(`${EBAY}/identity/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: 'Basic ' + btoa(`${Deno.env.get('EBAY_CLIENT_ID')}:${Deno.env.get('EBAY_CLIENT_SECRET')}`),
    },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: a.refresh_token }),
  });
  const t = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`eBay sign-in failed: ${t.error_description ?? t.error ?? r.status}`);
  await db.from('ebay_account').update({ access_token: t.access_token, access_expires_at: new Date(Date.now() + t.expires_in * 1000).toISOString() }).eq('id', 1);
  return t.access_token;
}

/** eBay's words from any of its error shapes. */
function ebayWhy(out: any, status: number): string {
  const list = [...(out?.error ?? []), ...(out?.errors ?? []), ...((out?.warnings ?? []) as any[]).filter((w) => w?.severity !== 'WARNING')];
  const words = list.map((e: any) => e?.longMessage || e?.message).filter(Boolean).join(' ');
  return words || `eBay answered ${status}`;
}

const FAILURE: Record<string, string> = {
  ORDER_ALREADY_CANCELLED: 'it’s already cancelled',
  ORDER_SHIPPED: 'eBay shows it shipped',
  CANCEL_REQUEST_ALREADY_EXISTS: 'there’s already a cancel request on it',
  ORDER_TOO_OLD: 'it’s more than 30 days old',
  RETURN_ALREADY_EXIST: 'there’s a return open on it',
};

async function cancelEbay(row: Record<string, any>, reason: string): Promise<string | null> {
  if (!EBAY_REASONS.includes(reason)) throw new Refused('Pick eBay’s reason for cancelling');
  const token = await ebayToken();
  const order = await fetch(`${EBAY}/sell/fulfillment/v1/order/${encodeURIComponent(row.order_id)}`, { headers: { Authorization: `Bearer ${token}` } })
    .then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (order?.cancelStatus?.cancelState === 'CANCELED') return null; // done already
  const paid = order ? order.orderPaymentStatus !== 'PENDING' && order.orderPaymentStatus !== 'FAILED' : true;
  if (reason === 'ORDER_UNPAID' && paid) throw new Refused('The buyer has paid, so “Buyer didn’t pay” can’t be used');
  const paidAt: string | undefined = order?.paymentSummary?.payments?.[0]?.paymentDate ?? row.ordered_at;
  const headers = { Authorization: `IAF ${token}`, 'Content-Type': 'application/json', Accept: 'application/json', 'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US' };

  const check = await fetch(`${EBAY}/post-order/v2/cancellation/check_eligibility`, { method: 'POST', headers, body: JSON.stringify({ legacyOrderId: row.order_id }) });
  const elig = await check.json().catch(() => null);
  if (check.ok && elig && elig.eligible === false) {
    const why = ((elig.failureReason ?? []) as string[]).map((f) => FAILURE[f] ?? f.toLowerCase().replace(/_/g, ' ')).join(', ');
    throw new Refused(`eBay won’t cancel it${why ? `: ${why}` : ''}. Cancel it on eBay instead (Orders → More actions → Cancel order).`);
  }
  if (check.ok && elig?.eligibleCancelReason?.length && !elig.eligibleCancelReason.includes(reason)) {
    throw new Refused(`eBay won’t take that reason for this order. It takes: ${elig.eligibleCancelReason.join(', ')}`);
  }

  const r = await fetch(`${EBAY}/post-order/v2/cancellation`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      legacyOrderId: row.order_id,
      cancelReason: reason,
      buyerPaid: paid,
      ...(paid && paidAt ? { buyerPaidDate: { value: new Date(paidAt).toISOString() } } : {}),
    }),
  });
  const out = await r.json().catch(() => null);
  if (r.status === 401 || r.status === 403) throw new Refused(`eBay refused the connection for cancelling (${ebayWhy(out, r.status)}). Cancel it on eBay instead.`);
  if (!r.ok || !out?.cancelId) throw new Refused(`eBay didn’t cancel it: ${ebayWhy(out, r.status)}`);
  return String(out.cancelId);
}

// ---- Whatnot ----

async function cancelWhatnot(row: Record<string, any>, reason: string): Promise<string | null> {
  if (!WHATNOT_REASONS.includes(reason)) throw new Refused('Pick Whatnot’s reason for cancelling');
  const token = Deno.env.get('WHATNOT_TOKEN');
  if (!token) throw new Refused('Whatnot isn’t connected (WHATNOT_TOKEN)');
  const r = await fetch(`${WHATNOT}/orders/${encodeURIComponent(row.order_id)}/cancel`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ reason }),
  });
  const text = await r.text();
  if (!r.ok) {
    let why = text.slice(0, 300);
    try {
      const j = JSON.parse(text);
      why = j?.detail?.[0]?.msg ?? j?.detail ?? j?.message ?? j?.error ?? why;
    } catch { /* plain text */ }
    throw new Refused(`Whatnot didn’t cancel it (${r.status}): ${typeof why === 'string' ? why : JSON.stringify(why)}`);
  }
  return null;
}

// ---- Website (Stripe) ----

async function refundSite(row: Record<string, any>, reason: string): Promise<{ ref: string; cents: number }> {
  if (!row.stripe_payment_intent) throw new Refused('This order has no Stripe payment to refund');
  const key = Deno.env.get('STRIPE_SECRET_KEY') ?? '';
  const body = new URLSearchParams({ payment_intent: row.stripe_payment_intent, reason: 'requested_by_customer', 'metadata[order]': row.order_number, 'metadata[cancelled]': 'ledger' });
  if (reason) body.set('metadata[note]', reason.slice(0, 450));
  const r = await fetch('https://api.stripe.com/v1/refunds', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/x-www-form-urlencoded', 'Idempotency-Key': `cancel-${row.id}` },
    body,
  });
  const out = await r.json().catch(() => null);
  if (!r.ok) {
    const msg = out?.error?.message ?? `Stripe answered ${r.status}`;
    if (r.status === 401 || r.status === 403 || /permission/i.test(msg)) {
      throw new Refused(`Stripe won’t let the shop refund yet: the shop’s Stripe key needs “Refunds: Write” (Stripe → Developers → API keys → edit the restricted key). Stripe said: ${msg}`);
    }
    if (out?.error?.code === 'charge_already_refunded') return { ref: 'already refunded', cents: row.total_cents ?? 0 };
    throw new Refused(`Stripe didn’t refund it: ${msg}`);
  }
  return { ref: out.id, cents: out.amount ?? row.total_cents ?? 0 };
}

// ---- the request ----

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);

  const asUser = createClient(URL_BASE, Deno.env.get('SUPABASE_ANON_KEY')!, {
    global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } },
  });
  const { data: { user } } = await asUser.auth.getUser();
  if (!user?.email) return json({ error: 'Sign in first' }, 401);
  const { data: me } = await db.from('partners').select('id').ilike('email', user.email).maybeSingle();
  if (!me) return json({ error: 'Not a partner' }, 403);

  const b = await req.json().catch(() => ({}));
  const kind = b.kind as 'ebay' | 'whatnot' | 'site';
  const id = typeof b.id === 'string' ? b.id : '';
  const reason = typeof b.reason === 'string' ? b.reason.trim().slice(0, 500) : '';
  const note = typeof b.note === 'string' ? b.note.trim().slice(0, 500) : '';
  const restock = b.restock === true;
  if (!['ebay', 'whatnot', 'site'].includes(kind) || !id) return json({ error: 'Which order?' }, 400);

  const table = kind === 'ebay' ? 'ebay_orders' : kind === 'whatnot' ? 'whatnot_orders' : 'shop_orders';
  const keyCol = kind === 'site' ? 'id' : 'order_id';
  const { data: row } = await db.from(table).select('*').eq(keyCol, id).maybeSingle();
  if (!row) return json({ error: 'That order isn’t here any more' }, 404);
  if (row.cancelled_at) return json({ ok: true, already: true });
  if (row.shipped_at || row.status === 'shipped') return json({ error: 'It’s marked shipped. A shipped order needs a return or refund instead.' }, 400);
  if (kind === 'site' && row.status !== 'paid') return json({ error: 'Only paid orders that haven’t shipped can be cancelled here' }, 400);

  const orderRef = kind === 'site' ? row.order_number : row.order_id;
  let kept: string[] = [];
  try {
    const ids = await listingIds(kind, row);
    if (!restock) kept = await keepOff(kind, orderRef, ids, me.id);

    let ref: string | null = null;
    if (kind === 'ebay') ref = await cancelEbay(row, reason);
    else if (kind === 'whatnot') ref = await cancelWhatnot(row, reason);
    else {
      const refund = await refundSite(row, note);
      ref = refund.ref;
      const now = new Date().toISOString();
      await db.from('shop_orders').update({ status: 'cancelled', refunded_at: now, cancelled_at: now, cancelled_by: me.id, cancel_reason: note || null, cancel_ref: ref }).eq('id', row.id);
      if (restock && ids.length) {
        const qty = new Map<string, number>();
        for (const it of (row.items ?? []) as { listing_id?: string; qty?: number }[]) if (it.listing_id) qty.set(it.listing_id, (qty.get(it.listing_id) ?? 0) + (it.qty ?? 1));
        await recordReturns('site', row.order_number, [...qty].map(([listingId, q]) => ({ listingId, qty: q, reason: 'Cancelled', shipped: false })));
      }
      await logRefund({ table: 'shop_orders', keyCol: 'id', key: row.id, label: `Website order ${row.order_number}`, notePrefix: `Order ${row.order_number} ·`, refundedCents: refund.cents, feeKept: true })
        .catch((err) => console.error('cancel refund ledger', row.order_number, err));
      let emailed = false;
      if (row.buyer_email) {
        emailed = await orderCancelled({ order_number: row.order_number, buyer_name: row.buyer_name, buyer_email: row.buyer_email, items: row.items ?? [] }, refund.cents, note)
          .catch((err) => (console.error('cancel email', row.order_number, err), false));
      }
      return json({ ok: true, emailed });
    }

    const patch: Record<string, unknown> = { cancelled_at: new Date().toISOString(), cancelled_by: me.id, cancel_reason: reason, cancel_ref: ref };
    if (kind === 'whatnot') patch.status = 'cancelled';
    await db.from(table).update(patch).eq(keyCol, id);
    return json({ ok: true });
  } catch (err) {
    // Nothing was cancelled: let the cards come back as usual if it's cancelled some other way.
    if (kept.length) await db.from('shop_returns').delete().in('id', kept);
    const msg = (err instanceof Error ? err.message : String(err)).slice(0, 600);
    console.error('order cancel', kind, id, msg);
    return json({ error: msg }, err instanceof Refused ? 400 : 502);
  }
});
