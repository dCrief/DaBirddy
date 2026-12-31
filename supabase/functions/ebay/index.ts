/**
 * /ebay — lists shop cards on David's eBay account and keeps both sides in step.
 *
 * A listing with `ebay` on (Partner Ledger listing editor) is listed on eBay through the Inventory API
 * under its SKU (the inventory #, else the first 8 characters of the listing id). Any change that
 * matters to eBay marks the listing ebay_dirty and a database trigger posts { action: 'sync', id }
 * here; selling out, taking it off the site or turning eBay off ends the eBay listing. Every 5
 * minutes pg_cron posts { action: 'tick' }: dirty listings are retried and new eBay orders are pulled
 * in, taking the cards off the shop and logging the sale in the ledger for the payout partner.
 * Each order keeps the buyer's ship-to address and ship-by date for the ledger's "Sold on eBay" list
 * (Shop tab), and the tick re-checks unshipped orders so one shipped on eBay itself shows as shipped.
 * The tick also pulls open Best Offers into shop_offers (source 'ebay') and buyer messages into
 * ebay_messages; answering either in the ledger fires a database trigger that posts
 * { action: 'offer_respond' | 'message_reply', id } here to send it to eBay (Trading API). An offer
 * answer carries the note typed with it (shop_offers.seller_message) as eBay's seller response.
 * An offer still unanswered two hours before eBay expires it gets one reminder push (expiry_reminded_at).
 * Photos go both ways: a buyer's attached photos are kept on the message (ebay_messages.media), and
 * photos added to a reply in the ledger (reply_media, public shop-photos URLs) are put on eBay's
 * picture servers (Media API) and sent with it.
 * A label bought for an eBay sale (deal-label: TCG Tracking envelope or Shippo package) puts its
 * tracking number on the order, but nothing goes to eBay yet: making a label or a PDF never marks a
 * sale shipped. Only when a partner taps Shipped in the ledger (shipped_at set) does a trigger post
 * { action: 'fulfill', id: order_id } here to send the tracking number and carrier to eBay, which
 * marks the order shipped there. The tick retries any shipped ones that didn't go through.
 * After the sale the tick also leaves positive feedback for the buyer once eBay shows the order paid,
 * and sends a thank-you message through eBay once the package is delivered (eBay's delivery scan or
 * TCG Tracking; 7 days after shipping when neither shows one). Both can be turned off, and their
 * text edited, in the ledger's eBay settings. Neither offers anything for feedback (eBay policy).
 *
 * Callers:
 *   x-hub-token (vault shop_sync_token): { action: 'sync' | 'offer_respond' | 'message_reply' | 'fulfill', id } | { action: 'tick' }
 *                                        | { action: 'messages', days } (re-read messages, filling in photos)
 *   Signed-in partner (ledger):          { action: 'status' | 'connect' | 'settings' | 'list_all' | 'sync' | 'disconnect', ... }
 *   eBay, GET ?code=&state=              OAuth consent came back (the RuName's "auth accepted" URL)
 *   eBay, GET ?challenge_code=           marketplace account deletion endpoint check
 *   eBay, POST (X-EBAY-SIGNATURE)        marketplace account deletion notice (signature checked)
 *
 * Secrets: EBAY_CLIENT_ID, EBAY_CLIENT_SECRET, EBAY_RUNAME, EBAY_VERIFICATION_TOKEN (32-80 chars,
 * also typed into eBay's deletion notification settings), optional EBAY_ENV=sandbox.
 * Deploy with --no-verify-jwt (eBay calls it without a Supabase token).
 */

import { createClient } from 'npm:@supabase/supabase-js@2';
import { XMLParser } from 'npm:fast-xml-parser@4.5.0';
import { p256 } from 'npm:@noble/curves@1.4.0/p256';
import { db, loadSettings } from '../_shared/cards.ts';
import { isTcgNumber, letterTracking } from '../_shared/postage.ts';
import { money, notifyLedger } from '../_shared/push.ts';
import { logRefund, recordReturns, type ReturnLine } from '../_shared/returns.ts';

const SANDBOX = Deno.env.get('EBAY_ENV') === 'sandbox';
const API = SANDBOX ? 'https://api.sandbox.ebay.com' : 'https://api.ebay.com';
const AUTH = SANDBOX ? 'https://auth.sandbox.ebay.com' : 'https://auth.ebay.com';
const ITEM_URL = SANDBOX ? 'https://sandbox.ebay.com/itm/' : 'https://www.ebay.com/itm/';
const CLIENT_ID = Deno.env.get('EBAY_CLIENT_ID') ?? '';
const CLIENT_SECRET = Deno.env.get('EBAY_CLIENT_SECRET') ?? '';
const RUNAME = Deno.env.get('EBAY_RUNAME') ?? '';
const VERIFY_TOKEN = Deno.env.get('EBAY_VERIFICATION_TOKEN') ?? '';
const ENDPOINT = `${Deno.env.get('SUPABASE_URL')}/functions/v1/ebay`;
const LEDGER_URL = 'https://partner-ledger-rosy.vercel.app';
const PHOTO_BASE = `${Deno.env.get('SUPABASE_URL')}/storage/v1/object/public/shop-photos/`;
const SCOPES = [
  'https://api.ebay.com/oauth/api_scope',
  'https://api.ebay.com/oauth/api_scope/sell.inventory',
  'https://api.ebay.com/oauth/api_scope/sell.account',
  'https://api.ebay.com/oauth/api_scope/sell.fulfillment',
].join(' ');
// Starting a new eBay message to any buyer (ebay-message function), asked for only when a partner
// taps "Allow messages" in Shop settings: if eBay hasn't granted it to the app, only that sign-in
// fails and the connection already in place keeps working.
const MESSAGE_SCOPE = 'https://api.ebay.com/oauth/api_scope/commerce.message';
const MARKETPLACE = 'EBAY_US';
const CATEGORY_SINGLES = '183454'; // Collectible Card Games > CCG Individual Cards
// Ungraded card condition (condition descriptor 40001). CCG singles (183454) take the "played" ids;
// 400011-400013 are only valid in the sports/non-sport card categories.
const CONDITION: Record<string, { id: string; label: string }> = {
  nm: { id: '400010', label: 'Near Mint or Better' },
  ex: { id: '400015', label: 'Lightly Played (Excellent)' },
  vg: { id: '400016', label: 'Moderately Played (Very Good)' },
  poor: { id: '400017', label: 'Heavily Played (Poor)' },
};

// ---- Graded cards (condition "Graded": eBay id 2750, LIKE_NEW in the Inventory API) ----
// Descriptors: 27501 Professional Grader and 27502 Grade (both required), 27503 Certification Number
// (free text, max 20, sent as additionalInfo). The ledger keeps the same lists in src/lib/graded.ts.
// Professional graders eBay takes for graded cards (condition descriptor 27501), most common first.
// From eBay's item condition policy for category 183454 (Sell Metadata API, 2026-12-16).
const GRADERS: [code: string, ebayId: string, name: string][] = [
  ['PSA', '275010', 'Professional Sports Authenticator (PSA)'],
  ['CGC', '275015', 'Certified Guaranty Company (CGC)'],
  ['BGS', '275013', 'Beckett Grading Services (BGS)'],
  ['SGC', '275016', 'Sportscard Guaranty Corporation (SGC)'],
  ['TAG', '2750115', 'Technical Authentication & Grading (TAG)'],
  ['ACE', '2750119', 'Ace Grading (Ace)'],
  ['AGS', '2750124', 'Automated Grading Systems (AGS)'],
  ['ARK', '2750122', 'ARK Grading (ARK)'],
  ['Arena Club', '2750128', 'Arena Club'],
  ['AiGrading', '2750129', 'AiGrading'],
  ['BCCG', '275011', 'Beckett Collectors Club Grading (BCCG)'],
  ['BVG', '275012', 'Beckett Vintage Grading (BVG)'],
  ['CGA', '2750120', 'Card Grading Australia (CGA)'],
  ['DSG', '2750125', 'Diamond Service Grading (DSG)'],
  ['GMA', '275018', 'Gem Mint Authentication (GMA)'],
  ['GRAAD', '2750127', 'GRAAD'],
  ['GSG', '2750112', 'Gold Standard Grading (GSG)'],
  ['HGA', '275019', 'Hybrid Grading Approach (HGA)'],
  ['ISA', '2750110', 'International Sports Authentication (ISA)'],
  ['KSA', '275017', 'K Sportscard Authentication (KSA)'],
  ['Majesty', '2750126', 'Majesty Grading Company'],
  ['MNT', '2750114', 'MNT Grading (MNT)'],
  ['PCA', '2750111', 'Professional Card Authenticator (PCA)'],
  ['PCG', '2750118', 'Premier Card Grading (PCG)'],
  ['PGS', '2750113', 'Platin Grading Service (PGS)'],
  ['Rare Edition', '2750116', 'Rare Edition (Rare)'],
  ['RCG', '2750117', 'Revolution Card Grading (RCG)'],
  ['TCG', '2750121', 'Trading Card Grading (TCG)'],
  ['Other', '2750123', 'Other'],
]
// Grades (descriptor 27502) and the graders eBay allows each with (null = every grader).
const GRADES: [grade: string, ebayId: string, graders: { only: string[] } | { not: string[] } | null][] = [
  ['10', '275020', null],
  ['9.5', '275021', { not: ['PSA', 'TAG', 'ACE', 'GMA', 'ISA', 'Majesty', 'PCA', 'TCG'] }],
  ['9', '275022', null],
  ['8.5', '275023', { not: ['ACE', 'Majesty', 'PCA', 'TCG'] }],
  ['8', '275024', null],
  ['7.5', '275025', { not: ['ACE', 'Majesty', 'PCA', 'PCG', 'TCG'] }],
  ['7', '275026', null],
  ['6.5', '275027', { not: ['ACE', 'CGA', 'Majesty', 'PCA', 'PCG', 'TCG'] }],
  ['6', '275028', null],
  ['5.5', '275029', { not: ['ACE', 'CGA', 'GRAAD', 'KSA', 'Majesty', 'PCA', 'PCG', 'PGS', 'TCG'] }],
  ['5', '2750210', null],
  ['4.5', '2750211', { not: ['ACE', 'CGA', 'GRAAD', 'KSA', 'Majesty', 'PCA', 'PCG', 'PGS', 'TCG'] }],
  ['4', '2750212', { not: ['PCG'] }],
  ['3.5', '2750213', { not: ['ACE', 'CGA', 'GRAAD', 'KSA', 'Majesty', 'PCA', 'PCG', 'PGS', 'TCG'] }],
  ['3', '2750214', { not: ['PCG'] }],
  ['2.5', '2750215', { not: ['ACE', 'CGA', 'GRAAD', 'KSA', 'Majesty', 'PCA', 'PCG', 'PGS', 'TCG'] }],
  ['2', '2750216', { not: ['PCG'] }],
  ['1.5', '2750217', { not: ['ACE', 'CGA', 'GRAAD', 'KSA', 'Majesty', 'PCA', 'PCG', 'PGS', 'TCG'] }],
  ['1', '2750218', { not: ['PCG'] }],
  ['Authentic', '2750219', { not: ['TAG', 'ACE', 'ARK', 'BCCG', 'CGA', 'GSG', 'HGA', 'MNT', 'PCG', 'PGS', 'Rare Edition', 'RCG', 'TCG', 'Other'] }],
  ['Authentic Altered', '2750220', { only: ['PSA', 'BVG', 'BGS', 'CGC', 'ISA', 'AGS', 'DSG', 'GRAAD', 'AiGrading'] }],
  ['Authentic - Trimmed', '2750221', { only: ['KSA', 'DSG', 'AiGrading'] }],
  ['Authentic - Colored', '2750222', { only: ['KSA', 'AiGrading'] }],
  ['Sample', '2750223', { only: ['CGC'] }],
]

const graderRow = (code: string | null) => GRADERS.find(([c]) => c === code) ?? null;
function gradeOk(grade: string | null, grader: string | null): boolean {
  const row = GRADES.find(([g]) => g === grade);
  if (!row || !graderRow(grader)) return false;
  const rule = row[2];
  return !rule || ('only' in rule ? rule.only.includes(grader!) : !rule.not.includes(grader!));
}
/** "PSA 10"; just the grade for an "Other" grader. */
const gradeLabel = (l: Listing) => (l.grade ? (l.grader && l.grader !== 'Other' ? `${l.grader} ${l.grade}` : l.grade) : '');
const isGraded = (l: Listing) => l.category === 'graded';
const SWIRL_TAG = '💫SWIRL💫';
/** The card's name without the grade the ledger saves at its end ("Charizard PSA 10" -> "Charizard"). */
function bareName(l: Listing): string {
  const label = isGraded(l) ? gradeLabel(l) : '';
  if (!label) return l.title;
  const swirl = l.title.trimEnd().endsWith(SWIRL_TAG);
  const name = (swirl ? l.title.trimEnd().slice(0, -SWIRL_TAG.length) : l.title).trim();
  const low = name.toLowerCase(), want = label.toLowerCase();
  const bare = low.endsWith(' ' + want) ? name.slice(0, -want.length).trim() : name;
  return swirl ? `${bare} ${SWIRL_TAG}` : bare;
}

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
const configured = () => !!(CLIENT_ID && CLIENT_SECRET && RUNAME);

type Account = {
  ebay_user: string | null;
  refresh_token: string | null;
  refresh_expires_at: string | null;
  access_token: string | null;
  access_expires_at: string | null;
  oauth_state: string | null;
  envelope_policy_id: string | null;
  package_policy_id: string | null;
  payment_policy_id: string | null;
  return_policy_id: string | null;
  location_key: string | null;
  markup_percent: number;
  list_by_default: boolean;
  default_condition: string;
  orders_checked_at: string | null;
  messages_checked_at: string | null;
  connected_at: string | null;
  thanks_enabled: boolean;
  thanks_message: string;
  feedback_enabled: boolean;
  feedback_comment: string;
  followups_since: string;
  scopes: string | null;
};

type Listing = {
  id: string;
  title: string;
  set_name: string | null;
  card_number: string | null;
  variant: string | null;
  category: string;
  shipping: string | null;
  price: number;
  quantity: number;
  description: string | null;
  photos: string[] | null;
  status: string;
  inventory_no: string | null;
  owner_id: string | null;
  ebay: boolean;
  ebay_condition: string | null;
  grader: string | null;
  grade: string | null;
  cert_number: string | null;
  ebay_sku: string | null;
  ebay_offer_id: string | null;
  ebay_listing_id: string | null;
  ebay_state: string | null;
};

async function account(): Promise<Account> {
  const { data, error } = await db.from('ebay_account').select('*').eq('id', 1).single();
  if (error) throw error;
  return data as Account;
}
const saveAccount = (fields: Partial<Account>) => db.from('ebay_account').update(fields).eq('id', 1);

// ---- OAuth ----

async function tokenCall(params: Record<string, string>) {
  const r = await fetch(`${API}/identity/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: 'Basic ' + btoa(`${CLIENT_ID}:${CLIENT_SECRET}`),
    },
    body: new URLSearchParams(params),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`eBay sign-in failed: ${body.error_description ?? body.error ?? r.status}`);
  return body as { access_token: string; expires_in: number; refresh_token?: string; refresh_token_expires_in?: number };
}

const later = (s: number) => new Date(Date.now() + s * 1000).toISOString();

async function accessToken(a?: Account): Promise<string> {
  a ??= await account();
  if (!a.refresh_token) throw new Error('eBay isn’t connected');
  if (a.access_token && a.access_expires_at && Date.parse(a.access_expires_at) > Date.now() + 120_000) return a.access_token;
  // No scope: the new token carries everything the account was connected with (a scope it wasn't
  // connected with would fail the refresh).
  const t = await tokenCall({ grant_type: 'refresh_token', refresh_token: a.refresh_token });
  await saveAccount({ access_token: t.access_token, access_expires_at: later(t.expires_in) });
  a.access_token = t.access_token;
  return t.access_token;
}

/** Call the eBay REST API. Returns the parsed body (null for 204); throws with eBay's message. */
async function ebay(method: string, path: string, body?: unknown, ok: number[] = []): Promise<any> {
  const token = await accessToken();
  const r = await fetch(API + path, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Content-Language': 'en-US',
      'Accept-Language': 'en-US',
      'X-EBAY-C-MARKETPLACE-ID': MARKETPLACE,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  const parsed = text ? (() => { try { return JSON.parse(text); } catch { return text; } })() : null;
  if (!r.ok && !ok.includes(r.status)) {
    const errs = (parsed?.errors ?? []) as { errorId?: number; message?: string; longMessage?: string }[];
    const msg = errs.map((e) => e.longMessage || e.message).filter(Boolean).join(' ') || `${r.status}`;
    const err = new Error(`eBay: ${msg}`) as Error & { status: number; ids: number[] };
    err.status = r.status;
    err.ids = errs.map((e) => e.errorId ?? 0);
    throw err;
  }
  return parsed;
}

// ---- Account setup: business policies and the ship-from location ----

type Policy = { id: string; name: string };

async function policies(): Promise<{ shipping: Policy[]; payment: Policy[]; returns: Policy[] }> {
  const get = async (kind: string, key: string, idKey: string) => {
    const r = await ebay('GET', `/sell/account/v1/${kind}?marketplace_id=${MARKETPLACE}`);
    return ((r?.[key] ?? []) as Record<string, string>[]).map((p) => ({ id: p[idKey], name: p.name }));
  };
  try {
    const [shipping, payment, returns] = await Promise.all([
      get('fulfillment_policy', 'fulfillmentPolicies', 'fulfillmentPolicyId'),
      get('payment_policy', 'paymentPolicies', 'paymentPolicyId'),
      get('return_policy', 'returnPolicies', 'returnPolicyId'),
    ]);
    return { shipping, payment, returns };
  } catch (err) {
    // Not opted in to business policies yet: opt in (eBay can take a little while to switch it on).
    if ((err as { ids?: number[] }).ids?.includes(20403)) {
      await ebay('POST', '/sell/account/v1/program/opt_in', { programType: 'SELLING_POLICY_MANAGEMENT' }, [409]).catch(() => null);
      return { shipping: [], payment: [], returns: [] };
    }
    throw err;
  }
}

/** Pick policies that aren't chosen yet: the only one, or one named like envelope / package. */
async function fillPolicies(a: Account) {
  const p = await policies();
  const named = (re: RegExp) => p.shipping.find((x) => re.test(x.name))?.id;
  const fields: Partial<Account> = {};
  if (!a.envelope_policy_id && p.shipping.length) fields.envelope_policy_id = named(/envelope|letter|card/i) ?? p.shipping[0].id;
  if (!a.package_policy_id && p.shipping.length) fields.package_policy_id = named(/package|box|ground|priority/i) ?? fields.envelope_policy_id ?? a.envelope_policy_id ?? p.shipping[0].id;
  if (!a.payment_policy_id && p.payment.length) fields.payment_policy_id = p.payment[0].id;
  if (!a.return_policy_id && p.returns.length) fields.return_policy_id = p.returns[0].id;
  if (Object.keys(fields).length) await saveAccount(fields);
  return p;
}

/** The ship-from location eBay needs on every offer, from the shop's return address. */
async function ensureLocation(a: Account): Promise<string> {
  if (a.location_key) return a.location_key;
  const s = await loadSettings();
  if (!s.from_zip || !s.from_city || !s.from_state) throw new Error('Add the return address in Shop settings first (eBay needs a ship-from city, state and ZIP)');
  const key = 'dabirddy';
  await ebay('POST', `/sell/inventory/v1/location/${key}`, {
    location: { address: { city: s.from_city, stateOrProvince: s.from_state, postalCode: s.from_zip, country: 'US' } },
    locationTypes: ['WAREHOUSE'],
    name: 'DaBirddy',
    merchantLocationStatus: 'ENABLED',
  }, [409]);
  await saveAccount({ location_key: key });
  a.location_key = key;
  return key;
}

// ---- Listing a card ----

const skuFor = (l: Listing) => l.ebay_sku ?? (l.inventory_no || l.id.slice(0, 8)).toUpperCase();

/** "Charizard #4/102 Base Set 1st Edition Pokemon Card"; a graded card leads with its grade ("PSA 10 Charizard ..."), as buyers search. */
function ebayTitle(l: Listing): string {
  const num = l.card_number ? (/^[0-9]/.test(l.card_number) ? `#${l.card_number}` : l.card_number) : null;
  const grade = isGraded(l) ? gradeLabel(l) || null : null;
  const name = bareName(l);
  const full = [grade, name, num, l.set_name, l.variant, 'Pokemon Card'].filter(Boolean).join(' ');
  if (full.length <= 80) return full;
  const short = [grade, name, num, l.set_name, l.variant].filter(Boolean).join(' ');
  return short.length <= 80 ? short : short.slice(0, 80);
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

// What each condition means, shown in the description.
const CONDITION_NOTE: Record<string, string> = {
  nm: 'Clean card with little to no wear.',
  ex: 'Light edge or corner wear and minor surface scuffs. No major flaws.',
  vg: 'Noticeable edge and corner wear, scuffs or light creasing.',
  poor: 'Heavy wear, creases or other major flaws.',
};

/**
 * The listing description: DaBirddy header, the card's details and condition, packaging, handling,
 * returns, and a link to the rest of our eBay listings. No outside links or web addresses (eBay rule).
 */
/** Card, set, number, printing and condition (or grader, grade and cert # for a slab). */
function detailRows(l: Listing): string {
  const cond = isGraded(l)
    ? [['Grader', graderRow(l.grader)?.[2]], ['Grade', l.grade], ['Cert number', l.cert_number]]
    : [['Condition', CONDITION[l.ebay_condition ?? '']?.label]];
  return [['Card', bareName(l)], ['Set', l.set_name], ['Number', l.card_number], ['Printing', l.variant], ...cond]
    .filter(([, v]) => v)
    .map(([k, v]) => `<li><b>${k}:</b> ${esc(v!)}</li>`)
    .join('');
}

/** The description's heading: the name, after the grade for a slab ("PSA 10 Charizard"). */
const headline = (l: Listing) => (isGraded(l) && gradeLabel(l) ? `${gradeLabel(l)} ${bareName(l)}` : l.title);

function ebayDescription(l: Listing, seller?: string | null): string {
  const cond = CONDITION[l.ebay_condition ?? ''];
  const rows = detailRows(l);
  const note = isGraded(l)
    ? `<p><b>Professionally graded${l.grader && l.grader !== 'Other' ? ` by ${esc(l.grader)}` : ''}.</b> The slab in the photos is the one you will receive${l.cert_number ? `; its cert number (${esc(l.cert_number)}) can be checked with the grader` : ''}.</p>`
    : l.ebay_condition && CONDITION_NOTE[l.ebay_condition] ? `<p><b>${esc(cond!.label)}:</b> ${CONDITION_NOTE[l.ebay_condition]}</p>` : '';
  const extra = l.description ? `<p>${esc(l.description).replace(/\n/g, '<br>')}</p>` : '';
  const more = seller
    ? `<p><a href="https://www.ebay.com/sch/i.html?_ssn=${encodeURIComponent(seller)}">See our other cards on eBay</a>. New cards added every week.</p>`
    : '<p>See our other listings. New cards added every week.</p>';
  const h3 = 'style="margin:18px 0 6px;font-size:16px"';
  const packing = isGraded(l)
    ? `<li><b>Graded slab:</b> ships in a padded package with tracking.</li>`
    : `<li><b>Tracked envelope:</b> card in a sleeve, inside a semi-rigid card holder.</li>`
      + `<li><b>Ground Advantage:</b> card in a sleeve and toploader, reinforced with extra toploaders, sealed in a team bag, inside a bubble mailer.</li>`;
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#222;max-width:800px">`
    + `<p style="margin:0 0 4px;font-size:13px;letter-spacing:2px;color:#e8455f"><b>DABIRDDY GAMING</b></p>`
    + `<p style="margin:0 0 12px;color:#555">Pokémon singles from a card show vendor. Every card photographed, packed with care.</p>`
    + `<h2 style="margin:0 0 8px">${esc(headline(l))}</h2><ul>${rows}</ul>${note}${extra}`
    + `<p><b>The photos are of the exact card you will receive.</b></p>`
    + `<h3 ${h3}>Shipping &amp; packaging</h3><ul>${packing}`
    + `<li>Ships within 2 business days.</li>`
    + `<li>Buying more than one card? Ask us about combined shipping.</li></ul>`
    + `<h3 ${h3}>Returns</h3><p>30-day returns. Cards must come back in the same condition and packaging they were sent in.</p>`
    + `<h3 ${h3}>More from DaBirddy</h3>${more}`
    + `<p style="color:#555">Thanks for supporting a small shop!</p></div>`;
}

/** Plain version for the inventory item (eBay caps it at 4000 characters; the listing shows the full one above). */
function itemDescription(l: Listing): string {
  return `<h2>${esc(headline(l))}</h2><ul>${detailRows(l)}</ul><p>Photos are of the actual card you will receive.</p>`.slice(0, 4000);
}

/** Envelope or package: the listing's own choice, else the shop's rule for a single item. */
async function shipsIn(l: Listing): Promise<'envelope' | 'package'> {
  if (l.shipping === 'envelope' || l.shipping === 'package') return l.shipping;
  if (l.category === 'sealed' || l.category === 'graded') return 'package';
  const s = await loadSettings();
  return Math.round(l.price * 100) < s.envelope_under_cents ? 'envelope' : 'package';
}

/**
 * eBay price in cents: shop price plus the markup. Cards listed or repriced since Dec 15, 2026
 * (ebay_round_half) are rounded up to the next .50 or .00; older ones keep their exact price.
 */
function ebayCents(l: { price: number; ebay_round_half?: boolean }, a: Account): number {
  const exact = Math.round(l.price * (100 + Number(a.markup_percent || 0)));
  return l.ebay_round_half ? Math.ceil(exact / 50) * 50 : exact;
}

/** Why this listing can't go on eBay yet, or null. */
function blocker(l: Listing, a: Account): string | null {
  if (l.category !== 'single' && !isGraded(l)) return 'Only single and graded cards can go on eBay';
  if (isGraded(l)) {
    if (!graderRow(l.grader) || !l.grade) return 'Pick the grading company and grade for eBay';
    if (!gradeOk(l.grade, l.grader)) return `eBay doesn’t take a ${l.grader} grade of ${l.grade}`;
  } else if (!l.ebay_condition || !CONDITION[l.ebay_condition]) return 'Pick the card’s condition for eBay';
  if (!photosOf(l).length) return 'Add a photo';
  if (!a.envelope_policy_id || !a.package_policy_id || !a.payment_policy_id || !a.return_policy_id) return 'Pick the eBay shipping, payment and return policies in Shop settings';
  return null;
}

const photosOf = (l: Listing) => (l.photos ?? []).filter((p) => /\.jpe?g$/i.test(p) && !/_(m|p|t)\.jpg$/i.test(p)).slice(0, 24).map((p) => PHOTO_BASE + p);
// The DaBirddy banner (logo, site, socials) goes last on every eBay listing. It's served from
// dabirddy.com; bump the ?v= when the image changes so eBay fetches the new one.
const EBAY_BANNER = 'https://dabirddy.com/ebay-banner.jpg?v=3';
const ebayImages = (l: Listing) => [...photosOf(l).slice(0, 23), EBAY_BANNER];

type Offer = { offerId: string; status: string; listing?: { listingId?: string } };

async function findOffer(sku: string): Promise<Offer | null> {
  const r = await ebay('GET', `/sell/inventory/v1/offer?sku=${encodeURIComponent(sku)}&marketplace_id=${MARKETPLACE}`, undefined, [404]);
  return (r?.offers ?? [])[0] ?? null;
}

async function endOffer(offerId: string) {
  // Already ended or never published: nothing to do.
  await ebay('POST', `/sell/inventory/v1/offer/${offerId}/withdraw`, {}, [400, 404, 409]);
}

/** Bring one listing's eBay side in line with the shop. Never throws: errors are saved on the listing. */
async function syncListing(id: string, a?: Account): Promise<{ ok: boolean; state: string | null; error?: string }> {
  const { data } = await db.from('shop_listings').select('*').eq('id', id).maybeSingle();
  const l = data as Listing | null;
  if (!l) return { ok: false, state: null, error: 'No such listing' };
  // Claim this round of changes; a change made while we work sets the flag again.
  await db.from('shop_listings').update({ ebay_dirty: false }).eq('id', id);
  try {
    a ??= await account();
    if (!a.refresh_token) throw new Error('eBay isn’t connected yet (Shop settings → eBay)');
    const sku = skuFor(l);
    const wanted = l.ebay && l.status === 'live' && l.quantity > 0;

    if (!wanted) {
      const offerId = l.ebay_offer_id ?? (l.ebay_sku ? (await findOffer(sku))?.offerId : null);
      if (offerId && l.ebay_state === 'listed') await endOffer(offerId);
      await db.from('shop_listings').update({
        ebay_state: offerId ? 'ended' : null, ebay_error: null, ebay_synced_at: new Date().toISOString(), ebay_offer_id: offerId ?? null,
      }).eq('id', id);
      return { ok: true, state: offerId ? 'ended' : null };
    }

    const why = blocker(l, a);
    if (why) throw new Error(why);
    const location = await ensureLocation(a);
    const graded = isGraded(l);

    const aspects: Record<string, string[]> = {
      Game: ['Pokémon TCG'],
      'Card Name': [bareName(l).slice(0, 65)],
      Graded: [graded ? 'Yes' : 'No'],
      Language: [/japanese/i.test(`${l.set_name} ${l.variant} ${l.title}`) ? 'Japanese' : 'English'],
      Manufacturer: ['The Pokémon Company'],
    };
    if (l.set_name) aspects.Set = [l.set_name.slice(0, 65)];
    if (l.card_number) aspects['Card Number'] = [l.card_number.slice(0, 65)];

    await ebay('PUT', `/sell/inventory/v1/inventory_item/${encodeURIComponent(sku)}`, {
      availability: { shipToLocationAvailability: { quantity: l.quantity } },
      // Trading card categories: LIKE_NEW is eBay's "Graded" (2750), USED_VERY_GOOD its "Ungraded" (4000).
      ...(graded
        ? {
          condition: 'LIKE_NEW',
          conditionDescriptors: [
            { name: '27501', values: [graderRow(l.grader)![1]] },
            { name: '27502', values: [GRADES.find(([g]) => g === l.grade)![1]] },
            ...(l.cert_number ? [{ name: '27503', additionalInfo: l.cert_number.slice(0, 20) }] : []),
          ],
        }
        : { condition: 'USED_VERY_GOOD', conditionDescriptors: [{ name: '40001', values: [CONDITION[l.ebay_condition!].id] }] }),
      product: { title: ebayTitle(l), description: itemDescription(l), aspects, imageUrls: ebayImages(l) },
    });

    const price = ebayCents(l, a) / 100;
    const offer = {
      sku,
      marketplaceId: MARKETPLACE,
      format: 'FIXED_PRICE',
      availableQuantity: l.quantity,
      categoryId: CATEGORY_SINGLES,
      listingDescription: ebayDescription(l, a.ebay_user),
      listingDuration: 'GTC',
      merchantLocationKey: location,
      pricingSummary: { price: { value: price.toFixed(2), currency: 'USD' } },
      listingPolicies: {
        fulfillmentPolicyId: (await shipsIn(l)) === 'envelope' ? a.envelope_policy_id : a.package_policy_id,
        paymentPolicyId: a.payment_policy_id,
        returnPolicyId: a.return_policy_id,
        bestOfferTerms: await bestOfferTerms(price),
      },
    };

    // The saved offer (null if it was deleted on eBay), else one already made for this SKU.
    let found: Offer | null = l.ebay_offer_id ? await ebay('GET', `/sell/inventory/v1/offer/${l.ebay_offer_id}`, undefined, [404]) : null;
    if (!found?.offerId) found = await findOffer(sku);
    if (found) {
      // On a published offer this also updates the live eBay listing.
      await ebay('PUT', `/sell/inventory/v1/offer/${found.offerId}`, offer);
    } else {
      try {
        found = { offerId: (await ebay('POST', '/sell/inventory/v1/offer', offer)).offerId, status: 'UNPUBLISHED' };
      } catch (err) {
        // Made by another run a moment ago.
        found = await findOffer(sku);
        if (!found) throw err;
      }
    }
    const offerId = found!.offerId;
    await db.from('shop_listings').update({ ebay_sku: sku, ebay_offer_id: offerId }).eq('id', id);

    // New, or ended earlier (withdrawn): put it up. An ended one comes back as a new eBay listing.
    let listingId = found!.listing?.listingId ?? l.ebay_listing_id;
    if (found!.status !== 'PUBLISHED') listingId = (await ebay('POST', `/sell/inventory/v1/offer/${offerId}/publish`, {}))?.listingId ?? listingId;
    await db.from('shop_listings').update({
      ebay_listing_id: listingId, ebay_state: 'listed', ebay_error: null, ebay_synced_at: new Date().toISOString(),
    }).eq('id', id);
    return { ok: true, state: 'listed' };
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).slice(0, 500);
    console.error('ebay sync', id, msg);
    // Not connected yet, or eBay was down: leave it dirty for the next tick. Anything eBay
    // refused (or a missing condition/photo) waits for the listing to be edited.
    const status = (err as { status?: number }).status;
    const retry = status == null ? !/condition|single|photo|grad/i.test(msg) : status >= 500 || status === 429;
    await db.from('shop_listings').update({ ebay_state: 'error', ebay_error: msg, ebay_dirty: retry }).eq('id', id);
    return { ok: false, state: 'error', error: msg };
  }
}

// ---- eBay orders → shop and ledger ----

type EbayOrder = {
  orderId: string;
  creationDate: string;
  buyer?: { username?: string };
  cancelStatus?: { cancelState?: string };
  totalMarketplaceFee?: { value: string };
  orderFulfillmentStatus?: string; // NOT_STARTED | IN_PROGRESS | FULFILLED
  orderPaymentStatus?: string; // PAID | PENDING | FAILED | FULLY_REFUNDED | PARTIALLY_REFUNDED
  paymentSummary?: { refunds?: { amount?: { value: string }; refundStatus?: string }[] };
  pricingSummary?: { total?: { value: string }; priceSubtotal?: { value: string }; deliveryCost?: { value: string } } & Record<string, unknown>;
  lineItems: {
    lineItemId?: string;
    sku?: string;
    title: string;
    quantity: number;
    lineItemCost?: { value: string };
    properties?: { fromBestOffer?: boolean };
    lineItemFulfillmentInstructions?: { shipByDate?: string };
    refunds?: { amount?: { value: string } }[];
    // Authenticity Guarantee: status PENDING | PASSED | FAILED | PASSED_WITH_MINOR_DEFECT.
    program?: { authenticityVerification?: { status?: string; outcomeReason?: string } };
  }[];
  fulfillmentStartInstructions?: {
    shippingStep?: {
      shipTo?: {
        fullName?: string;
        contactAddress?: { addressLine1?: string; addressLine2?: string; city?: string; stateOrProvince?: string; postalCode?: string; countryCode?: string };
      };
    };
  }[];
};

const cents = (v?: { value: string }) => (v ? Math.round(Number(v.value) * 100) : 0);

/** Where to send it, the ship-by date, what the buyer paid for the cards vs. shipping, and eBay's shipping status. */
function shipInfo(o: EbayOrder) {
  const t = o.fulfillmentStartInstructions?.[0]?.shippingStep?.shipTo;
  const a = t?.contactAddress;
  const ship_to = a?.addressLine1
    ? {
      name: t?.fullName ?? '',
      line1: a.addressLine1,
      line2: a.addressLine2 || null,
      city: a.city ?? '',
      state: a.stateOrProvince ?? '',
      postal_code: a.postalCode ?? '',
      country: a.countryCode ?? 'US',
    }
    : null;
  const byDates = o.lineItems.map((li) => li.lineItemFulfillmentInstructions?.shipByDate).filter(Boolean).sort() as string[];
  return {
    ship_to,
    ship_by: byDates[0] ?? null,
    items_cents: o.pricingSummary?.priceSubtotal ? cents(o.pricingSummary.priceSubtotal) : o.lineItems.reduce((n, li) => n + cents(li.lineItemCost), 0),
    shipping_cents: cents(o.pricingSummary?.deliveryCost),
    ebay_status: o.cancelStatus?.cancelState === 'CANCELED' ? 'CANCELED' : o.orderFulfillmentStatus ?? null,
    payment_status: o.orderPaymentStatus ?? null,
  };
}

/**
 * Unshipped eBay orders from the last 45 days: fill in the address if it's missing, and take up
 * eBay's status (an order shipped or cancelled on eBay itself shows that way in the ledger). An order
 * turns shipped only when eBay first reports it Fulfilled, so a partner's "not shipped" sticks.
 */
async function refreshOrders() {
  const since = new Date(Date.now() - 45 * 86400_000).toISOString();
  const { data: open } = await db.from('ebay_orders').select('order_id, ship_to, ebay_status, payment_status, ebay_tracking_sent_at')
    .is('shipped_at', null).gte('ordered_at', since).order('ordered_at').limit(25);
  let changed = 0;
  for (const row of open ?? []) {
    if (row.ebay_status === 'CANCELED') continue;
    const o = (await ebay('GET', `/sell/fulfillment/v1/order/${encodeURIComponent(row.order_id)}`, undefined, [404])) as EbayOrder | null;
    if (!o?.orderId) continue;
    const info = shipInfo(o);
    const fields: Record<string, unknown> = { ebay_status: info.ebay_status, payment_status: info.payment_status, ship_by: info.ship_by, items_cents: info.items_cents, shipping_cents: info.shipping_cents };
    if (!row.ship_to && info.ship_to) fields.ship_to = info.ship_to;
    // Only when it was shipped on eBay itself: eBay newly Fulfilled and the tracking wasn't ours. A sale
    // we already sent tracking for, or already saw Fulfilled, that shows not shipped was set back by a
    // partner on purpose, so it stays in To ship.
    if (info.ebay_status === 'FULFILLED' && row.ebay_status !== 'FULFILLED' && !row.ebay_tracking_sent_at) fields.shipped_at = new Date().toISOString();
    if (info.ebay_status !== row.ebay_status || info.payment_status !== row.payment_status || fields.ship_to || fields.shipped_at) changed++;
    await db.from('ebay_orders').update(fields).eq('order_id', row.order_id);
  }
  return changed;
}

async function pullOrders(a: Account) {
  const since = new Date(Math.min(Date.now() - 3600_000, a.orders_checked_at ? Date.parse(a.orders_checked_at) - 3600_000 : Date.now() - 2 * 86400_000));
  const started = new Date().toISOString();
  const r = await ebay('GET', `/sell/fulfillment/v1/order?limit=100&filter=${encodeURIComponent(`creationdate:[${since.toISOString()}..]`)}`);
  const orders = (r?.orders ?? []) as EbayOrder[];
  if (orders.length) {
    const { data: seen } = await db.from('ebay_orders').select('order_id').in('order_id', orders.map((o) => o.orderId));
    const done = new Set((seen ?? []).map((s) => s.order_id));
    for (const o of orders) if (!done.has(o.orderId) && o.cancelStatus?.cancelState !== 'CANCELED') await takeOrder(o);
  }
  await saveAccount({ orders_checked_at: started });
}

async function takeOrder(o: EbayOrder) {
  // Claim the order first so two runs can't both take it.
  const total = cents(o.pricingSummary?.total), fee = cents(o.totalMarketplaceFee);
  const { error: ce } = await db.from('ebay_orders').insert({
    order_id: o.orderId, ordered_at: o.creationDate, buyer: o.buyer?.username ?? null, total_cents: total, fee_cents: fee, items: o.lineItems,
    ...shipInfo(o),
  });
  if (ce) return; // already taken

  type Taken = { id: string; title: string; owner_id: string | null; photo: string | null; quantity: number; line: number; qty: number };
  const taken: Taken[] = [];
  for (const li of o.lineItems) {
    if (!li.sku) continue;
    const { data } = await db.rpc('ebay_take_stock', { p_sku: li.sku, p_qty: li.quantity });
    const row = (data ?? [])[0];
    if (row) taken.push({ ...row, line: cents(li.lineItemCost), qty: li.quantity });
  }
  if (!taken.length) return; // not one of ours (listed on eBay by hand)

  const names = taken.map((t) => (t.qty > 1 ? `${t.qty}× ${t.title}` : t.title)).join(', ');
  notifyLedger('orders', { title: 'Sold on eBay', body: `${names} · ${money(total)}`, tag: `ebay-${o.orderId}` });

  // Ledger: one sale line per owner, net of eBay's fee, for the payout partner (whose eBay account is paid).
  const s = await loadSettings().catch(() => null);
  if (!s?.payout_partner_id || !total) return;
  const groups = new Map<string, Taken[]>();
  for (const t of taken) groups.set(t.owner_id ?? 'shared', [...(groups.get(t.owner_id ?? 'shared') ?? []), t]);
  const sub = taken.reduce((n, t) => n + t.line, 0) || 1;
  const info = shipInfo(o);
  const offer = o.lineItems.some((li) => li.properties?.fromBestOffer) ? ' (accepted offer)' : '';
  const paid = info.shipping_cents
    ? `cards $${(info.items_cents / 100).toFixed(2)}${offer} + shipping $${(info.shipping_cents / 100).toFixed(2)} = $${(total / 100).toFixed(2)}`
    : `$${(total / 100).toFixed(2)}${offer}`;
  let leftTotal = total, leftFee = fee, firstId: string | null = null;
  const keys = [...groups.keys()];
  for (const [i, key] of keys.entries()) {
    const items = groups.get(key)!;
    const part = items.reduce((n, t) => n + t.line, 0);
    const last = i === keys.length - 1;
    const t = last ? leftTotal : Math.round((total * part) / sub);
    const f = last ? leftFee : Math.round((fee * part) / sub);
    leftTotal -= t;
    leftFee -= f;
    const net = (t - f) / 100;
    if (!net) continue;
    const id = crypto.randomUUID();
    const desc = `eBay ${o.orderId}: ${items.map((x) => (x.qty > 1 ? `${x.qty}× ${x.title}` : x.title)).join(', ')}`;
    const { error } = await db.from('entries').insert({
      id,
      occurred_on: today(),
      kind: 'sell',
      partner_id: s.payout_partner_id,
      amount: net,
      owner_id: key === 'shared' ? null : key,
      fee: f / 100,
      platform: 'eBay',
      description: desc.length > 200 ? desc.slice(0, 197) + '…' : desc,
      note: `eBay order ${o.orderId}${o.buyer?.username ? ` · ${o.buyer.username}` : ''} · buyer paid ${paid}${keys.length > 1 ? ` (this part $${(t / 100).toFixed(2)})` : ''} · eBay fee $${(f / 100).toFixed(2)} · net $${net.toFixed(2)}`,
      source: 'import',
      photos: items.map((x) => x.photo).filter(Boolean),
      payments: [{ method: 'payout', amount: net }],
      created_by: s.payout_partner_id,
    });
    if (error) console.error('ebay ledger entry', o.orderId, error.message);
    else firstId ??= id;
  }
  if (firstId) await db.from('ebay_orders').update({ ledger_entry_id: firstId }).eq('order_id', o.orderId);
}

// ---- Refunds, cancellations and failed Authenticity Guarantee → back in stock ----

const AG_REASON: Record<string, string> = {
  NOT_AUTHENTIC: 'not authentic',
  NOT_AS_DESCRIBED: 'not as described',
  CUSTOMIZED: 'customized',
  MISCATEGORIZED: 'miscategorized',
  NOT_AUTHENTIC_NO_RETURN: 'not authentic, not returned',
};

/**
 * eBay orders changed in the last 3 days: for each of our orders, the cards that were cancelled,
 * refunded in full (the order, or that line), or failed Authenticity Guarantee. A cancelled order
 * never left, so its cards go straight back in stock; a refund or failed AG after shipping waits in
 * the ledger's "Coming back" list until the card is in hand. Each card is recorded once.
 * Any refund (partial too) also goes in the ledger as a negative sale line (logRefund).
 */
async function checkRefunds() {
  const since = new Date(Date.now() - 3 * 86400_000).toISOString();
  let found = 0;
  for (let offset = 0; offset < 500; offset += 100) {
    const r = await ebay('GET', `/sell/fulfillment/v1/order?limit=100&offset=${offset}&filter=${encodeURIComponent(`lastmodifieddate:[${since}..]`)}`);
    const orders = (r?.orders ?? []) as EbayOrder[];
    if (!orders.length) break;
    const { data: ours } = await db.from('ebay_orders').select('order_id, shipped_at').in('order_id', orders.map((o) => o.orderId));
    const known = new Map((ours ?? []).map((x) => [x.order_id, x]));
    for (const o of orders) {
      const row = known.get(o.orderId);
      if (!row) continue; // never taken (cancelled before we saw it, or not ours)
      const cancelled = o.cancelStatus?.cancelState === 'CANCELED';
      const fullRefund = o.orderPaymentStatus === 'FULLY_REFUNDED';
      const shipped = !!row.shipped_at || (o.orderFulfillmentStatus ?? 'NOT_STARTED') !== 'NOT_STARTED';
      const lines: ReturnLine[] = [];
      for (const li of o.lineItems) {
        if (!li.sku) continue;
        const ag = li.program?.authenticityVerification;
        const agFailed = ag?.status === 'FAILED';
        const refunded = (li.refunds ?? []).reduce((n, x) => n + cents(x.amount), 0);
        const lineRefunded = refunded > 0 && refunded >= cents(li.lineItemCost);
        if (!cancelled && !fullRefund && !agFailed && !lineRefunded) continue;
        const { data: l } = await db.from('shop_listings').select('id').eq('ebay_sku', li.sku).maybeSingle();
        if (!l) continue;
        const reason = agFailed
          ? `Failed Authenticity Guarantee${ag?.outcomeReason ? ` (${AG_REASON[ag.outcomeReason] ?? ag.outcomeReason.toLowerCase().replace(/_/g, ' ')})` : ''}`
          : cancelled ? 'Cancelled' : 'Refunded';
        // Cancelled = it never left. Anything else that was shipped has to come back first.
        lines.push({ listingId: l.id, qty: li.quantity, reason, shipped: agFailed || (!cancelled && shipped) });
      }
      if (lines.length) found += await recordReturns('ebay', o.orderId, lines);
      // The ledger: take what went back to the buyer off the sale (any refund, full or partial).
      const refunds = (o.paymentSummary?.refunds ?? []).filter((x) => x.refundStatus !== 'FAILED' && x.refundStatus !== 'PENDING');
      let refunded = refunds.reduce((n, x) => n + cents(x.amount), 0);
      if (!refunded && (fullRefund || (cancelled && o.orderPaymentStatus !== 'PENDING'))) refunded = cents(o.pricingSummary?.total);
      if (refunded > 0) {
        await logRefund({ table: 'ebay_orders', keyCol: 'order_id', key: o.orderId, label: `eBay order ${o.orderId}`, notePrefix: `eBay order ${o.orderId}`, refundedCents: refunded, feeKept: false })
          .catch((err) => console.error('ebay refund ledger', o.orderId, err));
      }
    }
    if (orders.length < 100) break;
  }
  return found;
}

// ---- Tracking back to eBay ----

/**
 * The carrier eBay is told for a tracking number. Shippo packages are USPS; a TCG Tracking envelope
 * number (like AB962460) isn't a USPS number, so it goes up as carrier "Other". An EasyPost letter
 * (envelopes since 2026-12-26) is a USPS letter number. eBay may refuse either (envelope: true), and then
 * the order is marked shipped without tracking.
 */
async function carrierFor(tracking: string): Promise<{ code: string; envelope: boolean }> {
  const { data: l } = await db.from('shipping_labels').select('method').eq('tracking_number', tracking)
    .order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (l?.method === 'envelope') return { code: isTcgNumber(tracking) ? 'Other' : 'USPS', envelope: true };
  if (l?.method === 'package' || /^9\d{21}$|^9\d{25}$|^(EA|EC|LZ|RR)\d{9}US$/i.test(tracking)) return { code: 'USPS', envelope: false };
  return { code: 'Other', envelope: false };
}

/**
 * Send an order's tracking number to eBay (Fulfillment API createShippingFulfillment), which marks it
 * shipped there. Skipped if eBay already has that number. If eBay won't take a TCG Tracking envelope
 * number, the order is still marked shipped on eBay (no tracking) so it isn't late, and the reason is
 * kept in ebay_tracking_error. A failure eBay may get past later (5xx, rate limit) is retried by the tick.
 */
async function sendTracking(orderId: string) {
  const { data: row } = await db.from('ebay_orders').select('order_id, tracking_number, ebay_tracking_tries, shipped_at').eq('order_id', orderId).maybeSingle();
  const tracking = row?.tracking_number?.trim();
  if (!row || !tracking) return { ok: false, error: 'No tracking number' };
  // Only a sale a partner marked Shipped by hand goes to eBay as shipped.
  if (!row.shipped_at) return { ok: false, error: 'Not marked shipped yet' };
  const save = (fields: Record<string, unknown>) => db.from('ebay_orders').update(fields).eq('order_id', orderId);
  try {
    const o = (await ebay('GET', `/sell/fulfillment/v1/order/${encodeURIComponent(orderId)}`)) as EbayOrder;
    if (o.cancelStatus?.cancelState === 'CANCELED') {
      await save({ ebay_status: 'CANCELED', ebay_tracking_error: 'Order was cancelled on eBay' });
      return { ok: false, error: 'cancelled' };
    }
    const have = await ebay('GET', `/sell/fulfillment/v1/order/${encodeURIComponent(orderId)}/shipping_fulfillment`, undefined, [404]);
    const already = ((have?.fulfillments ?? []) as { fulfillmentId?: string; shipmentTrackingNumber?: string }[])
      .find((f) => (f.shipmentTrackingNumber ?? '').replace(/\s/g, '').toUpperCase() === tracking.replace(/\s/g, '').toUpperCase());
    if (already) {
      await save({ ebay_tracking_sent_at: new Date().toISOString(), ebay_tracking_error: null, ebay_fulfillment_id: already.fulfillmentId ?? null, ebay_status: 'FULFILLED' });
      return { ok: true, already: true };
    }
    const lineItems = o.lineItems.filter((li) => li.lineItemId).map((li) => ({ lineItemId: li.lineItemId!, quantity: li.quantity }));
    if (!lineItems.length) throw new Error('eBay order has no line items');
    const carrier = await carrierFor(tracking);
    const post = (body: Record<string, unknown>) => fetchFulfillment(orderId, { lineItems, shippedDate: new Date().toISOString(), ...body });
    let note: string | null = null;
    let id: string | null;
    try {
      id = await post({ shippingCarrierCode: carrier.code, trackingNumber: tracking });
    } catch (err) {
      const status = (err as { status?: number }).status ?? 0;
      if (!carrier.envelope || status < 400 || status >= 500 || status === 429) throw err;
      // eBay didn't take the envelope's number: still mark it shipped so it isn't late.
      id = await post({});
      note = `Marked shipped on eBay without tracking: eBay didn't take the envelope tracking number (${(err as Error).message.slice(0, 300)})`;
    }
    await save({ ebay_tracking_sent_at: new Date().toISOString(), ebay_tracking_error: note, ebay_fulfillment_id: id, ebay_status: 'FULFILLED' });
    return { ok: true, carrier: carrier.code, note };
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).slice(0, 500);
    const status = (err as { status?: number }).status ?? 0;
    console.error('ebay tracking', orderId, msg);
    // Leave transient failures for the tick to retry (no error saved); a refusal is shown in the ledger.
    const retry = !status || status >= 500 || status === 429;
    await save({ ebay_tracking_error: retry ? null : msg, ebay_tracking_tries: (row.ebay_tracking_tries ?? 0) + 1 });
    return { ok: false, error: msg };
  }
}

/** createShippingFulfillment; returns the fulfillment id from the Location header. */
async function fetchFulfillment(orderId: string, body: Record<string, unknown>): Promise<string | null> {
  const r = await fetch(`${API}/sell/fulfillment/v1/order/${encodeURIComponent(orderId)}/shipping_fulfillment`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json', 'X-EBAY-C-MARKETPLACE-ID': MARKETPLACE },
    body: JSON.stringify(body),
  });
  if (!r.ok) {
    const parsed = await r.json().catch(() => null);
    const errs = (parsed?.errors ?? []) as { message?: string; longMessage?: string }[];
    const err = new Error(`eBay: ${errs.map((e) => e.longMessage || e.message).filter(Boolean).join(' ') || r.status}`) as Error & { status: number };
    err.status = r.status;
    throw err;
  }
  return r.headers.get('Location')?.split('/').pop() ?? null;
}

/** Shipped sales whose tracking hasn't reached eBay yet (a missed trigger or an eBay hiccup), up to 5 tries each. */
async function retryTracking() {
  const since = new Date(Date.now() - 30 * 86400_000).toISOString();
  const { data } = await db.from('ebay_orders').select('order_id').not('tracking_number', 'is', null)
    .not('shipped_at', 'is', null)
    .is('ebay_tracking_sent_at', null).is('ebay_tracking_error', null).lt('ebay_tracking_tries', 5)
    .gte('ordered_at', since).limit(10);
  let sent = 0;
  for (const r of data ?? []) if ((await sendTracking(r.order_id)).ok) sent++;
  return sent;
}

// ---- Best Offers and buyer messages (eBay's Trading API, which takes the same OAuth token) ----

/** Best Offer follows the site's offer settings: on or off, and offers under the minimum are declined by eBay. */
async function bestOfferTerms(price: number) {
  const s = (await loadSettings().catch(() => null)) as { offers_enabled?: boolean; offer_min_percent?: number } | null;
  if (!s?.offers_enabled) return { bestOfferEnabled: false };
  const floor = Math.floor(price * (s.offer_min_percent ?? 50)) / 100;
  return floor > 0 && floor < price
    ? { bestOfferEnabled: true, autoDeclinePrice: { value: floor.toFixed(2), currency: 'USD' } }
    : { bestOfferEnabled: true };
}

const xml = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseTagValue: false, // ids are longer than a JS number
  isArray: (name) => ['ItemBestOffers', 'BestOffer', 'MemberMessageExchange', 'MessageMedia', 'Errors'].includes(name),
});
const text = (v: unknown): string => (v == null ? '' : typeof v === 'object' ? String((v as Record<string, unknown>)['#text'] ?? '') : String(v));

/** One Trading API call. Returns the parsed <CallResponse>; throws with eBay's message when it fails. */
async function trading(call: string, inner: string): Promise<any> {
  const r = await fetch(`${API}/ws/api.dll`, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/xml',
      'X-EBAY-API-CALL-NAME': call,
      'X-EBAY-API-SITEID': '0',
      'X-EBAY-API-COMPATIBILITY-LEVEL': '1271',
      'X-EBAY-API-IAF-TOKEN': await accessToken(),
    },
    body: `<?xml version="1.0" encoding="utf-8"?><${call}Request xmlns="urn:ebay:apis:eBLBaseComponents"><ErrorLanguage>en_US</ErrorLanguage><WarningLevel>High</WarningLevel>${inner}</${call}Request>`,
  });
  const out = xml.parse(await r.text())?.[`${call}Response`];
  if (!out) throw Object.assign(new Error(`eBay: ${call} failed (${r.status})`), { status: r.status });
  if (out.Ack === 'Failure' || out.Ack === 'PartialFailure') {
    const errs = (out.Errors ?? []) as { LongMessage?: string; ShortMessage?: string; SeverityCode?: string }[];
    const msg = errs.filter((e) => e.SeverityCode !== 'Warning').map((e) => e.LongMessage || e.ShortMessage).join(' ');
    throw Object.assign(new Error(`eBay: ${msg || call + ' failed'}`), { status: 400 });
  }
  return out;
}

/** Shop listing (and its eBay price) by eBay item number. */
async function listingsByItem(itemIds: string[]) {
  const m = new Map<string, { id: string; title: string; price: number; ebay_round_half: boolean }>();
  if (!itemIds.length) return m;
  const { data } = await db.from('shop_listings').select('id, title, price, ebay_round_half, ebay_listing_id').in('ebay_listing_id', itemIds);
  for (const l of data ?? []) m.set(l.ebay_listing_id, l);
  return m;
}

/** Open Best Offers into shop_offers (source 'ebay'), and close the ones eBay no longer has open. */
async function pullOffers(a: Account) {
  const r = await trading('GetBestOffers', '<BestOfferStatus>Active</BestOfferStatus><DetailLevel>ReturnAll</DetailLevel>');
  const items = (r.ItemBestOffersArray?.ItemBestOffers ?? []) as any[];
  const byItem = await listingsByItem(items.map((i) => text(i.Item?.ItemID)).filter(Boolean));
  const active: string[] = [];
  let added = 0;
  for (const it of items) {
    const itemId = text(it.Item?.ItemID);
    const l = byItem.get(itemId);
    for (const o of (it.BestOfferArray?.BestOffer ?? []) as any[]) {
      const offerId = text(o.BestOfferID);
      if (!offerId) continue;
      active.push(offerId);
      if (!l) continue; // listed on eBay by hand, not from the shop
      // Our own counter comes back in this list too (waiting on the buyer): it is not an offer to answer.
      if (text(o.BestOfferCodeType) === 'SellerCounterOffer') continue;
      const st = text(o.Status);
      if (st && !['Pending', 'Active'].includes(st)) continue;
      const amount = Math.round(Number(text(o.Price)) * 100);
      const { data: row, error } = await db.from('shop_offers').insert({
        source: 'ebay',
        ebay_offer_id: offerId,
        ebay_item_id: itemId,
        listing_id: l.id,
        amount_cents: amount,
        list_cents: ebayCents(l, a),
        buyer_name: text(o.Buyer?.UserID) || 'eBay buyer',
        note: text(o.BuyerMessage) || null,
        created_at: o.CreatedTime ? text(o.CreatedTime) : undefined,
      }).select('id').maybeSingle();
      if (!error && row) {
        added++;
        notifyLedger('ebay', {
          title: text(o.BestOfferCodeType) === 'BuyerCounterOffer' ? 'eBay counter offer' : 'New eBay offer',
          body: `${money(amount)} on ${l.title} from ${text(o.Buyer?.UserID) || 'a buyer'}`,
          tag: `ebay-offer-${offerId}`,
        });
      }
      // Two hours before an unanswered offer expires on eBay (48 hours after it came in), a reminder.
      const created = Date.parse(text(o.CreatedTime));
      const expires = Date.parse(text(o.ExpirationTime)) || (created ? created + 48 * 3600e3 : NaN);
      const left = expires - Date.now();
      if (left > 0 && left <= 2 * 3600e3) {
        const { data: claimed } = await db.from('shop_offers').update({ expiry_reminded_at: new Date().toISOString() })
          .eq('ebay_offer_id', offerId).eq('status', 'pending').is('expiry_reminded_at', null).select('id').maybeSingle();
        if (claimed) {
          const mins = Math.max(1, Math.round(left / 60e3));
          notifyLedger('ebay', {
            title: 'eBay offer expires soon',
            body: `${money(amount)} on ${l.title} from ${text(o.Buyer?.UserID) || 'a buyer'} expires in ${mins >= 90 ? 'about 2 hours' : mins >= 60 ? 'about an hour' : `${mins} min`}. Answer it before it lapses.`,
            tag: `ebay-offer-expiring-${offerId}`,
          });
        }
      }
    }
  }
  // Still "new" here but gone from eBay: the buyer withdrew it, it expired, or it was answered on eBay.
  let q = db.from('shop_offers').update({ status: 'withdrawn' }).eq('source', 'ebay').eq('status', 'pending');
  if (active.length) q = q.not('ebay_offer_id', 'in', `(${active.join(',')})`);
  await q;
  return added;
}

/**
 * Answer an eBay offer the way it was answered in the ledger. If eBay says the offer can no longer be
 * answered (it ended, expired or was taken back, or a counter of ours is already out waiting on the
 * buyer), it is closed as withdrawn. Any other failure puts it back to new, with the reason.
 */
async function respondOffer(id: string) {
  const { data: o } = await db.from('shop_offers').select('*').eq('id', id).maybeSingle();
  if (!o || o.source !== 'ebay' || !['accepted', 'countered', 'declined'].includes(o.status)) return { ok: false, error: 'Nothing to send' };
  const action = o.status === 'accepted' ? 'Accept' : o.status === 'declined' ? 'Decline' : 'Counter';
  const counter = action === 'Counter'
    ? `<CounterOfferPrice currencyID="USD">${(o.counter_cents / 100).toFixed(2)}</CounterOfferPrice><CounterOfferQuantity>1</CounterOfferQuantity>`
    : '';
  try {
    // The note typed with the answer in the ledger; eBay shows it to the buyer (250 characters max).
    const note = (o.seller_message ?? '').trim().slice(0, 250);
    const response = note ? `<SellerResponse>${esc(note)}</SellerResponse>` : '';
    await trading('RespondToBestOffer', `<ItemID>${esc(o.ebay_item_id)}</ItemID><BestOfferID>${esc(o.ebay_offer_id)}</BestOfferID><Action>${action}</Action>${counter}${response}`);
    await db.from('shop_offers').update({ ebay_error: null }).eq('id', id);
    return { ok: true };
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).slice(0, 500);
    console.error('ebay offer', id, msg);
    const dead = /no longer available|has ended|ended already|expired|not active|wait for the buyer|already been (accepted|declined|countered)/i.test(msg);
    await db.from('shop_offers').update(
      dead
        ? { status: 'withdrawn', ebay_error: msg }
        : { status: 'pending', counter_cents: null, responded_at: null, expires_at: null, ebay_error: msg },
    ).eq('id', id);
    return { ok: false, error: msg };
  }
}

type Media = { url: string; name: string | null };

/** Photos a buyer attached to a message (eBay puts them on the Question, and sometimes on the exchange). */
function messageMedia(...lists: unknown[]): Media[] {
  const out: Media[] = [];
  for (const list of lists) {
    for (const m of (Array.isArray(list) ? list : []) as any[]) {
      const url = text(m?.MediaURL).trim().replace(/^http:\/\//i, 'https://');
      if (url && /^https:\/\//i.test(url) && !out.some((x) => x.url === url)) out.push({ url, name: text(m?.MediaName) || null });
    }
  }
  return out;
}

/**
 * Buyer messages (questions about items, and messages after a sale) into ebay_messages, with any
 * photos the buyer attached. `days` reaches further back (to fill in photos on older messages).
 */
async function pullMessages(a: Account, days?: number) {
  const end = new Date();
  const start = days
    ? new Date(end.getTime() - Math.min(days, 30) * 86400_000)
    : new Date(Math.min(end.getTime() - 3600_000, a.messages_checked_at ? Date.parse(a.messages_checked_at) - 3600_000 : end.getTime() - 7 * 86400_000));
  const r = await trading(
    'GetMemberMessages',
    `<MailMessageType>All</MailMessageType><StartCreationTime>${start.toISOString()}</StartCreationTime><EndCreationTime>${end.toISOString()}</EndCreationTime><Pagination><EntriesPerPage>100</EntriesPerPage><PageNumber>1</PageNumber></Pagination>`,
  );
  const ex = (r.MemberMessage?.MemberMessageExchange ?? []) as any[];
  const byItem = await listingsByItem(ex.map((e) => text(e.Item?.ItemID)).filter(Boolean));
  let added = 0;
  for (const e of ex) {
    const q = e.Question ?? {};
    const id = text(q.MessageID);
    const sender = text(q.SenderID);
    if (!id || !sender || sender === a.ebay_user) continue;
    const itemId = text(e.Item?.ItemID) || null;
    const l = itemId ? byItem.get(itemId) : undefined;
    const media = messageMedia(q.MessageMedia, e.MessageMedia);
    const { data: row, error } = await db.from('ebay_messages').insert({
      id,
      item_id: itemId,
      listing_id: l?.id ?? null,
      item_title: l?.title ?? (text(e.Item?.Title) || null),
      sender,
      subject: text(q.Subject) || null,
      body: text(q.Body),
      media,
      received_at: text(e.CreationDate) || new Date().toISOString(),
      replied_at: text(e.MessageStatus) === 'Answered' ? new Date().toISOString() : null,
    }).select('id').maybeSingle();
    // Already have it: fill in photos it came in without (pulled before photos were read).
    if (error && media.length) await db.from('ebay_messages').update({ media }).eq('id', id);
    if (error || !row || text(e.MessageStatus) === 'Answered') continue;
    added++;
    const photos = media.length ? `📷 ${media.length} photo${media.length > 1 ? 's' : ''}` : '';
    const body = [text(q.Body), photos].filter(Boolean).join(' ');
    notifyLedger('ebay', {
      title: `eBay message from ${sender}`,
      body: (l ? `${l.title}: ` : '') + (body.length > 140 ? body.slice(0, 137) + '…' : body),
      tag: `ebay-msg-${id}`,
    });
  }
  await saveAccount({ messages_checked_at: end.toISOString() });
  return added;
}

/** Most photos one eBay message takes. */
const MAX_MESSAGE_PHOTOS = 5;

/**
 * Put a photo (an https URL, here the shop-photos bucket) on eBay's picture servers: a message can
 * only carry eBay-hosted pictures. Media API createImageFromUrl (sell.inventory scope).
 */
async function ebayPicture(src: string): Promise<string> {
  const r = await fetch(`${SANDBOX ? 'https://apim.sandbox.ebay.com' : 'https://apim.ebay.com'}/commerce/media/v1_beta/image/create_image_from_url`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ imageUrl: src }),
  });
  const out = await r.json().catch(() => null);
  if (!r.ok || !out?.imageUrl) {
    const errs = (out?.errors ?? []) as { message?: string; longMessage?: string }[];
    throw new Error(`eBay didn't take the photo: ${errs.map((e) => e.longMessage || e.message).filter(Boolean).join(' ') || r.status}`);
  }
  return out.imageUrl as string;
}

/** Send the reply written in the ledger, with its photos. On failure the reply is cleared and the reason kept. */
async function replyMessage(id: string) {
  const { data: m } = await db.from('ebay_messages').select('*').eq('id', id).maybeSingle();
  if (!m?.reply || m.replied_at) return { ok: false, error: 'Nothing to send' };
  try {
    const photos = ((m.reply_media ?? []) as Media[]).filter((p) => p?.url).slice(0, MAX_MESSAGE_PHOTOS);
    let media = '';
    for (let i = 0; i < photos.length; i++) {
      const url = await ebayPicture(photos[i].url);
      media += `<MessageMedia><MediaURL>${esc(url)}</MediaURL><MediaName>${esc((photos[i].name || `Photo ${i + 1}`).slice(0, 100))}</MediaName></MessageMedia>`;
    }
    await trading(
      'AddMemberMessageRTQ',
      (m.item_id ? `<ItemID>${esc(m.item_id)}</ItemID>` : '') +
        `<MemberMessage><Body>${esc(m.reply.slice(0, 2000))}</Body><DisplayToPublic>false</DisplayToPublic><EmailCopyToSender>true</EmailCopyToSender>` +
        media +
        `<ParentMessageID>${esc(m.id)}</ParentMessageID><RecipientID>${esc(m.sender)}</RecipientID></MemberMessage>`,
    );
    await db.from('ebay_messages').update({ replied_at: new Date().toISOString(), reply_error: null }).eq('id', id);
    return { ok: true };
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).slice(0, 500);
    console.error('ebay reply', id, msg);
    await db.from('ebay_messages').update({ reply: null, reply_media: [], reply_error: msg }).eq('id', id);
    return { ok: false, error: msg };
  }
}

// ---- After the sale: feedback for the buyer, and a thank-you once it's delivered ----

const arr = <T,>(v: T | T[] | undefined | null): T[] => (v == null ? [] : Array.isArray(v) ? v : [v]);
const DAY_MS = 86400_000;
/** No delivery scan by then: send the thank-you anyway (an envelope eBay can't track). */
const THANKS_FALLBACK_DAYS = 7;
/** A delivery scan this old means we missed the moment: don't send a late thank-you. */
const THANKS_STALE_DAYS = 10;

type TradingOrder = { lines: { itemId: string; transactionId: string; buyer: string }[]; deliveredAt: string | null };

/** The order as the Trading API has it: item + transaction ids (for feedback) and eBay's delivery scan. */
async function tradingOrder(orderId: string): Promise<TradingOrder> {
  const r = await trading('GetOrders', `<OrderIDArray><OrderID>${esc(orderId)}</OrderID></OrderIDArray><DetailLevel>ReturnAll</DetailLevel>`);
  const order = arr(r.OrderArray?.Order)[0] as any;
  const lines: TradingOrder['lines'] = [];
  let deliveredAt: string | null = null;
  for (const t of arr(order?.TransactionArray?.Transaction) as any[]) {
    const itemId = text(t.Item?.ItemID), transactionId = text(t.TransactionID);
    if (itemId) lines.push({ itemId, transactionId, buyer: text(t.Buyer?.UserID) || text(order?.BuyerUserID) });
    for (const pkg of arr(t.ShippingServiceSelected?.ShippingPackageInfo) as any[]) {
      const at = text(pkg?.ActualDeliveryTime);
      if (at && (!deliveredAt || at > deliveredAt)) deliveredAt = at;
    }
  }
  return { lines, deliveredAt };
}

/** Delivered, per EasyPost's tracker, for an EasyPost letter (envelopes since 2026-12-26). */
async function letterDelivered(code: string): Promise<string | null> {
  const t = await letterTracking(code);
  if (!t) return null;
  const hit = t.events.find((e) => /delivered/i.test(e.text) && !/not delivered|undeliverable/i.test(e.text));
  if (hit) {
    const at = new Date(hit.at);
    return Number.isNaN(at.getTime()) ? new Date().toISOString() : at.toISOString();
  }
  return t.status === 'delivered' ? new Date().toISOString() : null;
}

/** Delivered, per TCG Tracking, for an envelope label (by its TCG order number). */
async function tcgDelivered(ref: string): Promise<string | null> {
  const key = Deno.env.get('TCGTRACKING_API_KEY'), shipper = Deno.env.get('TCGTRACKING_SHIPPER_NUMBER');
  if (!key || !shipper) return null;
  const r = await fetch(`https://tcgtracking.com/api/v1/orders/track?order_number=${encodeURIComponent(ref)}`, { headers: { 'X-Shipper-Number': shipper, 'X-API-Key': key } });
  if (!r.ok) return null;
  const b = await r.json().catch(() => ({}));
  const events = ((b.events ?? b.tracking?.events ?? []) as any[])
    .map((e) => ({ at: String(e.scan_datetime ?? e.date ?? e.timestamp ?? ''), text: String(e.description ?? '') }));
  const raw = String(b.status ?? b.tracking?.status ?? '');
  const hit = events.find((e) => /delivered/i.test(e.text) && !/not delivered|undeliverable/i.test(e.text));
  if (hit) {
    const at = new Date(hit.at);
    return Number.isNaN(at.getTime()) ? new Date().toISOString() : at.toISOString();
  }
  return /^delivered$/i.test(raw.trim()) ? new Date().toISOString() : null;
}

/** Positive feedback for the buyer on each item of the order. eBay saying it's already left counts as done. */
async function leaveFeedback(orderId: string, comment: string) {
  const save = (fields: Record<string, unknown>) => db.from('ebay_orders').update(fields).eq('order_id', orderId);
  try {
    const o = await tradingOrder(orderId);
    if (!o.lines.length) throw Object.assign(new Error('eBay has no items on this order'), { status: 400 });
    for (const l of o.lines) {
      try {
        await trading(
          'LeaveFeedback',
          `<ItemID>${esc(l.itemId)}</ItemID>${l.transactionId ? `<TransactionID>${esc(l.transactionId)}</TransactionID>` : ''}` +
            `<TargetUser>${esc(l.buyer)}</TargetUser><CommentType>Positive</CommentType><CommentText>${esc(comment.slice(0, 80))}</CommentText>`,
        );
      } catch (err) {
        if (!/already/i.test((err as Error).message)) throw err;
      }
    }
    await save({ feedback_left_at: new Date().toISOString(), feedback_error: null });
    return true;
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).slice(0, 500);
    const status = (err as { status?: number }).status ?? 0;
    console.error('ebay feedback', orderId, msg);
    // A refusal is kept (and not retried); a network or eBay outage is tried again next tick.
    if (status && status < 500 && status !== 429) await save({ feedback_error: msg });
    return false;
  }
}

function thanksBody(template: string, row: { buyer: string | null; ship_to: { name?: string } | null; items: { title?: string }[] | null }) {
  const first = (row.ship_to?.name ?? '').trim().split(/\s+/)[0];
  const name = first ? first[0].toUpperCase() + first.slice(1).toLowerCase() : row.buyer ?? 'there';
  const items = (row.items ?? []).filter((i) => i?.title);
  const card = !items.length ? 'your cards' : items.length === 1 ? items[0].title! : `${items[0].title} and ${items.length - 1} more`;
  return template.replaceAll('{name}', name).replaceAll('{card}', card).slice(0, 2000);
}

/** The thank-you message (Trading AddMemberMessageAAQToPartner: a message to the buyer of an order). */
async function sendThanks(row: { order_id: string; buyer: string | null; ship_to: any; items: any }, template: string) {
  const save = (fields: Record<string, unknown>) => db.from('ebay_orders').update(fields).eq('order_id', row.order_id);
  try {
    const o = await tradingOrder(row.order_id);
    const line = o.lines[0];
    if (!line) throw Object.assign(new Error('eBay has no items on this order'), { status: 400 });
    await trading(
      'AddMemberMessageAAQToPartner',
      `<ItemID>${esc(line.itemId)}</ItemID><MemberMessage><Subject>Thank you for your order!</Subject>` +
        `<Body>${esc(thanksBody(template, row))}</Body><QuestionType>General</QuestionType>` +
        `<EmailCopyToSender>true</EmailCopyToSender><RecipientID>${esc(line.buyer || row.buyer || '')}</RecipientID></MemberMessage>`,
    );
    await save({ thanked_at: new Date().toISOString(), thanks_error: null });
    return true;
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).slice(0, 500);
    const status = (err as { status?: number }).status ?? 0;
    console.error('ebay thanks', row.order_id, msg);
    if (status && status < 500 && status !== 429) await save({ thanks_error: msg });
    return false;
  }
}

/**
 * Each tick: feedback for newly paid orders, then delivery checks (every 3 hours per order) and
 * thank-yous for shipped ones. Only orders placed on or after followups_since; a few per tick.
 */
async function followUps(a: Account) {
  const out = { feedback: 0, thanked: 0 };
  const since = a.followups_since ?? new Date().toISOString();
  if (a.feedback_enabled) {
    const { data } = await db.from('ebay_orders').select('order_id')
      .eq('payment_status', 'PAID').is('feedback_left_at', null).is('feedback_error', null)
      .or('ebay_status.is.null,ebay_status.neq.CANCELED').gte('ordered_at', since).order('ordered_at').limit(5);
    for (const r of data ?? []) if (await leaveFeedback(r.order_id, a.feedback_comment)) out.feedback++;
  }
  if (a.thanks_enabled) {
    const now = Date.now();
    const { data } = await db.from('ebay_orders').select('order_id, buyer, ship_to, items, tracking_number, shipped_at, delivered_at, delivery_checked_at, payment_status, refund_logged_cents')
      .not('shipped_at', 'is', null).is('thanked_at', null).is('thanks_error', null)
      .or('ebay_status.is.null,ebay_status.neq.CANCELED').gte('ordered_at', since).order('shipped_at').limit(10);
    for (const r of data ?? []) {
      // Refunded or coming back: no thank-you.
      if ((r.refund_logged_cents ?? 0) > 0 || /REFUNDED/.test(r.payment_status ?? '')) {
        await db.from('ebay_orders').update({ thanks_error: 'Skipped: the order was refunded' }).eq('order_id', r.order_id);
        continue;
      }
      let delivered = r.delivered_at as string | null;
      if (!delivered && (!r.delivery_checked_at || now - Date.parse(r.delivery_checked_at) > 3 * 3600_000)) {
        try {
          delivered = (await tradingOrder(r.order_id)).deliveredAt;
          if (!delivered && r.tracking_number) {
            const { data: l } = await db.from('shipping_labels').select('method, ref').eq('tracking_number', r.tracking_number)
              .order('created_at', { ascending: false }).limit(1).maybeSingle();
            if (l?.method === 'envelope' && !isTcgNumber(r.tracking_number)) delivered = await letterDelivered(r.tracking_number).catch(() => null);
            else if (l?.method === 'envelope' && l.ref) delivered = await tcgDelivered(l.ref).catch(() => null);
          }
        } catch (err) {
          console.error('ebay delivery check', r.order_id, err);
        }
        await db.from('ebay_orders').update({ delivery_checked_at: new Date().toISOString(), ...(delivered ? { delivered_at: delivered } : {}) }).eq('order_id', r.order_id);
      }
      const shippedDays = (now - Date.parse(r.shipped_at)) / DAY_MS;
      if (delivered && (now - Date.parse(delivered)) / DAY_MS > THANKS_STALE_DAYS) {
        await db.from('ebay_orders').update({ thanks_error: 'Skipped: delivered too long ago' }).eq('order_id', r.order_id);
        continue;
      }
      if (!delivered && shippedDays < THANKS_FALLBACK_DAYS) continue;
      if (await sendThanks(r, a.thanks_message)) out.thanked++;
    }
  }
  return out;
}

async function tick() {
  if (!configured()) return { skipped: 'not configured' };
  const a = await account();
  if (!a.refresh_token) return { skipped: 'not connected' };
  const out: Record<string, unknown> = {};
  try {
    await pullOrders(a);
  } catch (err) {
    console.error('ebay orders', err);
    out.orders_error = String(err);
  }
  try {
    out.orders_refreshed = await refreshOrders();
  } catch (err) {
    console.error('ebay order refresh', err);
    out.refresh_error = String(err);
  }
  try {
    out.returns = await checkRefunds();
  } catch (err) {
    console.error('ebay refunds', err);
    out.returns_error = String(err);
  }
  try {
    out.offers = await pullOffers(a);
  } catch (err) {
    console.error('ebay offers', err);
    out.offers_error = String(err);
  }
  try {
    out.messages = await pullMessages(a);
  } catch (err) {
    console.error('ebay messages', err);
    out.messages_error = String(err);
  }
  try {
    out.tracking_sent = await retryTracking();
  } catch (err) {
    console.error('ebay tracking retry', err);
    out.tracking_error = String(err);
  }
  try {
    Object.assign(out, await followUps(a));
  } catch (err) {
    console.error('ebay follow-ups', err);
    out.followups_error = String(err);
  }
  const { data: dirty } = await db.from('shop_listings').select('id').eq('ebay_dirty', true).order('updated_at').limit(40);
  let synced = 0;
  for (const d of dirty ?? []) if ((await syncListing(d.id, a)).ok) synced++;
  return { ...out, dirty: dirty?.length ?? 0, synced };
}

// ---- Ledger (signed-in partner) ----

async function status() {
  if (!configured()) return { configured: false, connected: false };
  const a = await account();
  const base = {
    configured: true,
    sandbox: SANDBOX,
    connected: !!a.refresh_token,
    ebay_user: a.ebay_user,
    connected_at: a.connected_at,
    envelope_policy_id: a.envelope_policy_id,
    package_policy_id: a.package_policy_id,
    payment_policy_id: a.payment_policy_id,
    return_policy_id: a.return_policy_id,
    markup_percent: Number(a.markup_percent),
    list_by_default: a.list_by_default,
    default_condition: a.default_condition,
    orders_checked_at: a.orders_checked_at,
    thanks_enabled: a.thanks_enabled,
    thanks_message: a.thanks_message,
    feedback_enabled: a.feedback_enabled,
    feedback_comment: a.feedback_comment,
    item_url: ITEM_URL,
    can_message: !!a.scopes?.includes(MESSAGE_SCOPE),
  };
  if (!a.refresh_token) return base;
  try {
    return { ...base, policies: await fillPolicies(a) };
  } catch (err) {
    return { ...base, error: err instanceof Error ? err.message : String(err) };
  }
}

async function partnerAction(req: Request, b: Record<string, unknown>) {
  const asUser = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
    global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } },
  });
  const { data: { user } } = await asUser.auth.getUser();
  if (!user?.email) return json({ error: 'Sign in first' }, 401);
  const { data: me } = await db.from('partners').select('id').ilike('email', user.email).maybeSingle();
  if (!me) return json({ error: 'Not a partner' }, 403);

  if (b.action === 'status') return json(await status());
  if (!configured()) return json({ error: 'eBay keys aren’t set up yet' }, 400);

  if (b.action === 'connect') {
    // Keep the message permission on a reconnect once it has been given; ask for it when tapped.
    const a = await account();
    const messages = b.messages === true || !!a.scopes?.includes(MESSAGE_SCOPE);
    const state = crypto.randomUUID() + (messages ? '.m' : '');
    await saveAccount({ oauth_state: state });
    const scope = messages ? `${SCOPES} ${MESSAGE_SCOPE}` : SCOPES;
    const url = `${AUTH}/oauth2/authorize?` + new URLSearchParams({ client_id: CLIENT_ID, redirect_uri: RUNAME, response_type: 'code', scope, state, prompt: 'login' });
    return json({ url });
  }

  if (b.action === 'watchers') return json(await watchers());
  if (b.action === 'watcher_offer' && typeof b.id === 'string') {
    return json(await watcherOffer(b.id, Number(b.price_cents), typeof b.message === 'string' ? b.message : '', me.id));
  }

  if (b.action === 'disconnect') {
    await saveAccount({ refresh_token: null, refresh_expires_at: null, access_token: null, access_expires_at: null, ebay_user: null, connected_at: null, scopes: null });
    return json({ ok: true });
  }

  if (b.action === 'settings') {
    const fields: Partial<Account> = {};
    for (const k of ['envelope_policy_id', 'package_policy_id', 'payment_policy_id', 'return_policy_id'] as const) {
      if (typeof b[k] === 'string' && b[k]) fields[k] = (b[k] as string).slice(0, 40);
    }
    if (b.markup_percent != null) {
      const m = Number(b.markup_percent);
      if (!(m >= 0 && m <= 100)) return json({ error: 'Markup must be 0 to 100%' }, 400);
      fields.markup_percent = Math.round(m * 100) / 100;
    }
    if (typeof b.list_by_default === 'boolean') fields.list_by_default = b.list_by_default;
    if (typeof b.default_condition === 'string' && CONDITION[b.default_condition]) fields.default_condition = b.default_condition;
    if (typeof b.thanks_enabled === 'boolean') fields.thanks_enabled = b.thanks_enabled;
    if (typeof b.feedback_enabled === 'boolean') fields.feedback_enabled = b.feedback_enabled;
    if (typeof b.thanks_message === 'string') {
      const t = b.thanks_message.trim();
      if (t.length < 10 || t.length > 2000) return json({ error: 'The thank-you message must be 10 to 2,000 characters' }, 400);
      // eBay blocks links and contact details in member messages.
      if (/https?:\/\/|www\.|\.com\b|@[a-z0-9-]+\./i.test(t)) return json({ error: 'eBay doesn’t allow links, websites or email addresses in messages to buyers' }, 400);
      fields.thanks_message = t;
    }
    if (typeof b.feedback_comment === 'string') {
      const t = b.feedback_comment.trim();
      if (!t || t.length > 80) return json({ error: 'Feedback must be 1 to 80 characters' }, 400);
      fields.feedback_comment = t;
    }
    const { error } = await saveAccount(fields);
    if (error) return json({ error: error.message }, 500);
    // Price or policy changes reach every eBay listing.
    if (fields.markup_percent != null || fields.envelope_policy_id || fields.package_policy_id || fields.payment_policy_id || fields.return_policy_id) {
      await db.from('shop_listings').update({ ebay_dirty: true }).eq('ebay', true).eq('status', 'live');
    }
    return json({ ok: true });
  }

  if (b.action === 'list_all') {
    // Every live single on the site that isn't on eBay yet; the trigger sends each one up.
    const a = await account();
    const { data: rows } = await db.from('shop_listings').select('id, ebay_condition')
      .eq('status', 'live').eq('category', 'single').gt('quantity', 0).eq('ebay', false);
    for (const r of rows ?? []) {
      await db.from('shop_listings').update({ ebay: true, ebay_condition: r.ebay_condition ?? a.default_condition }).eq('id', r.id);
    }
    return json({ ok: true, count: rows?.length ?? 0 });
  }

  if (b.action === 'sync' && typeof b.id === 'string') return json(await syncListing(b.id));
  return json({ error: 'Unknown action' }, 400);
}

// ---- Offers to watchers (Negotiation API) ----
// eBay never says who watches a listing. It does say which listings have someone interested (watching
// it, or left it in their cart), and sends a lower price to all of them at once on request.

/** Live shop cards on eBay that have someone interested, with the offers already sent on each. */
async function watchers() {
  const ids: string[] = [];
  for (let offset = 0; offset < 2000; offset += 200) {
    const r = await ebay('GET', `/sell/negotiation/v1/find_eligible_items?limit=200&offset=${offset}`, undefined, [204]);
    const page = ((r?.eligibleItems ?? []) as { listingId?: string }[]).map((i) => i.listingId).filter(Boolean) as string[];
    ids.push(...page);
    if (page.length < 200 || !r?.next) break;
  }
  const a = await account();
  const cards: Record<string, unknown>[] = [];
  for (let i = 0; i < ids.length; i += 100) {
    const { data } = await db.from('shop_listings')
      .select('id, title, set_name, card_number, variant, inventory_no, price, ebay_round_half, photos, ebay_listing_id, status')
      .in('ebay_listing_id', ids.slice(i, i + 100));
    for (const l of data ?? []) {
      if (l.status !== 'live') continue;
      cards.push({ id: l.id, title: l.title, set_name: l.set_name, card_number: l.card_number, variant: l.variant, inventory_no: l.inventory_no, photo: l.photos?.[0] ?? null, item_id: l.ebay_listing_id, ebay_cents: ebayCents(l, a) });
    }
  }
  const since = new Date(Date.now() - 60 * 86400e3).toISOString();
  const { data: sent } = await db.from('ebay_watcher_offers').select('*').gt('created_at', since).order('created_at', { ascending: false }).limit(200);
  return { cards, sent: sent ?? [], interested: ids.length };
}

/** Send a lower price on one card to everyone watching it on eBay. */
async function watcherOffer(id: string, priceCents: number, message: string, by: string) {
  const { data: l } = await db.from('shop_listings').select('id, title, price, ebay_round_half, ebay_listing_id, status, quantity').eq('id', id).maybeSingle();
  if (!l?.ebay_listing_id || l.status !== 'live') return { error: 'That card isn’t live on eBay' };
  const list = ebayCents(l, await account());
  if (!Number.isInteger(priceCents) || priceCents < 100) return { error: 'Pick a price' };
  // eBay wants at least 5% off.
  if (priceCents > Math.floor(list * 0.95)) return { error: `The offer has to be at least 5% under the eBay price (${money(list)})` };
  const text = message.trim();
  if (text.length > 2000) return { error: 'Keep the message under 2,000 characters' };
  if (/https?:\/\/|www\.|\.com\b|@[a-z0-9-]+\./i.test(text)) return { error: 'eBay doesn’t allow links, websites or email addresses in messages to buyers' };
  let out: any;
  try {
    out = await ebay('POST', '/sell/negotiation/v1/send_offer_to_interested_buyers', {
      allowCounterOffer: false,
      ...(text ? { message: text } : {}),
      offeredItems: [{ listingId: l.ebay_listing_id, price: { value: (priceCents / 100).toFixed(2), currency: 'USD' }, quantity: 1 }],
    });
  } catch (err) {
    const e = err as Error & { ids?: number[] };
    const known: Record<number, string> = {
      150018: 'This card already has an offer open on eBay. Wait until it’s answered or expires.',
      150019: 'An offer to watchers of this card is already out. eBay allows one at a time.',
      150020: 'Nobody is watching this card on eBay any more.',
      150022: 'eBay’s limit on offers for this card is reached for now.',
      150023: 'eBay’s limit on offers to watchers is reached for now. Try again tomorrow.',
    };
    const hit = e.ids?.find((x) => known[x]);
    return { error: hit ? known[hit] : e.message };
  }
  const buyers = Array.isArray(out?.offers) ? out.offers.length : null;
  const { error } = await db.from('ebay_watcher_offers').insert({ listing_id: l.id, item_id: l.ebay_listing_id, price_cents: priceCents, list_cents: list, message: text || null, buyers, sent_by: by });
  if (error) console.error('watcher offer save', l.id, error.message);
  return { ok: true, buyers };
}

// ---- eBay callbacks ----

async function oauthCallback(url: URL) {
  const back = (q: string) => Response.redirect(`${LEDGER_URL}/?tab=shop&ebay=${q}`, 302);
  const code = url.searchParams.get('code'), state = url.searchParams.get('state');
  const a = await account();
  if (!code || !state || state !== a.oauth_state) return back('failed');
  try {
    const t = await tokenCall({ grant_type: 'authorization_code', code, redirect_uri: RUNAME });
    await saveAccount({
      oauth_state: null,
      access_token: t.access_token,
      access_expires_at: later(t.expires_in),
      refresh_token: t.refresh_token ?? null,
      refresh_expires_at: t.refresh_token_expires_in ? later(t.refresh_token_expires_in) : null,
      connected_at: new Date().toISOString(),
      scopes: state.endsWith('.m') ? `${SCOPES} ${MESSAGE_SCOPE}` : SCOPES,
    });
    const fresh = await account();
    const who = await fetch(`${SANDBOX ? 'https://apiz.sandbox.ebay.com' : 'https://apiz.ebay.com'}/commerce/identity/v1/user/`, {
      headers: { Authorization: `Bearer ${t.access_token}` },
    }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    if (who?.username) await saveAccount({ ebay_user: who.username });
    await fillPolicies(fresh).catch((err) => console.error('ebay policies', err));
    await ensureLocation(fresh).catch((err) => console.error('ebay location', err));
    // Anything turned on before eBay was connected goes up on the next tick.
    return back('connected');
  } catch (err) {
    console.error('ebay oauth', err);
    return back('failed');
  }
}

// eBay signs each deletion notice (X-EBAY-SIGNATURE: base64 JSON { kid, signature }, ECDSA P-256 over
// the raw body with SHA-1). Without this check anyone could post a fake notice and wipe a buyer's
// ship-to address off an unshipped order. Deno's WebCrypto has no ECDSA with SHA-1, so the SHA-1
// digest is made with WebCrypto and the signature checked with @noble/curves.
const ebayKeys = new Map<string, Uint8Array>();
let appToken: { token: string; until: number } | null = null;

/** eBay's public key for this kid, as the raw uncompressed P-256 point (the end of the SPKI). */
async function ebayPublicKey(kid: string): Promise<Uint8Array> {
  const hit = ebayKeys.get(kid);
  if (hit) return hit;
  if (!appToken || appToken.until < Date.now() + 60_000) {
    const t = await tokenCall({ grant_type: 'client_credentials', scope: 'https://api.ebay.com/oauth/api_scope' });
    appToken = { token: t.access_token, until: Date.now() + t.expires_in * 1000 };
  }
  const r = await fetch(`${API}/commerce/notification/v1/public_key/${encodeURIComponent(kid)}`, {
    headers: { Authorization: `Bearer ${appToken.token}` },
  });
  if (!r.ok) throw new Error(`public key ${r.status}`);
  const { key: pem } = await r.json();
  const b64 = String(pem).replace(/-----(BEGIN|END) PUBLIC KEY-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const point = der.slice(der.length - 65);
  if (point[0] !== 4) throw new Error('unexpected public key format');
  ebayKeys.set(kid, point);
  return point;
}

async function ebaySigned(header: string | null, raw: string, parsed: unknown): Promise<boolean> {
  if (!header) return false;
  try {
    const h = JSON.parse(atob(header));
    if (!h?.kid || !h?.signature) return false;
    const key = await ebayPublicKey(String(h.kid));
    const sig = Uint8Array.from(atob(String(h.signature)), (c) => c.charCodeAt(0)); // DER
    const check = async (text: string) => {
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text)));
      return p256.verify(sig, digest, key, { prehash: false, lowS: false });
    };
    if (await check(raw)) return true;
    // eBay's own SDKs check the re-serialized JSON, so accept that form too.
    return await check(JSON.stringify(parsed));
  } catch (err) {
    console.error('ebay signature', (err as Error).message);
    return false;
  }
}

async function deletionChallenge(code: string) {
  const bytes = new TextEncoder().encode(code + VERIFY_TOKEN + ENDPOINT);
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))).map((b) => b.toString(16).padStart(2, '0')).join('');
  return json({ challengeResponse: hash });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  const url = new URL(req.url);

  if (req.method === 'GET') {
    const challenge = url.searchParams.get('challenge_code');
    if (challenge) return deletionChallenge(challenge);
    if (url.searchParams.has('code') || url.searchParams.has('error')) return oauthCallback(url);
    // Declined on eBay's consent page.
    if (url.searchParams.has('state')) return Response.redirect(`${LEDGER_URL}/?tab=shop&ebay=declined`, 302);
    return json({ error: 'Not found' }, 404);
  }
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);

  const rawBody = await req.text().catch(() => '');
  const b = (() => { try { return JSON.parse(rawBody); } catch { return {}; } })();

  // Database trigger and cron.
  const hub = req.headers.get('x-hub-token');
  if (hub) {
    const { data: ok } = await db.rpc('shop_sync_token_ok', { p_token: hub });
    if (ok !== true) return json({ error: 'Forbidden' }, 403);
    if (!configured()) return json({ skipped: 'not configured' });
    if (b.action === 'sync' && typeof b.id === 'string') return json(await syncListing(b.id));
    if (b.action === 'tick') return json(await tick());
    if (b.action === 'offer_respond' && typeof b.id === 'string') return json(await respondOffer(b.id));
    if (b.action === 'message_reply' && typeof b.id === 'string') return json(await replyMessage(b.id));
    // Re-read the last `days` of messages (up to 30), filling in photos on ones already pulled.
    if (b.action === 'messages' && typeof b.days === 'number') return json({ added: await pullMessages(await account(), b.days) });
    if (b.action === 'fulfill' && typeof b.id === 'string') return json(await sendTracking(b.id));
    return json({ error: 'Unknown action' }, 400);
  }

  // eBay marketplace account deletion: we keep buyer usernames and ship-to addresses on eBay orders.
  if (b?.metadata?.topic === 'MARKETPLACE_ACCOUNT_DELETION') {
    const username = b?.notification?.data?.username;
    // Unsigned or forged notices are acknowledged (so eBay never sees the endpoint as failing)
    // but change nothing.
    if (!(await ebaySigned(req.headers.get('x-ebay-signature'), rawBody, b))) {
      console.error('ebay deletion notice: signature check failed, ignored');
      return new Response(null, { status: 204 });
    }
    if (username) {
      await db.from('ebay_orders').update({ buyer: null, ship_to: null }).eq('buyer', username);
      await db.from('shop_offers').update({ buyer_name: 'eBay buyer', note: null }).eq('source', 'ebay').eq('buyer_name', username);
      await db.from('ebay_messages').delete().eq('sender', username);
    }
    return new Response(null, { status: 204 });
  }

  if (req.headers.get('Authorization')) return partnerAction(req, b);
  return json({ error: 'Forbidden' }, 403);
});
