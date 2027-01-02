/**
 * Offers on cards (dabirddy.com/cards). Anonymous; deploy with --no-verify-jwt.
 *
 *   POST { listing_id, amount_cents, name, email, phone?, note? }  -> { token }
 *   POST { cart: [{ id, qty }], amount_cents, name, email, phone?, note? }  -> { token }
 *     An offer on a whole cart (2+ cards), at least CART_MIN_PERCENT of the cart's price. It's kept as
 *     one shop_offers row with cart_items (listing_id is the first card). It can only be paid while
 *     every card in it is still for sale.
 *   GET  ?o=<token>  -> the offer's status for the buyer's offer page
 *
 * The token is unguessable and is the buyer's only key to their offer. Partners
 * answer offers in the ledger; an accepted or countered offer is paid through
 * card-checkout ({ offer: token }) within 48 hours.
 *
 *   x-hub-token (vault shop_sync_token): { action: 'reply', id }
 *     A database trigger posts this when a partner answers a site offer in the ledger. We email the
 *     buyer our answer from the shop address (Resend) and stamp email_sent_at, or email_error.
 */

import { corsHeaders, json } from '../_shared/shop.ts';
import { db, loadSettings } from '../_shared/cards.ts';
import { money, notifyLedger } from '../_shared/push.ts';
import { activeSale, salePrice } from '../_shared/sale.ts';
import { cartOfferReply, offerReply } from '../_shared/mail.ts';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
/** Cart offers: the lowest offer we take, as a percent of the cart's price (the site's slider starts here). */
const CART_MIN_PERCENT = 88;
const MAX_LINES = 30;
type CartItem = { listing_id: string; qty: number; price_cents: number };
const photoUrl = (photos: unknown) => {
  const p = (photos as string[] | undefined)?.[0];
  return p ? db.storage.from('shop-photos').getPublicUrl(p.replace(/\.jpg$/, '_m.jpg')).data.publicUrl : null;
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders(req) });

  if (req.method === 'GET') {
    const token = new URL(req.url).searchParams.get('o') ?? '';
    if (!/^[0-9a-f]{64}$/.test(token)) return json(req, { error: 'Not found' }, 404);
    const { data: o } = await db.from('shop_offers')
      .select('status, amount_cents, counter_cents, expires_at, created_at, listing_id, buyer_name, cart_items, list_cents')
      .eq('token', token).maybeSingle();
    if (!o) return json(req, { error: 'Not found' }, 404);
    if (Array.isArray(o.cart_items)) return json(req, await cartStatus(o), 200, { 'Cache-Control': 'no-store' });
    const { data: l } = await db.from('shop_listings')
      .select('id, title, set_name, card_number, variant, price, photos, status, quantity').eq('id', o.listing_id).maybeSingle();
    const expired = !!o.expires_at && new Date(o.expires_at) < new Date();
    const available = l?.status === 'live' && l.quantity > 0;
    const photo = (l?.photos as string[] | undefined)?.[0];
    return json(req, {
      status: (o.status === 'accepted' || o.status === 'countered') && expired ? 'expired' : o.status,
      offer: o.amount_cents,
      counter: o.counter_cents,
      pay: o.status === 'countered' ? o.counter_cents : o.status === 'accepted' ? o.amount_cents : null,
      expires_at: o.expires_at,
      name: o.buyer_name,
      card: l ? {
        id: l.id,
        title: l.title,
        set: l.set_name,
        number: l.card_number,
        variant: l.variant,
        price: Math.round(Number(l.price) * 100),
        photo: photo ? db.storage.from('shop-photos').getPublicUrl(photo.replace(/\.jpg$/, '_m.jpg')).data.publicUrl : null,
        available,
      } : null,
    }, 200, { 'Cache-Control': 'no-store' });
  }

  if (req.method !== 'POST') return json(req, { error: 'Method not allowed' }, 405);
  const b = await req.json().catch(() => ({}));

  const hub = req.headers.get('x-hub-token');
  if (hub) {
    const { data: ok } = await db.rpc('shop_sync_token_ok', { p_token: hub });
    if (ok !== true) return json(req, { error: 'Forbidden' }, 403);
    if (b.action === 'reply' && typeof b.id === 'string') return json(req, await emailReply(b.id));
    return json(req, { error: 'Unknown action' }, 400);
  }
  const name = str(b.name, 80), email = str(b.email, 120).toLowerCase(), phone = str(b.phone, 30) || null, note = str(b.note, 500) || null;
  const amount = Number(b.amount_cents);
  if (Array.isArray(b.cart)) return cartOffer(req, b.cart, amount, { name, email, phone, note });
  if (typeof b.listing_id !== 'string' || !/^[0-9a-f-]{36}$/i.test(b.listing_id)) return json(req, { error: 'Pick a card' }, 400);
  if (!Number.isInteger(amount) || amount < 100) return json(req, { error: 'Enter your offer in dollars' }, 400);
  if (!name) return json(req, { error: 'Add your name' }, 400);
  if (!EMAIL.test(email)) return json(req, { error: 'Add an email we can reply to' }, 400);

  const s = await loadSettings();
  if (!s.offers_enabled) return json(req, { error: 'We’re not taking offers right now.' }, 409);
  const { data: show } = await db.from('shows').select('id').is('ended_at', null).limit(1);
  if (show?.length) return json(req, { error: 'We’re at a card show right now. Try again after the show.' }, 409);

  const { data: l } = await db.from('shop_listings').select('id, title, variant, price, status, quantity').eq('id', b.listing_id).maybeSingle();
  if (!l || l.status !== 'live' || l.quantity < 1) return json(req, { error: 'This card just sold.' }, 409);
  // During a flash sale, offers are measured against the sale price.
  const price = salePrice(await activeSale(0), l.id, Math.round(Number(l.price) * 100));
  if (amount >= price) return json(req, { error: 'That’s the full price, so just add it to your cart.' }, 400);
  // Cards under $20 need offers of at least 80%; pricier cards use the ledger setting.
  const min = Math.ceil((price * (price < 2000 ? Math.max(80, s.offer_min_percent) : s.offer_min_percent)) / 100);
  if (amount < min) return json(req, { error: `Offers on this card start at $${(min / 100).toFixed(2)}.` }, 400);

  // Keep it to one open offer per buyer per card, and a few open offers per buyer.
  const { data: open } = await db.from('shop_offers').select('id, listing_id').eq('buyer_email', email).eq('status', 'pending');
  if ((open ?? []).some((x) => x.listing_id === l.id)) return json(req, { error: 'You already have an offer waiting on this card. We’ll reply soon.' }, 409);
  if ((open ?? []).length >= 5) return json(req, { error: 'You have a few offers waiting already. We’ll reply to those first.' }, 429);

  const { data: row, error } = await db.from('shop_offers')
    .insert({ listing_id: l.id, amount_cents: amount, buyer_name: name, buyer_email: email, buyer_phone: phone, note })
    .select('token').single();
  if (error) return json(req, { error: 'Couldn’t send your offer. Please try again.' }, 500);
  const cardName = l.variant ? `${l.title} (${l.variant})` : l.title;
  await notifyLedger('offers', {
    title: `Offer: ${money(amount)} for ${cardName}`,
    body: `${name} offered ${money(amount)} (listed ${money(price)}, ${Math.round((amount / price) * 100)}%).${note ? ` “${note.slice(0, 80)}”` : ''}`,
    tag: `offer-${row.token.slice(0, 12)}`,
  });
  return json(req, { token: row.token });
});

/** Email the buyer our answer to their offer, once per answer. */
async function emailReply(id: string) {
  const { data: o } = await db.from('shop_offers')
    .select('id, source, status, token, listing_id, amount_cents, counter_cents, expires_at, buyer_name, buyer_email, seller_message, email_sent_at, cart_items, list_cents')
    .eq('id', id).maybeSingle();
  if (!o || o.source !== 'site') return { skipped: 'not a site offer' };
  if (!['accepted', 'countered', 'declined'].includes(o.status)) return { skipped: o.status };
  if (o.email_sent_at) return { skipped: 'already sent' };
  const fail = async (why: string) => {
    await db.from('shop_offers').update({ email_error: why }).eq('id', id);
    return { error: why };
  };
  if (!o.buyer_email) return fail('No email address on this offer');
  if (Array.isArray(o.cart_items)) {
    const c = await cartStatus(o);
    const cards = c.cards.map((x) => ({ ...x, title: x.variant ? `${x.title} (${x.variant})` : x.title }));
    const sent = await cartOfferReply({ ...o, buyer_email: o.buyer_email }, cards, o.list_cents ?? 0, c.left_count > 0, c.pay_now);
    if (!sent) return fail('The email didn’t go through');
    await db.from('shop_offers').update({ email_sent_at: new Date().toISOString(), email_error: null }).eq('id', id);
    console.log('cart offer reply emailed', o.status, id);
    return { sent: true };
  }
  const { data: l } = await db.from('shop_listings')
    .select('id, title, variant, set_name, card_number, price, photos, status, quantity').eq('id', o.listing_id).maybeSingle();
  if (!l) return fail('The card is gone from the shop');
  const photo = (l.photos as string[] | undefined)?.[0];
  const price = salePrice(await activeSale(0), l.id, Math.round(Number(l.price) * 100));
  const sent = await offerReply(o, {
    id: l.id,
    title: l.variant ? `${l.title} (${l.variant})` : l.title,
    set: l.set_name,
    number: l.card_number,
    price: o.status === 'countered' ? o.counter_cents ?? price : o.status === 'accepted' ? o.amount_cents : price,
    list: o.status === 'declined' ? null : price,
    photo: photo ? db.storage.from('shop-photos').getPublicUrl(photo.replace(/\.jpg$/, '_m.jpg')).data.publicUrl : null,
    available: l.status === 'live' && l.quantity > 0,
  });
  if (!sent) return fail('The email didn’t go through');
  await db.from('shop_offers').update({ email_sent_at: new Date().toISOString(), email_error: null }).eq('id', id);
  console.log('offer reply emailed', o.status, id);
  return { sent: true };
}

/** The buyer's offer page for a cart offer: every card, and whether each is still for sale. */
// deno-lint-ignore no-explicit-any
async function cartStatus(o: any) {
  const items = o.cart_items as CartItem[];
  const { data: ls } = await db.from('shop_listings')
    .select('id, title, set_name, card_number, variant, price, photos, status, quantity').in('id', items.map((i) => i.listing_id));
  const byId = new Map((ls ?? []).map((l) => [l.id, l]));
  const cards = items.map((i) => {
    const l = byId.get(i.listing_id);
    return {
      id: i.listing_id,
      title: (l?.title as string | undefined) ?? 'A card',
      set: (l?.set_name as string | null) ?? null,
      number: (l?.card_number as string | null) ?? null,
      variant: (l?.variant as string | null) ?? null,
      qty: i.qty,
      price: i.price_cents,
      photo: l ? photoUrl(l.photos) : null,
      available: !!l && l.status === 'live' && l.quantity >= i.qty,
      left: l && l.status === 'live' ? Math.min(i.qty, Number(l.quantity)) : 0,
    };
  });
  const expired = !!o.expires_at && new Date(o.expires_at) < new Date();
  return {
    cart: true,
    status: (o.status === 'accepted' || o.status === 'countered') && expired ? 'expired' : o.status,
    offer: o.amount_cents,
    counter: o.counter_cents,
    pay: o.status === 'countered' ? o.counter_cents : o.status === 'accepted' ? o.amount_cents : null,
    list: o.list_cents,
    expires_at: o.expires_at,
    name: o.buyer_name,
    cards,
    available: cards.every((c) => c.available),
    // If some cards sold: the rest at the same percent of their listed price (what checkout charges).
    ...remaining(o, cards),
  };
}

/** What's left of a cart offer after some cards sold: copies, their listed price, and the pay amount at the same percent. */
// deno-lint-ignore no-explicit-any
function remaining(o: any, cards: { price: number; qty: number; left: number }[]) {
  const full = cards.reduce((n, c) => n + c.price * c.qty, 0);
  const now = cards.reduce((n, c) => n + c.price * c.left, 0);
  const agreed = o.status === 'countered' ? o.counter_cents : o.status === 'accepted' ? o.amount_cents : null;
  return {
    left_count: cards.reduce((n, c) => n + c.left, 0),
    list_now: now,
    pay_now: agreed == null || !full ? null : now === full ? agreed : Math.round((agreed * now) / full),
  };
}

/** A new offer on a whole cart. */
async function cartOffer(req: Request, cart: unknown[], amount: number, who: { name: string; email: string; phone: string | null; note: string | null }) {
  const bad = () => json(req, { error: 'Your cart didn’t come through. Refresh and try again.' }, 400);
  const lines: { id: string; qty: number }[] = [];
  for (const x of cart) {
    const it = (x ?? {}) as { id?: unknown; qty?: unknown };
    if (typeof it.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(it.id) || !Number.isInteger(it.qty) || (it.qty as number) < 1 || (it.qty as number) > 20) return bad();
    lines.push({ id: it.id, qty: it.qty as number });
  }
  if (!lines.length || lines.length > MAX_LINES || new Set(lines.map((l) => l.id)).size !== lines.length) return bad();
  if (lines.reduce((n, l) => n + l.qty, 0) < 2) return json(req, { error: 'Cart offers need at least 2 cards. For one card, make an offer on the card itself.' }, 400);
  if (!Number.isInteger(amount) || amount < 100) return json(req, { error: 'Enter your offer in dollars' }, 400);
  if (!who.name) return json(req, { error: 'Add your name' }, 400);
  if (!EMAIL.test(who.email)) return json(req, { error: 'Add an email we can reply to' }, 400);

  const s = await loadSettings();
  if (!s.offers_enabled) return json(req, { error: 'We’re not taking offers right now.' }, 409);
  const { data: show } = await db.from('shows').select('id').is('ended_at', null).limit(1);
  if (show?.length) return json(req, { error: 'We’re at a card show right now. Try again after the show.' }, 409);

  const { data: ls } = await db.from('shop_listings').select('id, price, status, quantity').in('id', lines.map((l) => l.id));
  const byId = new Map((ls ?? []).map((l) => [l.id, l]));
  const gone = lines.filter((l) => {
    const x = byId.get(l.id);
    return !x || x.status !== 'live' || x.quantity < l.qty;
  }).map((l) => l.id);
  if (gone.length) {
    return json(req, {
      error: gone.length === 1 ? 'A card in your cart just sold. It’s been removed; check your cart and try again.' : 'Some cards in your cart just sold. They’ve been removed; check your cart and try again.',
      unavailable: gone,
    }, 409);
  }

  // Flash sale prices count, as they do at checkout.
  const sale = await activeSale(0);
  const items: CartItem[] = lines.map((l) => ({ listing_id: l.id, qty: l.qty, price_cents: salePrice(sale, l.id, Math.round(Number(byId.get(l.id)!.price) * 100)) }));
  const total = items.reduce((n, i) => n + i.price_cents * i.qty, 0);
  if (amount >= total) return json(req, { error: 'That’s the full price, so just check out.' }, 400);
  const min = Math.ceil((total * CART_MIN_PERCENT) / 100);
  if (amount < min) return json(req, { error: `Offers on this cart start at $${(min / 100).toFixed(2)} (${CART_MIN_PERCENT}% of the price).` }, 400);

  const { data: open } = await db.from('shop_offers').select('id, cart_items').eq('buyer_email', who.email).eq('status', 'pending');
  if ((open ?? []).some((x) => Array.isArray(x.cart_items))) return json(req, { error: 'You already have a cart offer waiting. We’ll reply soon.' }, 409);
  if ((open ?? []).length >= 5) return json(req, { error: 'You have a few offers waiting already. We’ll reply to those first.' }, 429);

  const { data: row, error } = await db.from('shop_offers')
    .insert({ listing_id: items[0].listing_id, cart_items: items, list_cents: total, amount_cents: amount, buyer_name: who.name, buyer_email: who.email, buyer_phone: who.phone, note: who.note })
    .select('token').single();
  if (error) {
    console.error(error);
    return json(req, { error: 'Couldn’t send your offer. Please try again.' }, 500);
  }
  const n = items.reduce((k, i) => k + i.qty, 0);
  await notifyLedger('offers', {
    title: `Cart offer: ${money(amount)} for ${n} cards`,
    body: `${who.name} offered ${money(amount)} for ${n} cards (listed ${money(total)}, ${Math.round((amount / total) * 100)}%).${who.note ? ` “${who.note.slice(0, 80)}”` : ''}`,
    tag: `offer-${row.token.slice(0, 12)}`,
  });
  return json(req, { token: row.token });
}
