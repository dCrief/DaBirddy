/**
 * GET /shop-products — public catalog for dabirddy.com/shop and /cards.
 *
 *   products: Printful merch (cached 5 min)
 *   cards:    live listings from the partner ledger's shop_listings table
 *             (cached 20 s so a card sold at a show or on Whatnot disappears fast)
 *   cardsPaused: true while a card show is running in the ledger; cards is then empty
 *
 * Deploy with --no-verify-jwt (the shop pages are anonymous). Reads listings
 * with the service role, which edge functions get automatically; only the
 * fields below ever leave this function (never cost or who listed it;
 * created_by is read only to mix David's fresh batch into Newest).
 */

import { corsHeaders, json, loadCatalog, type ShopProduct } from '../_shared/shop.ts';
import { db, loadSettings } from '../_shared/cards.ts';
import { activeSale, onSale, salePrice } from '../_shared/sale.ts';

const MERCH_CACHE_MS = 5 * 60 * 1000;
const CARDS_CACHE_MS = 10 * 1000;

type ShopCard = {
  id: string;
  /** Stock # (inventory_no): the QR on a top-loader label opens the card by it. */
  stock: string | null;
  title: string;
  set: string | null;
  number: string | null;
  variant: string | null;  // Reverse Holo, 1st Edition, ...
  category: string;
  /** Raw singles: Near Mint / Lightly Played / Moderately Played / Heavily Played; graded: "PSA 9". */
  condition?: string;
  shipping: string;     // auto | envelope | package | free (set per listing in the ledger)
  price: number;        // cents (the sale price during a flash sale)
  listPrice?: number;   // cents, only while the card is on sale
  quantity: number;
  description: string | null;
  photos: { grid: string; full: string }[];
  listedAt: string | null;
  /** Where the card sits in the Newest order when that isn't listedAt (see mixFreshBatch). */
  sortAt?: string | null;
  /** Unique visitors who opened the card in the last VIEW_DAYS (the Popular order); left out when 0. */
  views?: number;
};

const CONDITION: Record<string, string> = { nm: 'Near Mint', ex: 'Lightly Played', vg: 'Moderately Played', poor: 'Heavily Played' };
function conditionOf(l: { category: string; ebay_condition: string | null; grader: string | null; grade: string | null }): string | null {
  if (l.category === 'graded') return l.grader && l.grade ? `${l.grader} ${l.grade}` : null;
  return l.category === 'single' && l.ebay_condition ? CONDITION[l.ebay_condition] ?? null : null;
}

const VIEW_DAYS = 30;
const VIEWS_CACHE_MS = 10 * 60 * 1000;
let views: { at: number; counts: Map<string, number> } | null = null;

/** Unique visitors per listing from shop_events 'card' (card opened) in the last VIEW_DAYS. */
async function loadViews(): Promise<Map<string, number>> {
  if (views && Date.now() - views.at < VIEWS_CACHE_MS) return views.counts;
  const since = new Date(Date.now() - VIEW_DAYS * 864e5).toISOString();
  // Paged: the API returns at most 1000 rows per request.
  const data: { listing_id: string; vid: string }[] = [];
  for (let from = 0; from < 50000; from += 1000) {
    const { data: page, error } = await db.from('shop_events').select('listing_id, vid')
      .eq('type', 'card').gt('at', since).not('listing_id', 'is', null)
      .order('id').range(from, from + 999);
    if (error) throw error;
    data.push(...(page ?? []));
    if (!page || page.length < 1000) break;
  }
  const seen = new Set<string>();
  const counts = new Map<string, number>();
  for (const e of data) {
    const k = e.listing_id + ' ' + e.vid;
    if (seen.has(k)) continue;
    seen.add(k);
    counts.set(e.listing_id, (counts.get(e.listing_id) ?? 0) + 1);
  }
  views = { at: Date.now(), counts };
  return counts;
}

/**
 * David lists big runs of the same sets (Base Set, Jungle, Fossil...) in one go, and he doesn't
 * want a wall of them at the top of Newest. Every card he published since MIX_SINCE gets a
 * sortAt borrowed from a pseudo-random card not in the mix, so Newest scatters them through the
 * whole list, and they stay scattered after the first day (otherwise yesterday's run pops back
 * to the top). The spot comes from a hash of the card id: it stays put between page loads.
 * listedAt (the New badge, price drops, everything else) keeps the real date.
 * To undo: set MIX_SINCE to null and only the last MIX_HOURS are mixed (the 2027-01-02 behaviour),
 * or set MIX_HOURS to 0 as well to turn mixing off.
 */
const MIX_SINCE: string | null = '2027-01-01T02:55:00Z'; // start of the first batch David asked to mix
const MIX_HOURS = 24;
const MIX_LISTER = 'David'; // partners.name

function hash01(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0) / 4294967296;
}

async function mixFreshBatch(rows: { id: string; created_by: string | null; published_at: string | null }[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const { data: who } = await db.from('partners').select('id').eq('name', MIX_LISTER);
  const lister = new Set((who ?? []).map((p) => p.id));
  if (!lister.size) return out;
  const cutoff = Math.min(Date.now() - MIX_HOURS * 3600e3, MIX_SINCE ? new Date(MIX_SINCE).getTime() : Infinity);
  const isFresh = (r: { created_by: string | null; published_at: string | null }) =>
    !!r.created_by && lister.has(r.created_by) && !!r.published_at && new Date(r.published_at).getTime() > cutoff;
  const fresh = rows.filter(isFresh);
  const rest = rows.filter((r) => r.published_at && !isFresh(r));  // newest first, like rows
  if (!fresh.length || !rest.length) return out;
  for (const r of fresh) out.set(r.id, rest[Math.floor(hash01(r.id) * rest.length)].published_at!);
  return out;
}

let merch: { at: number; products: ShopProduct[] } | null = null;
type Shipping = { envelope: number; package: number; envelopeUnder: number; offers: boolean; offerMinPercent: number; maxCards: number };
type SaleInfo = { name: string; percent: number; all: boolean; endsAt: string } | null;
let cards: { at: number; cards: ShopCard[]; paused: boolean; shipping: Shipping | null; sale: SaleInfo } | null = null;

async function loadCards(): Promise<{ cards: ShopCard[]; paused: boolean; shipping: Shipping | null; sale: SaleInfo }> {
  const s = await loadSettings().catch(() => null);
  const shipping = s ? { envelope: s.envelope_cents, package: s.package_cents, envelopeUnder: s.envelope_under_cents, offers: s.offers_enabled, offerMinPercent: s.offer_min_percent, maxCards: s.envelope_max_cards } : null;
  const { data: running, error: se } = await db.from('shows').select('id').is('ended_at', null).limit(1);
  if (se) throw se;
  if (running?.length) return { cards: [], paused: true, shipping, sale: null };
  const sale = await activeSale();

  const { data, error } = await db
    .from('shop_listings')
    .select('id, inventory_no, title, set_name, card_number, variant, category, ebay_condition, grader, grade, shipping, price, quantity, description, photos, published_at, created_by')
    .eq('status', 'live')
    .gt('quantity', 0)
    .order('published_at', { ascending: false })
    .limit(1000);
  if (error) throw error;

  // Cards in someone's checkout right now aren't available to anyone else.
  const ids = (data ?? []).map((l) => l.id);
  const held = new Map<string, number>();
  if (ids.length) {
    const { data: holds, error: he } = await db
      .from('shop_holds')
      .select('listing_id, qty')
      // Read every live hold (only a handful) rather than filtering by id: a
      // list of 400+ ids made the request URL too long and the shop went blank.
      .gt('expires_at', new Date().toISOString());
    if (he) throw he;
    for (const h of holds ?? []) held.set(h.listing_id, (held.get(h.listing_id) ?? 0) + h.qty);
  }

  const viewCounts = await loadViews().catch((e) => { console.error('views', e); return views?.counts ?? new Map<string, number>(); });
  const mixed = await mixFreshBatch(data ?? []).catch((e) => { console.error('mix', e); return new Map<string, string>(); });

  const url = (name: string) => db.storage.from('shop-photos').getPublicUrl(name).data.publicUrl;
  return {
    paused: false,
    shipping,
    sale: sale ? { name: sale.name, percent: sale.percent, all: sale.all, endsAt: sale.ends_at } : null,
    cards: (data ?? []).filter((l) => l.quantity - (held.get(l.id) ?? 0) > 0).map((l) => ({
      id: l.id,
      stock: l.inventory_no ?? null,
      title: l.title,
      set: l.set_name,
      number: l.card_number,
      variant: l.variant,
      category: l.category,
      ...(conditionOf(l) ? { condition: conditionOf(l)! } : {}),
      shipping: l.shipping ?? 'auto',
      price: salePrice(sale, l.id, Math.round(Number(l.price) * 100)),
      ...(onSale(sale, l.id) ? { listPrice: Math.round(Number(l.price) * 100) } : {}),
      quantity: l.quantity - (held.get(l.id) ?? 0),
      description: l.description,
      photos: (l.photos as string[]).map((p) => ({ grid: url(p.replace(/\.jpg$/, '_m.jpg')), full: url(p) })),
      listedAt: l.published_at,
      ...(mixed.has(l.id) ? { sortAt: mixed.get(l.id) } : {}),
      ...(viewCounts.get(l.id) ? { views: viewCounts.get(l.id) } : {}),
    })),
  };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders(req) });
  if (req.method !== 'GET') return json(req, { error: 'Method not allowed' }, 405);

  // Merch and cards load independently: one failing doesn't hide the other.
  const [m, c] = await Promise.allSettled([
    !merch || Date.now() - merch.at > MERCH_CACHE_MS
      ? loadCatalog().then((products) => (merch = { at: Date.now(), products }))
      : Promise.resolve(merch),
    !cards || Date.now() - cards.at > CARDS_CACHE_MS
      ? loadCards().then((r) => (cards = { at: Date.now(), ...r }))
      : Promise.resolve(cards),
  ]);
  if (m.status === 'rejected') console.error('merch', m.reason);
  if (c.status === 'rejected') console.error('cards', c.reason);
  if (m.status === 'rejected' && c.status === 'rejected') {
    return json(req, { error: 'Could not load products' }, 502);
  }

  return json(
    req,
    {
      products: m.status === 'fulfilled' ? m.value.products : merch?.products ?? [],
      cards: c.status === 'fulfilled' ? c.value.cards : cards?.cards ?? [],
      cardsPaused: c.status === 'fulfilled' ? c.value.paused : cards?.paused ?? false,
      shipping: c.status === 'fulfilled' ? c.value.shipping : cards?.shipping ?? null,
      sale: c.status === 'fulfilled' ? c.value.sale : cards?.sale ?? null,
      merchError: m.status === 'rejected',
      cardsError: c.status === 'rejected',
    },
    200,
    { 'Cache-Control': 'public, max-age=15' },
  );
});
