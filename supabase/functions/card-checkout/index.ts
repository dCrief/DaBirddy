/**
 * POST /card-checkout — turns a cart of cards into a Stripe Checkout session.
 * Body: { items: [{ id: <listing uuid>, qty: number }], release?: <previous order id>, combine?: { whatnot?, order? } }
 *    or { offer: <offer token>, release? }: pay an accepted or countered offer (one card at the offer price).
 *    A cart line can also carry `offer: <token>` (qty 1) to get that card at the offer price alongside other cards.
 *    A cart offer (shop_offers.cart_items) is paid from its offer page only: every card in it, with the
 *    agreed total split across the cards by their price. If some cards sold meanwhile, the buyer pays for
 *    the rest at the same percent of their listed price (cartRemaining); at least one card must be left.
 *
 * `release` cancels the buyer's own earlier checkout (they backed out of
 * Stripe and came back): its Stripe page is expired and its holds dropped, so
 * it can't block them or be paid later.
 *
 * Prices, stock and shipping always come from the database; the browser only
 * sends ids and quantities. Cards aren't held while the buyer pays.
 *
 * A coupon with a use limit is claimed when checkout starts (shop_coupon_claim, which locks the
 * coupon row), so two buyers can't both redeem the last use. The claim lapses when the Stripe page
 * expires (~31 min) or the order is cancelled (released, failed, or closed by the webhook).
 * Deploy with --no-verify-jwt.
 *
 * `combine` asks to ship with an order the buyer already placed (on Whatnot or this site): shipping is
 * $0, the order is a package (cards added to an earlier order never go in a plain white envelope), and
 * no label is bought for it. `whatnot` is their Whatnot username and `order` the earlier order number,
 * both optional; they go on the packing slip and in the ledger.
 *
 * Env: STRIPE_SECRET_KEY, SHOP_CARDS_URL (default https://dabirddy.com/cards)
 */

import Stripe from 'npm:stripe@17';
import { corsHeaders, json } from '../_shared/shop.ts';
import { db, loadSettings, shippingFor, type OrderItem, type ShipChoice } from '../_shared/cards.ts';
import { activeSale, salePrice } from '../_shared/sale.ts';

const stripe = new Stripe(Deno.env.get('STRIPE_SECRET_KEY') ?? '', { httpClient: Stripe.createFetchHttpClient() });
const MAX_LINES = 30;

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders(req) });
  if (req.method !== 'POST') return json(req, { error: 'Method not allowed' }, 405);

  let cart: { id: string; qty: number; offer?: string }[];
  let release: unknown;
  let couponCode: string | null = null;
  let fromOfferPage: string | null = null;
  let combine: { whatnot: string | null; ref: string | null } | null = null;
  try {
    const body = await req.json();
    release = body.release;
    if (body.combine && typeof body.combine === 'object') {
      const w = typeof body.combine.whatnot === 'string' ? body.combine.whatnot.trim().replace(/^@+/, '') : '';
      const r = typeof body.combine.order === 'string' ? body.combine.order.trim().replace(/^#+/, '') : '';
      if (w && !/^[A-Za-z0-9_.-]{1,40}$/.test(w)) return json(req, { error: 'That Whatnot username doesn’t look right. Use letters, numbers, dots, dashes or underscores.', badCombine: true }, 409);
      if (r && !/^[A-Za-z0-9-]{3,40}$/.test(r)) return json(req, { error: 'That order number doesn’t look right.', badCombine: true }, 409);
      combine = { whatnot: w || null, ref: r ? r.toUpperCase() : null };
    }
    if (typeof body.coupon === 'string' && body.coupon.trim()) {
      const code = body.coupon.trim().toUpperCase();
      couponCode = code;
      if (!/^[A-Z0-9-]{2,30}$/.test(code)) return json(req, { error: 'That coupon code isn’t valid.', badCoupon: true }, 409);
    }
    if (typeof body.offer === 'string') {
      fromOfferPage = body.offer;
      cart = [];
    } else {
      cart = body.items;
    }
    if (fromOfferPage === null) {
      if (!Array.isArray(cart) || !cart.length || cart.length > MAX_LINES) throw 0;
      for (const it of cart) {
        if (typeof it.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(it.id) || !Number.isInteger(it.qty) || it.qty < 1 || it.qty > 20) throw 0;
        if (it.offer !== undefined && (typeof it.offer !== 'string' || !/^[0-9a-f]{64}$/.test(it.offer) || it.qty !== 1)) throw 0;
      }
      if (new Set(cart.map((c) => c.id)).size !== cart.length) throw 0;
    } else if (!/^[0-9a-f]{64}$/.test(fromOfferPage)) throw 0;
  } catch {
    return json(req, { error: 'Invalid cart' }, 400);
  }

  // Accepted or countered offers: that card at the agreed price (one copy).
  const offerPrice = new Map<string, { id: string; pay: number }>();
  let cartOffer = false;
  const tokens = fromOfferPage ? [fromOfferPage] : cart.filter((c) => c.offer).map((c) => c.offer!);
  if (tokens.length) {
    const { data: offers } = await db.from('shop_offers')
      .select('id, token, listing_id, status, amount_cents, counter_cents, expires_at, cart_items').in('token', tokens);
    const byToken = new Map((offers ?? []).map((o) => [o.token, o]));
    const stale: string[] = [];
    for (const t of tokens) {
      const o = byToken.get(t);
      const line = fromOfferPage ? null : cart.find((c) => c.offer === t)!;
      const ok = o && (o.status === 'accepted' || o.status === 'countered') && o.expires_at && new Date(o.expires_at) > new Date() &&
        (!line || (line.id === o.listing_id && !o.cart_items));
      if (fromOfferPage) {
        if (!o) return json(req, { error: 'Invalid cart' }, 400);
        if (o.status === 'paid') return json(req, { error: 'This offer is already paid.' }, 409);
        if (!ok) return json(req, { error: 'This offer can’t be paid any more. Make a new offer or buy it at the listed price.' }, 409);
        if (Array.isArray(o.cart_items)) {
          // The cards still for sale, at the agreed percent of their listed price, split across them.
          const r = await cartRemaining(o.cart_items as CartLine[], o.status === 'countered' ? o.counter_cents! : o.amount_cents);
          if (!r.lines.length) return json(req, { error: 'Every card in this offer has sold, so there’s nothing left to pay for.' }, 409);
          cart = r.lines.map((i) => ({ id: i.listing_id, qty: i.qty, offer: t }));
          for (const [id, unit] of splitTotal(r.lines, r.pay)) offerPrice.set(id, { id: o.id, pay: unit });
          cartOffer = true;
          break;
        }
        cart = [{ id: o.listing_id, qty: 1, offer: t }];
      } else if (!ok) {
        stale.push(line!.id);
        continue;
      }
      offerPrice.set(o!.listing_id, { id: o!.id, pay: o!.status === 'countered' ? o!.counter_cents! : o!.amount_cents });
    }
    if (stale.length) {
      return json(req, {
        error: stale.length === 1
          ? 'The offer price on one card in your cart has expired or was already used. It’s back at the listed price; check your cart and try again.'
          : 'The offer prices on some cards in your cart have expired or were already used. They’re back at the listed price; check your cart and try again.',
        expiredOffers: stale,
      }, 409);
    }
  }

  // Set once the order row exists. If anything fails before the Stripe page is made, the order is
  // cancelled so it doesn't keep a coupon claim.
  let orderId: string | null = null;
  let sessionMade = false;

  try {
    if (typeof release === 'string' && /^[0-9a-f-]{36}$/i.test(release)) await releaseOrder(release);

    const { data: running } = await db.from('shows').select('id').is('ended_at', null).limit(1);
    if (running?.length) {
      return json(req, { error: 'We’re at a card show right now, so online checkout is paused. Please try again after the show.' }, 409);
    }

    const { data: listings, error } = await db
      .from('shop_listings')
      .select('id, title, set_name, card_number, variant, category, shipping, price, photos, status, owner_id')
      .in('id', cart.map((c) => c.id));
    if (error) throw error;
    const byId = new Map((listings ?? []).map((l) => [l.id, l]));
    const gone = cart.filter((c) => byId.get(c.id)?.status !== 'live').map((c) => c.id);
    if (gone.length && cartOffer) {
      return json(req, { error: 'A card in this offer just sold. Refresh this page to see the new total for the cards that are left.', unavailable: gone }, 409);
    }
    if (gone.length) return json(req, { error: 'Some cards in your cart just sold. They’ve been removed.', unavailable: gone }, 409);

    // Flash sale prices (offer prices win over the sale).
    const sale = await activeSale(0);
    const items: OrderItem[] = cart.map((c) => {
      const l = byId.get(c.id)!;
      const listed = Math.round(Number(l.price) * 100);
      const now = offerPrice.get(l.id)?.pay ?? salePrice(sale, l.id, listed);
      return {
        listing_id: l.id,
        title: l.variant ? `${l.title} (${l.variant})` : l.title,
        set: l.set_name,
        number: l.card_number,
        category: l.category,
        price_cents: now,
        ...(!offerPrice.has(l.id) && now < listed ? { list_cents: listed, sale: sale!.name } : {}),
        qty: c.qty,
        photo: (l.photos as string[])[0] ?? null,
        owner_id: l.owner_id ?? null,
      };
    });
    const settings = await loadSettings();
    const ship = shippingFor(items.map((it) => ({ ...it, ship: (byId.get(it.listing_id)!.shipping ?? 'auto') as ShipChoice })), settings);
    // Combined with an earlier order: no shipping charge, and it goes out as a package.
    if (combine) Object.assign(ship, { cents: 0, method: 'package' as const, free: true });

    // Coupons come off the cards at their listed price only, never off an accepted or countered offer
    // and never on top of a flash sale price.
    let discount = 0;
    let limited = false;
    if (couponCode) {
      if (fromOfferPage) return json(req, { error: 'Coupons can’t be used on accepted offers.', badCoupon: true }, 409);
      const { data: c } = await db.from('shop_coupons')
        .select('code, percent_off, max_off_cents, amount_off_cents, min_subtotal_cents, max_uses, active').eq('code', couponCode).maybeSingle();
      if (!c || !c.active) return json(req, { error: 'That coupon code isn’t valid.', badCoupon: true }, 409);
      if (c.max_uses) {
        limited = true;
        const { data: used } = await db.rpc('shop_coupon_uses', { p_code: c.code });
        if ((used ?? 0) >= c.max_uses) return json(req, { error: 'That coupon has been used up.', badCoupon: true }, 409);
      }
      const eligible = items.filter((it) => !offerPrice.has(it.listing_id) && !it.sale).reduce((n, it) => n + it.price_cents * it.qty, 0);
      if (!eligible) {
        const onSaleOnly = items.some((it) => it.sale);
        return json(req, { error: onSaleOnly ? 'Coupons can’t be used on flash sale cards.' : 'Coupons can’t be used on accepted offers.', badCoupon: true }, 409);
      }
      if (c.min_subtotal_cents && eligible < c.min_subtotal_cents) {
        return json(req, { error: `${c.code} needs $${(c.min_subtotal_cents / 100).toFixed(2).replace(/\.00$/, '')} of cards (not counting sale or offer cards).`, badCoupon: true }, 409);
      }
      discount = c.amount_off_cents
        ? Math.min(c.amount_off_cents, eligible)
        : Math.min(Math.round((eligible * (c.percent_off ?? 0)) / 100), c.max_off_cents ?? Infinity, eligible);
    }

    const { data: order, error: oe } = await db
      .from('shop_orders')
      .insert({ items, subtotal_cents: ship.subtotal, shipping_cents: ship.cents, method: ship.method, coupon_code: discount ? couponCode : null, discount_cents: discount,
        ...(combine ? { combine_shipping: true, combine_with: combine.ref, whatnot_username: combine.whatnot } : {}) })
      .select('id, order_number')
      .single();
    if (oe) throw oe;
    orderId = order.id;

    // Claim a use of a limited coupon before sending the buyer to Stripe.
    if (discount && limited) {
      const { data: claimed, error: ce } = await db.rpc('shop_coupon_claim', { p_code: couponCode, p_order: order.id });
      if (ce) throw ce;
      if (!claimed) {
        await db.from('shop_orders').update({ status: 'cancelled' }).eq('id', order.id);
        orderId = null;
        return json(req, { error: 'That coupon has been used up.', badCoupon: true }, 409);
      }
    }

    // Checks the cards are still for sale. Nothing is held: cards stay on the site until someone pays
    // (the webhook then closes other checkouts with a card that just sold out).
    const { error: re } = await db.rpc('shop_reserve', { p_order: order.id, p_minutes: 0 });
    if (re) {
      await db.from('shop_orders').update({ status: 'cancelled' }).eq('id', order.id);
      orderId = null;
      const m = /unavailable:([0-9a-f-]{36})/i.exec(re.message);
      if (m && cartOffer) return json(req, { error: 'A card in this offer just sold. Refresh this page to see the new total for the cards that are left.', unavailable: [m[1]] }, 409);
      if (m) return json(req, { error: 'One of these cards just sold. It’s been removed from your cart.', unavailable: [m[1]] }, 409);
      throw re;
    }

    const base = (Deno.env.get('SHOP_CARDS_URL') ?? 'https://dabirddy.com/cards').replace(/\/$/, '');
    const photoUrl = (name: string | null) =>
      name ? db.storage.from('shop-photos').getPublicUrl(name.replace(/\.jpg$/, '_m.jpg')).data.publicUrl : undefined;

    // A one-time Stripe coupon for this order's exact discount.
    const stripeCoupon = discount
      ? await stripe.coupons.create({ amount_off: discount, currency: 'usd', duration: 'once', max_redemptions: 1, name: `${couponCode} (${order.order_number})`.slice(0, 40) })
      : null;

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      ...(stripeCoupon ? { discounts: [{ coupon: stripeCoupon.id }] } : {}),
      line_items: items.map((it) => ({
        quantity: it.qty,
        price_data: {
          currency: 'usd',
          unit_amount: it.price_cents,
          product_data: {
            name: it.title,
            ...([it.set, it.number ? `#${it.number}` : null].some(Boolean)
              ? { description: [it.set, it.number ? `#${it.number}` : null].filter(Boolean).join(' · ') }
              : {}),
            ...(photoUrl(it.photo) ? { images: [photoUrl(it.photo)!] } : {}),
          },
        },
      })),
      shipping_address_collection: { allowed_countries: ['US'] },
      phone_number_collection: { enabled: true },
      shipping_options: [{
        shipping_rate_data: {
          type: 'fixed_amount',
          display_name: combine
            ? 'Combined shipping with your earlier order'
            : ship.free
            ? (ship.method === 'envelope' ? 'Free shipping · tracked envelope' : 'Free shipping · tracked package')
            : ship.method === 'envelope' ? 'Tracked envelope' : 'Tracked package (USPS Ground Advantage)',
          fixed_amount: { amount: ship.cents, currency: 'usd' },
          delivery_estimate: {
            minimum: { unit: 'business_day', value: ship.method === 'envelope' ? 3 : 2 },
            maximum: { unit: 'business_day', value: ship.method === 'envelope' ? 7 : 6 },
          },
        },
      }],
      payment_intent_data: { description: `DaBirddy cards order ${order.order_number}` },
      metadata: { kind: 'cards', order_id: order.id, order_number: order.order_number, ...(offerPrice.size ? { offer_ids: [...new Set([...offerPrice.values()].map((o) => o.id))].join(',') } : {}), ...(discount ? { coupon: couponCode!, discount_cents: String(discount) } : {}), ...(combine ? { combine: '1' } : {}) },
      expires_at: Math.floor(Date.now() / 1000) + 31 * 60,
      success_url: `${base}/success.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: fromOfferPage ? `${base}/offer.html?o=${fromOfferPage}` : `${base}/?cart=1`,
    });
    sessionMade = true;

    await db.from('shop_orders').update({ stripe_session_id: session.id }).eq('id', order.id);
    return json(req, { url: session.url, order: order.id });
  } catch (err) {
    console.error(err);
    if (orderId && !sessionMade) {
      await db.from('shop_orders').update({ status: 'cancelled' }).eq('id', orderId).eq('status', 'pending')
        .then(() => {}, (e) => console.error('cancel failed', e));
    }
    return json(req, { error: 'Could not start checkout. Please try again.' }, 502);
  }
});

/** Cancel a still-pending checkout: expire its Stripe page and drop its holds. */
async function releaseOrder(id: string) {
  const { data: o } = await db.from('shop_orders').select('id, status, stripe_session_id').eq('id', id).maybeSingle();
  if (!o || o.status !== 'pending') return;
  if (o.stripe_session_id) {
    try {
      await stripe.checkout.sessions.expire(o.stripe_session_id);
    } catch {
      // Already expired or completed. If it was paid, the webhook marks the order paid; leave it alone.
      const s = await stripe.checkout.sessions.retrieve(o.stripe_session_id).catch(() => null);
      if (s?.payment_status === 'paid') return;
    }
  }
  await db.from('shop_holds').delete().eq('order_id', id);
  await db.from('shop_orders').update({ status: 'cancelled' }).eq('id', id).eq('status', 'pending');
}

type CartLine = { listing_id: string; qty: number; price_cents: number };

/**
 * A cart offer's cards that are still for sale (copies capped at what's in stock), and what they cost at
 * the offer's percent of the listed price: pay × (their listed price ÷ the whole cart's listed price).
 * With nothing sold, that's the agreed total.
 */
async function cartRemaining(lines: CartLine[], pay: number): Promise<{ lines: CartLine[]; pay: number }> {
  const { data } = await db.from('shop_listings').select('id, status, quantity').in('id', lines.map((l) => l.listing_id));
  const stock = new Map((data ?? []).map((l) => [l.id, l.status === 'live' ? Number(l.quantity) : 0]));
  const left = lines.map((l) => ({ ...l, qty: Math.min(l.qty, stock.get(l.listing_id) ?? 0) })).filter((l) => l.qty > 0);
  const full = lines.reduce((n, l) => n + l.price_cents * l.qty, 0);
  const now = left.reduce((n, l) => n + l.price_cents * l.qty, 0);
  return { lines: left, pay: now === full ? pay : Math.round((pay * now) / full) };
}

/**
 * Split a cart offer's total across its cards in proportion to their prices, as a price per copy.
 * The cents left over from rounding down go one at a time to single copies (priciest first), so the
 * lines add up to the total; with only multi-copy lines left, the buyer may pay a few cents under.
 */
export function splitTotal(lines: { listing_id: string; qty: number; price_cents: number }[], total: number): Map<string, number> {
  const list = lines.reduce((n, l) => n + l.price_cents * l.qty, 0);
  const unit = new Map(lines.map((l) => [l.listing_id, list ? Math.floor((l.price_cents * total) / list) : 0]));
  let left = total - lines.reduce((n, l) => n + unit.get(l.listing_id)! * l.qty, 0);
  const order = [...lines].sort((a, b) => a.qty - b.qty || b.price_cents - a.price_cents);
  while (left > 0) {
    let moved = false;
    for (const l of order) {
      if (l.qty > left) continue;
      unit.set(l.listing_id, unit.get(l.listing_id)! + 1);
      left -= l.qty;
      moved = true;
      if (!left) break;
    }
    if (!moved) break;
  }
  for (const [id, c] of unit) if (c < 1) unit.set(id, 1);
  return unit;
}
