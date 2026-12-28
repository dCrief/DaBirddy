/**
 * Deal links (dabirddy.com/cards/deal.html?d=<token>). Anonymous; deploy with --no-verify-jwt.
 *
 * A partner sends a deal sheet from the ledger as a link: the deal_offers row holds a snapshot
 * of the sheet (cards, marked-up photos in the deal-photos bucket, payment, shipping, terms).
 *
 *   GET  ?d=<token>  -> the deal for the page, and whether it's still open
 *   POST { token, choice: 'delivery'|'gs'|'deal', name, email, pay_app?, pay_handle?, note? }
 *        -> accepts the deal, emails the other side a receipt (copy to the shop), pings the ledger
 *   POST { action: 'delete', id } with a partner's ledger login (Authorization: Bearer <jwt>)
 *        -> deletes the deal link and its photos (test deals, mistakes)
 *
 * When we're buying (snapshot.purchase) they choose: the full amount paid on delivery, or paid
 * now by PayPal/Venmo Goods & Services, where they receive the amount less the G&S fee.
 */

import { corsHeaders, json } from '../_shared/shop.ts';
import { db } from '../_shared/cards.ts';
import { notifyLedger } from '../_shared/push.ts';
import { esc, send, usd } from '../_shared/mail.ts';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const photoUrl = (path: string) => db.storage.from('deal-photos').getPublicUrl(path).data.publicUrl;
const PAGE = 'https://dabirddy.com/cards/deal.html';

type Card = { name: string; details: string; condition: string; value_cents: number; photo: string | null };
type Photo = { path: string; caption: string };
type SideSnap = { side: 'us' | 'them'; who: string; verb: string; by_photo: boolean; total_cents: number; cards: Card[]; photos: Photo[] };
type Snapshot = {
  deal_no: string; title: string; us: string; them: string; sides: SideSnap[]; purchase: boolean; amount_cents: number;
  options: { delivery: number; gs_paypal: number; gs_venmo: number } | null;
  we_pay: boolean; they_pay: boolean; pay_app: 'paypal' | 'venmo' | null; pay_handle: string;
  payment: { headline: string; lines: string[] }; shipping: string[]; dates: [string, string][]; terms: string[];
};
type Row = {
  id: string; token: string; deal_no: string; snapshot: Snapshot; amount_cents: number | null; expires_at: string | null;
  status: string; accepted_at: string | null; choice: string | null; paid_cents: number | null; seller_name: string | null;
  seller_email: string | null; pay_app: string | null; pay_handle: string | null; seller_note: string | null;
};

const appName = (a: string | null) => (a === 'venmo' ? 'Venmo' : a === 'paypal' ? 'PayPal' : '');

/** The snapshot with photo paths turned into URLs, for the page. */
function forPage(s: Snapshot) {
  return {
    ...s,
    sides: s.sides.map((x) => ({
      ...x,
      cards: x.cards.map((c) => ({ ...c, photo: c.photo ? photoUrl(c.photo) : null })),
      photos: x.photos.map((p) => ({ url: photoUrl(p.path), caption: p.caption })),
    })),
  };
}

const isExpired = (r: Pick<Row, 'expires_at'>) => !!r.expires_at && new Date(r.expires_at) < new Date();
const statusOf = (r: Row) => (r.status === 'open' && isExpired(r) ? 'expired' : r.status);

// The ledger calls the delete action from its own origin with the partner's login, so those
// requests may come from anywhere; the login is what's checked, not the origin.
const ledgerCors = (req: Request) => ({
  'Access-Control-Allow-Origin': req.headers.get('Origin') ?? '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Vary': 'Origin',
});
const ledgerJson = (req: Request, body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...ledgerCors(req), 'Content-Type': 'application/json' } });

/** Delete a deal link (and its photos) for a signed-in partner. */
async function deleteDeal(req: Request, id: unknown) {
  const jwt = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
  const { data: u } = await db.auth.getUser(jwt);
  const email = u?.user?.email?.toLowerCase();
  if (!email) return ledgerJson(req, { error: 'Sign in again' }, 401);
  const { data: partner } = await db.from('partners').select('id').eq('email', email).maybeSingle();
  if (!partner) return ledgerJson(req, { error: 'Not a partner' }, 403);
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) return ledgerJson(req, { error: 'No deal' }, 400);
  const { data: r } = await db.from('deal_offers').select('id, deal_no, snapshot').eq('id', id).maybeSingle<Pick<Row, 'id' | 'deal_no' | 'snapshot'>>();
  if (!r) return ledgerJson(req, { ok: true, gone: true });
  const paths = (r.snapshot?.sides ?? []).flatMap((x) => [...x.photos.map((p) => p.path), ...x.cards.map((c) => c.photo).filter((p): p is string => !!p)]);
  if (paths.length) await db.storage.from('deal-photos').remove(paths);
  const { error } = await db.from('deal_offers').delete().eq('id', id);
  if (error) return ledgerJson(req, { error: error.message }, 500);
  console.log('deal deleted', r.deal_no, 'by', email);
  return ledgerJson(req, { ok: true });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    const origin = req.headers.get('Origin') ?? '';
    const shop = /^https:\/\/(www\.)?dabirddy\.com$/.test(origin);
    return new Response(null, { headers: shop ? corsHeaders(req) : ledgerCors(req) });
  }

  if (req.method === 'GET') {
    const token = new URL(req.url).searchParams.get('d') ?? '';
    if (!/^[0-9a-f]{64}$/.test(token)) return json(req, { error: 'Not found' }, 404);
    const { data: r } = await db.from('deal_offers').select('*').eq('token', token).maybeSingle<Row>();
    if (!r) return json(req, { error: 'Not found' }, 404);
    return json(req, {
      status: statusOf(r),
      expires_at: r.expires_at,
      deal: forPage(r.snapshot),
      accepted: r.status === 'accepted'
        ? { at: r.accepted_at, choice: r.choice, paid_cents: r.paid_cents, name: r.seller_name, pay_app: r.pay_app, pay_handle: r.pay_handle }
        : null,
    }, 200, { 'Cache-Control': 'no-store' });
  }

  if (req.method !== 'POST') return json(req, { error: 'Method not allowed' }, 405);
  const b = await req.json().catch(() => ({}));
  if (b.action === 'delete') return deleteDeal(req, b.id);
  const token = str(b.token, 64);
  if (!/^[0-9a-f]{64}$/.test(token)) return json(req, { error: 'This link isn’t complete.' }, 400);
  const { data: r } = await db.from('deal_offers').select('*').eq('token', token).maybeSingle<Row>();
  if (!r) return json(req, { error: 'We couldn’t find this deal.' }, 404);
  const st = statusOf(r);
  if (st === 'accepted') return json(req, { error: 'You already accepted this deal. Check your email for the receipt.' }, 409);
  if (st === 'cancelled') return json(req, { error: 'This offer was withdrawn. Message us if you still want to make a deal.' }, 409);
  if (st === 'expired') return json(req, { error: 'This offer has expired. Message us and we’ll send a fresh one.' }, 409);

  const s = r.snapshot;
  const name = str(b.name, 80), email = str(b.email, 120).toLowerCase(), note = str(b.note, 500) || null;
  if (!name) return json(req, { error: 'Add your name' }, 400);
  if (!EMAIL.test(email)) return json(req, { error: 'Add your email so we can send your receipt' }, 400);

  let choice: 'delivery' | 'gs' | 'deal' = 'deal';
  let paid = r.amount_cents ?? 0;
  let app: 'paypal' | 'venmo' | null = null;
  let handle: string | null = null;
  if (s.purchase && s.options) {
    if (b.choice !== 'delivery' && b.choice !== 'gs') return json(req, { error: 'Pick how you want to be paid' }, 400);
    choice = b.choice;
    if (b.pay_app !== 'paypal' && b.pay_app !== 'venmo') return json(req, { error: 'Pick PayPal or Venmo' }, 400);
    app = b.pay_app;
    paid = choice === 'delivery' ? s.options.delivery : app === 'venmo' ? s.options.gs_venmo : s.options.gs_paypal;
  } else if (s.we_pay && s.pay_app) {
    app = b.pay_app === 'venmo' || b.pay_app === 'paypal' ? b.pay_app : s.pay_app;
  }
  if (s.we_pay) {
    handle = str(b.pay_handle, 120);
    if (!handle) return json(req, { error: `Add your ${appName(app) || 'payment'} ${app === 'venmo' ? '@username' : 'email or @username'} so we know where to send the money` }, 400);
  }

  const { data: done, error } = await db.from('deal_offers').update({
    status: 'accepted', accepted_at: new Date().toISOString(), choice, paid_cents: paid,
    seller_name: name, seller_email: email, pay_app: app, pay_handle: handle, seller_note: note,
  }).eq('id', r.id).eq('status', 'open').select('*').maybeSingle<Row>();
  if (error || !done) return json(req, { error: 'Couldn’t accept the deal. Please try again.' }, 500);

  const sent = await receipt(done);
  await db.from('deal_offers').update(sent ? { email_sent_at: new Date().toISOString(), email_error: null } : { email_error: 'The receipt email didn’t go through' }).eq('id', r.id);
  await notifyLedger('offers', {
    title: `Deal ${r.deal_no} accepted`,
    body: `${name}: ${s.purchase ? `${choiceLine(done)}, ${usd(paid)}` : s.payment.headline}${handle ? ` → ${appName(app)} ${handle}` : ''}`,
    tag: `deal-${r.deal_no}`,
    url: '/', // the Ledger tab, where accepted deals show at the top
  });
  console.log('deal accepted', r.deal_no, choice, sent ? 'emailed' : 'email failed');
  return json(req, { ok: true, emailed: sent });
});

function choiceLine(r: Row) {
  if (r.choice === 'delivery') return 'Paid on delivery';
  if (r.choice === 'gs') return `Paid now by ${appName(r.pay_app)} Goods & Services`;
  return 'Accepted';
}

/** Payment lines for the receipt, in words for the other side ("you"). */
function paymentLines(r: Row): string[] {
  const s = r.snapshot;
  const where = r.pay_handle ? ` to ${appName(r.pay_app)} ${r.pay_handle}`.replace('  ', ' ') : '';
  if (s.purchase && s.options) {
    if (r.choice === 'delivery') {
      return [`${s.us} pays you ${usd(s.options.delivery)}${where} once your cards arrive (tracking shows delivered and we've checked them).`, 'No fees come out of this amount.'];
    }
    return [
      `${s.us} sends ${usd(s.amount_cents)} by ${appName(r.pay_app)} Goods & Services${where} before you ship.`,
      `After ${appName(r.pay_app)}'s G&S fee you receive about ${usd(r.paid_cents ?? 0)}.`,
    ];
  }
  const out = [s.payment.headline, ...s.payment.lines];
  if (s.we_pay && r.pay_handle) out.push(`We'll send it${where}.`);
  return out;
}

async function receipt(r: Row): Promise<boolean> {
  const s = r.snapshot;
  const first = (r.seller_name ?? '').split(/\s+/)[0] || 'there';
  const link = `${PAGE}?d=${r.token}`;
  const sideHtml = s.sides.map((x) => {
    const items = x.by_photo
      ? `<p style="margin:4px 0;color:#333">The cards circled in the photos${x.total_cents ? ` (${usd(x.total_cents)})` : ''}</p>` +
        x.photos.map((p) => `<img src="${esc(photoUrl(p.path))}" width="240" style="border-radius:8px;margin:6px 6px 0 0;display:inline-block" alt="">`).join('')
      : `<table style="width:100%;border-collapse:collapse">${x.cards.map((c) =>
          `<tr><td style="padding:6px 0;border-bottom:1px solid #eee"><b>${esc(c.name)}</b>${c.details || c.condition ? `<br><span style="color:#666;font-size:13px">${esc([c.details, c.condition].filter(Boolean).join(' · '))}</span>` : ''}</td>` +
          `<td style="padding:6px 0;border-bottom:1px solid #eee;text-align:right">${c.value_cents ? usd(c.value_cents) : ''}</td></tr>`).join('')}</table>`;
    return `<h2 style="font-size:15px;margin:18px 0 4px">${esc(x.who)} ${esc(x.verb)}</h2>${items}`;
  }).join('');
  const pay = paymentLines(r);
  const list = (title: string, lines: string[]) => lines.length
    ? `<h2 style="font-size:15px;margin:18px 0 4px">${esc(title)}</h2><ul style="margin:0;padding-left:18px;color:#333;line-height:1.5">${lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`
    : '';
  const dates = s.dates.map(([k, v]) => `${k}: ${v}`);
  const html = `<!doctype html><html><body style="margin:0;background:#f4f4f5;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#111">
<div style="max-width:560px;margin:0 auto;padding:24px 16px"><div style="background:#fff;border-radius:14px;padding:28px 24px">
<div style="font-size:24px;font-weight:800">DaBirddy</div>
<h1 style="font-size:20px;margin:18px 0 6px">Deal ${esc(s.deal_no)} accepted</h1>
<p style="margin:0;color:#333;line-height:1.5">Thanks, ${esc(first)}! Here's your receipt for the deal you accepted on ${new Date(r.accepted_at ?? Date.now()).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' })}.</p>
${s.purchase && s.options ? `<p style="margin:14px 0 0;padding:12px 14px;background:#f4f4f5;border-radius:10px"><b>${esc(choiceLine(r))}: ${usd(r.paid_cents ?? 0)}</b></p>` : ''}
${sideHtml}
${list('Payment', pay)}
${list('Shipping', s.shipping)}
${list('Dates', dates)}
${list('Terms', s.terms)}
${r.seller_note ? `<p style="margin:14px 0 0;color:#444">Your note: “${esc(r.seller_note)}”</p>` : ''}
<p style="margin:20px 0 0"><a href="${esc(link)}" style="color:#e11d48">See the deal online</a></p>
<p style="margin:16px 0 0;color:#444;line-height:1.5">Questions? Just reply to this email.</p>
</div><p style="text-align:center;color:#888;font-size:12px;margin-top:14px"><a href="https://dabirddy.com/cards" style="color:#888">dabirddy.com/cards</a></p></div></body></html>`;
  const text = [
    `Deal ${s.deal_no} accepted`, '', `Thanks, ${first}! Here's your receipt.`, '',
    ...(s.purchase && s.options ? [`${choiceLine(r)}: ${usd(r.paid_cents ?? 0)}`, ''] : []),
    ...s.sides.flatMap((x) => [`${x.who} ${x.verb}:`, ...(x.by_photo ? ['  The cards circled in the photos'] : x.cards.map((c) => `  - ${c.name}${c.value_cents ? ` ${usd(c.value_cents)}` : ''}`)), '']),
    'Payment:', ...pay.map((l) => `  ${l}`), '',
    ...(s.shipping.length ? ['Shipping:', ...s.shipping.map((l) => `  ${l}`), ''] : []),
    ...dates, ...(dates.length ? [''] : []),
    ...(s.terms.length ? ['Terms:', ...s.terms.map((l) => `  - ${l}`), ''] : []),
    `See the deal: ${link}`, '', 'Questions? Just reply to this email.',
  ].join('\n');
  const subject = `Deal ${s.deal_no} accepted: your receipt`;
  const ok = await send(r.seller_email!, subject, html, text);
  // A copy for us, so the receipt is on file in the shop inbox too.
  const { data: set } = await db.from('shop_settings').select('from_email').eq('id', 1).maybeSingle();
  if (set?.from_email) await send(set.from_email, `[Copy] ${subject} (${r.seller_name}, ${r.seller_email})`, html, text);
  return ok;
}
