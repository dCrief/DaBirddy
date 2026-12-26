/**
 * GET /card-order?session_id=cs_... — what the buyer sees on the order
 * confirmation and tracking pages: items, totals, shipping method and tracking.
 * The Stripe session id is unguessable, so it works as the buyer's key.
 * GET /card-order?order=DB…&email=… — the same, for the "Track your order" form
 * (order number and the email it was bought with, both required).
 * Shipped orders also get their review link.
 * Never returns the address or anything about other orders.
 * Deploy with --no-verify-jwt.
 */

import { corsHeaders, json } from '../_shared/shop.ts';
import { db } from '../_shared/cards.ts';
import { isTcgNumber, letterTracking } from '../_shared/postage.ts';

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders(req) });
  if (req.method !== 'GET') return json(req, { error: 'Method not allowed' }, 405);
  const q = new URL(req.url).searchParams;
  const id = q.get('session_id') ?? '';
  const num = (q.get('order') ?? '').trim().toUpperCase().replace(/^#/, '');
  const email = (q.get('email') ?? '').trim().toLowerCase();
  const cols = 'id, order_number, status, method, items, subtotal_cents, shipping_cents, total_cents, tracking_number, label_url, shipped_at, paid_at, buyer_email, review_token';
  let o: any = null;
  if (/^cs_[A-Za-z0-9_]{10,}$/.test(id)) {
    ({ data: o } = await db.from('shop_orders').select(cols).eq('stripe_session_id', id).maybeSingle());
  } else if (/^DB[0-9A-F]{6,12}$/.test(num) && /^\S+@\S+\.\S+$/.test(email)) {
    ({ data: o } = await db.from('shop_orders').select(cols).eq('order_number', num).not('paid_at', 'is', null).maybeSingle());
    if (o && (o.buyer_email ?? '').trim().toLowerCase() !== email) o = null;
  }
  if (!o) return json(req, { error: 'Not found' }, 404);

  // Envelope tracking: EasyPost for letters since 2026-12-26, TCG Tracking for older envelopes.
  let progress: { status: string; events: { date: string; description: string }[] } | null = null;
  let envelopeUrl: string | null = null;
  const key = Deno.env.get('TCGTRACKING_API_KEY'), shipper = Deno.env.get('TCGTRACKING_SHIPPER_NUMBER');
  if (o.method === 'envelope' && o.tracking_number && o.shipped_at && !isTcgNumber(o.tracking_number)) {
    try {
      const t = await letterTracking(o.tracking_number);
      if (t) {
        envelopeUrl = t.public_url;
        progress = { status: t.status, events: t.events.slice(0, 8).map((e) => ({ date: e.at, description: [e.text, e.where].filter(Boolean).join(' · ') })) };
      }
    } catch {
      // Tracking is a nice-to-have on this page.
    }
  } else if (o.method === 'envelope' && o.tracking_number && o.shipped_at && key && shipper) {
    try {
      const r = await fetch(`https://tcgtracking.com/api/v1/orders/track?order_number=${encodeURIComponent(o.order_number)}`, {
        headers: { 'X-Shipper-Number': shipper, 'X-API-Key': key },
      });
      const b = await r.json();
      if (r.ok) {
        progress = {
          status: String(b.status ?? b.tracking?.status ?? ''),
          events: ((b.events ?? b.tracking?.events ?? []) as any[]).slice(0, 8).map((e) => ({
            date: String(e.scan_datetime ?? e.date ?? e.timestamp ?? ''),
            description: [e.description, [e.facility_city, e.facility_state].filter(Boolean).join(', ')].filter(Boolean).join(' · '),
          })),
        };
      }
    } catch {
      // Tracking is a nice-to-have on this page.
    }
  }

  return json(req, {
    order: o.order_number,
    status: o.status === 'pending' ? 'processing' : o.status,
    method: o.method,
    items: (o.items as any[]).map((it) => ({ title: it.title, set: it.set, number: it.number, qty: it.qty, price: it.price_cents })),
    subtotal: o.subtotal_cents,
    shipping: o.shipping_cents,
    total: o.total_cents,
    tracking: o.tracking_number,
    trackUrl: o.method === 'package' && o.tracking_number
      ? `https://tools.usps.com/go/TrackConfirmAction?tLabels=${encodeURIComponent(o.tracking_number)}`
      : envelopeUrl,
    shipped: !!o.shipped_at,
    shippedAt: o.shipped_at,
    reviewUrl: o.status === 'shipped' && o.paid_at && o.review_token
      ? `https://dabirddy.com/cards/reviews.html?o=${o.id}&t=${o.review_token}`
      : null,
    progress,
  }, 200, { 'Cache-Control': 'no-store' });
});
