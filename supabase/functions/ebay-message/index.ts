/**
 * /ebay-message — send another message in an eBay conversation from the Partner Ledger.
 *
 * The first answer to a buyer's message goes through ebay_messages.reply and the `ebay` function. This
 * one is for anything after that: a follow-up when the buyer's newest message is already answered.
 * It is sent to eBay while the partner waits, then kept on the buyer's newest message
 * (ebay_messages.followups: [{ id, text, media, at, by }]). Nothing is saved when eBay refuses it;
 * the reason goes back to the app, which keeps the draft.
 *
 * A buyer who has only made an offer has no message to answer: then the app sends the offer's id, and
 * it goes out as a message to someone with a Best Offer on the item (kept on shop_offers.followups).
 * eBay takes those only while the item is listed, up to 1,000 characters, without photos.
 *
 * When eBay's older ways refuse (the listing has ended, or the buyer has no open message to answer),
 * it goes out through eBay's Message API instead, which can start a conversation with any eBay
 * member about a listing. That needs the commerce.message permission: eBay connected (or reconnected)
 * from Shop settings after that permission was added (2026-12-29).
 *
 * A buyer who bought something but never sent a message: the app sends the order's id (Sold on
 * eBay → Message buyer). It goes out as a message about their order (eBay takes that for a buyer of
 * the item), else through the Message API. Kept on ebay_orders.messages.
 *
 * Caller: signed-in partner: { id (ebay_messages.id), key (uuid, once per draft), text, media: [{ url, name }] }
 *                         or { offer (shop_offers.id), key, text }
 *                         or { order (ebay_orders.order_id), key, text }
 * Secrets (shared with `ebay`): EBAY_CLIENT_ID, EBAY_CLIENT_SECRET, optional EBAY_ENV=sandbox.
 */

import { createClient } from 'npm:@supabase/supabase-js@2';
import { XMLParser } from 'npm:fast-xml-parser@4.5.0';

const URL_BASE = Deno.env.get('SUPABASE_URL')!;
const db = createClient(URL_BASE, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
const SANDBOX = Deno.env.get('EBAY_ENV') === 'sandbox';
const API = SANDBOX ? 'https://api.sandbox.ebay.com' : 'https://api.ebay.com';
const MEDIA_API = SANDBOX ? 'https://apim.sandbox.ebay.com' : 'https://apim.ebay.com';
const PHOTO_BASE = `${URL_BASE}/storage/v1/object/public/shop-photos/`;
const MAX_PHOTOS = 5;
const MAX_TEXT = 2000;
const MAX_OFFER_TEXT = 1000;

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

type Media = { url: string; name: string | null };
type Followup = { id: string; text: string; media: Media[]; at: string; by: string };

/** The eBay sign-in the `ebay` function keeps, refreshed here when it has run out. */
async function accessToken(): Promise<string> {
  const { data: a, error } = await db.from('ebay_account').select('refresh_token, access_token, access_expires_at').eq('id', 1).single();
  if (error) throw error;
  if (!a.refresh_token) throw new Error('eBay isn’t connected');
  if (a.access_token && a.access_expires_at && Date.parse(a.access_expires_at) > Date.now() + 120_000) return a.access_token;
  const r = await fetch(`${API}/identity/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: 'Basic ' + btoa(`${Deno.env.get('EBAY_CLIENT_ID')}:${Deno.env.get('EBAY_CLIENT_SECRET')}`),
    },
    // No scope: the new token carries everything the account was connected with.
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: a.refresh_token }),
  });
  const t = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`eBay sign-in failed: ${t.error_description ?? t.error ?? r.status}`);
  await db.from('ebay_account').update({ access_token: t.access_token, access_expires_at: new Date(Date.now() + t.expires_in * 1000).toISOString() }).eq('id', 1);
  return t.access_token;
}

/** eBay said no (as opposed to no answer at all): nothing was sent, so another way can be tried. */
class Refused extends Error {}

const xml = new XMLParser({ ignoreAttributes: true, parseTagValue: false, isArray: (name) => name === 'Errors' });

async function trading(token: string, call: string, inner: string): Promise<void> {
  const r = await fetch(`${API}/ws/api.dll`, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/xml',
      'X-EBAY-API-CALL-NAME': call,
      'X-EBAY-API-SITEID': '0',
      'X-EBAY-API-COMPATIBILITY-LEVEL': '1271',
      'X-EBAY-API-IAF-TOKEN': token,
    },
    body: `<?xml version="1.0" encoding="utf-8"?><${call}Request xmlns="urn:ebay:apis:eBLBaseComponents"><ErrorLanguage>en_US</ErrorLanguage><WarningLevel>High</WarningLevel>${inner}</${call}Request>`,
  });
  const out = xml.parse(await r.text())?.[`${call}Response`];
  if (!out) throw new Error(`eBay didn’t answer (${r.status}). Check the conversation on eBay before sending it again.`);
  if (out.Ack === 'Failure' || out.Ack === 'PartialFailure') {
    const errs = (out.Errors ?? []) as { LongMessage?: string; ShortMessage?: string; SeverityCode?: string }[];
    throw new Refused(errs.filter((e) => e.SeverityCode !== 'Warning').map((e) => e.LongMessage || e.ShortMessage).join(' ') || `${call} failed`);
  }
  // The bidder call also answers for each message in it.
  const each = out[`${call}ResponseContainer`];
  if (each && ['Failure', 'PartialFailure'].includes((Array.isArray(each) ? each[0] : each).Ack)) throw new Refused('eBay refused the message without saying why');
}

/**
 * Try each way in turn until eBay takes one. When none is taken, returns why the last was refused:
 * the last way (the Message API) is the one that works for anyone, so its reason is the useful one.
 */
async function sendFirst(ref: string, ways: (() => Promise<void>)[]): Promise<string | null> {
  let last: Refused | null = null;
  for (const way of ways) {
    try {
      await way();
      return null;
    } catch (err) {
      if (!(err instanceof Refused)) throw err;
      console.error('ebay follow-up refused', ref, err.message);
      last = err;
    }
  }
  return last?.message ?? 'no way to send it';
}

/** eBay's Message API: a new message to any member, tied to the listing when eBay still has it. */
async function messageApi(token: string, to: string, body: string, itemId: string | null, media: { url: string; name: string }[] = []): Promise<void> {
  const send = async (withItem: boolean): Promise<{ id?: number; text: string } | null> => {
    const r = await fetch(`${API}/commerce/message/v1/send_message`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US' },
      body: JSON.stringify({
        otherPartyUsername: to,
        messageText: body,
        emailCopyToSender: true,
        ...(withItem && itemId ? { reference: { referenceId: itemId, referenceType: 'LISTING' } } : {}),
        ...(media.length ? { messageMedia: media.map((m) => ({ mediaName: m.name, mediaType: 'IMAGE', mediaUrl: m.url })) } : {}),
      }),
    });
    if (r.ok) return null;
    const out = await r.json().catch(() => null);
    const errs = (out?.errors ?? []) as { errorId?: number; message?: string; longMessage?: string }[];
    if (r.status === 401 || r.status === 403 || errs.some((e) => e.errorId === 1100)) {
      return { text: 'the eBay connection can’t start new messages yet. Reconnect eBay in Shop settings → eBay, then send it again.' };
    }
    return { id: errs[0]?.errorId, text: errs.map((e) => e.longMessage || e.message).filter(Boolean).join(' ') || `eBay answered ${r.status}` };
  };
  let res = await send(true);
  // 355020: eBay can't find the listing any more (it ended a while ago): send it without the listing.
  if (res?.id === 355020 && itemId) res = await send(false);
  if (res) throw new Refused(res.text);
}

const toPartner = (token: string, itemId: string, to: string, body: string, pics = '') =>
  trading(token, 'AddMemberMessageAAQToPartner', `<ItemID>${esc(itemId)}</ItemID><MemberMessage><Subject>About your item</Subject><Body>${esc(body)}</Body><QuestionType>General</QuestionType><EmailCopyToSender>true</EmailCopyToSender>${pics}<RecipientID>${esc(to)}</RecipientID></MemberMessage>`);

/** Add a sent message to its row. Re-reads: someone else may have added one while eBay was answering. */
async function keep(table: 'ebay_messages' | 'shop_offers' | 'ebay_orders', id: string, f: Followup): Promise<Response> {
  // Orders keep theirs in `messages`, keyed by order_id; the others in `followups`, keyed by id.
  const col = table === 'ebay_orders' ? 'messages' : 'followups';
  const idCol = table === 'ebay_orders' ? 'order_id' : 'id';
  const { data: now, error: readError } = await db.from(table).select(col).eq(idCol, id).single();
  const { error } = readError
    ? { error: readError }
    : await db.from(table).update({ [col]: [...(((now as Record<string, unknown>)[col] ?? []) as Followup[]), f] }).eq(idCol, id);
  if (error) {
    console.error('ebay follow-up save', id, error.message);
    return json({ error: 'It went out on eBay but didn’t save here. Don’t send it again.' }, 500);
  }
  return json({ ok: true });
}

/** Write to a buyer who made an offer but never sent a message. */
async function messageOfferer(id: string, key: string, body: string, by: string): Promise<Response> {
  const { data: o } = await db.from('shop_offers').select('id, source, buyer_name, ebay_item_id, followups').eq('id', id).maybeSingle();
  if (!o || o.source !== 'ebay' || !o.ebay_item_id) return json({ error: 'That offer isn’t here any more' }, 404);
  if (((o.followups ?? []) as Followup[]).some((f) => f.id === key)) return json({ ok: true });
  try {
    const token = await accessToken();
    const refused = await sendFirst(o.id, [
      () => trading(token, 'AddMemberMessagesAAQToBidder', `<AddMemberMessagesAAQToBidderRequestContainer><CorrelationID>1</CorrelationID><ItemID>${esc(o.ebay_item_id)}</ItemID><MemberMessage><Body>${esc(body)}</Body><EmailCopyToSender>true</EmailCopyToSender><RecipientID>${esc(o.buyer_name)}</RecipientID></MemberMessage></AddMemberMessagesAAQToBidderRequestContainer>`),
      // They bought it since: a message about their order.
      () => toPartner(token, o.ebay_item_id, o.buyer_name, body),
      // The listing has ended, or eBay won't take the others: a new message about the card.
      () => messageApi(token, o.buyer_name, body, o.ebay_item_id),
    ]);
    if (refused) return json({ error: `eBay didn’t send it: ${refused}` }, 400);
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).slice(0, 500);
    console.error('ebay follow-up', o.id, msg);
    return json({ error: msg }, 502);
  }
  return keep('shop_offers', o.id, { id: key, text: body, media: [], at: new Date().toISOString(), by });
}

/** Write to someone who bought from us, from their order (they may never have sent a message). */
async function messageBuyer(orderId: string, key: string, body: string, by: string): Promise<Response> {
  const { data: o } = await db.from('ebay_orders').select('order_id, buyer, items, messages').eq('order_id', orderId).maybeSingle();
  if (!o || !o.buyer) return json({ error: 'That eBay sale isn’t here any more' }, 404);
  if (((o.messages ?? []) as Followup[]).some((f) => f.id === key)) return json({ ok: true }); // a second tap on the same draft
  const itemIds = [...new Set(((o.items ?? []) as { legacyItemId?: string }[]).map((i) => i.legacyItemId).filter((x): x is string => !!x))];
  try {
    const token = await accessToken();
    const refused = await sendFirst(o.order_id, [
      // A message about their order, on the (first) card they bought.
      ...itemIds.slice(0, 1).map((item) => () => toPartner(token, item, o.buyer, body)),
      // eBay won't take that (an older sale, say): a new message, tied to the card when eBay still has it.
      () => messageApi(token, o.buyer, body, itemIds[0] ?? null),
    ]);
    if (refused) return json({ error: `eBay didn’t send it: ${refused}` }, 400);
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).slice(0, 500);
    console.error('ebay buyer message', o.order_id, msg);
    return json({ error: msg }, 502);
  }
  return keep('ebay_orders', o.order_id, { id: key, text: body, media: [], at: new Date().toISOString(), by });
}

/** A message can only carry eBay-hosted pictures: copy ours to eBay's picture servers. */
async function ebayPicture(token: string, src: string): Promise<string> {
  const r = await fetch(`${MEDIA_API}/commerce/media/v1_beta/image/create_image_from_url`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ imageUrl: src }),
  });
  const out = await r.json().catch(() => null);
  if (!r.ok || !out?.imageUrl) throw new Error(`eBay didn’t take the photo (${out?.errors?.[0]?.longMessage ?? out?.errors?.[0]?.message ?? r.status})`);
  return out.imageUrl;
}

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
  const body = typeof b.text === 'string' ? b.text.trim() : '';
  const key = typeof b.key === 'string' ? b.key.slice(0, 64) : '';
  // Only photos the app uploaded.
  const media: Media[] = (Array.isArray(b.media) ? b.media : [])
    .filter((p: Media) => typeof p?.url === 'string' && p.url.startsWith(PHOTO_BASE))
    .slice(0, MAX_PHOTOS)
    .map((p: Media) => ({ url: p.url, name: typeof p.name === 'string' ? p.name.slice(0, 100) : null }));
  if (typeof b.offer === 'string' && key && body) {
    if (body.length > MAX_OFFER_TEXT) return json({ error: `Keep it under ${MAX_OFFER_TEXT} characters` }, 400);
    return messageOfferer(b.offer, key, body, me.id);
  }
  if (typeof b.order === 'string' && key && body) {
    if (body.length > MAX_TEXT) return json({ error: `Keep it under ${MAX_TEXT} characters` }, 400);
    return messageBuyer(b.order, key, body, me.id);
  }
  if (typeof b.id !== 'string' || !key || !body) return json({ error: 'Write a message first' }, 400);
  if (body.length > MAX_TEXT) return json({ error: `Keep it under ${MAX_TEXT} characters` }, 400);

  const { data: m } = await db.from('ebay_messages').select('*').eq('id', b.id).maybeSingle();
  if (!m) return json({ error: 'That conversation isn’t here any more' }, 404);
  const sent = (m.followups ?? []) as Followup[];
  if (sent.some((f) => f.id === key)) return json({ ok: true }); // a second tap on the same draft

  try {
    const token = await accessToken();
    let pics = '';
    const hosted: { url: string; name: string }[] = [];
    for (let i = 0; i < media.length; i++) {
      hosted.push({ url: await ebayPicture(token, media[i].url), name: media[i].name || `Photo ${i + 1}` });
      pics += `<MessageMedia><MediaURL>${esc(hosted[i].url)}</MediaURL><MediaName>${esc(hosted[i].name)}</MediaName></MessageMedia>`;
    }
    const item = m.item_id ? `<ItemID>${esc(m.item_id)}</ItemID>` : '';
    const to = `<RecipientID>${esc(m.sender)}</RecipientID>`;
    const reply = (parent: string) =>
      trading(token, 'AddMemberMessageRTQ', `${item}<MemberMessage><Body>${esc(body)}</Body><DisplayToPublic>false</DisplayToPublic><EmailCopyToSender>true</EmailCopyToSender>${pics}<ParentMessageID>${esc(parent)}</ParentMessageID>${to}</MemberMessage>`);

    // On the buyer's newest message. eBay may refuse a second answer to one message, so then: on
    // another message of theirs we never answered, then as a message about their order (eBay takes
    // that one only when they bought the item).
    let q = db.from('ebay_messages').select('id').eq('sender', m.sender).is('replied_at', null).is('reply', null).neq('id', m.id);
    q = m.item_id ? q.eq('item_id', m.item_id) : q.is('item_id', null);
    const { data: open } = await q.order('received_at', { ascending: false }).limit(2);
    const ways: (() => Promise<void>)[] = [() => reply(m.id), ...(open ?? []).map((o) => () => reply(o.id))];
    if (m.item_id) {
      ways.push(() => toPartner(token, m.item_id, m.sender, body, pics));
    }
    ways.push(() => messageApi(token, m.sender, body, m.item_id, hosted));
    const refused = await sendFirst(m.id, ways);
    if (refused) return json({ error: `eBay didn’t send it: ${refused}` }, 400);
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).slice(0, 500);
    console.error('ebay follow-up', m.id, msg);
    return json({ error: msg }, 502);
  }

  return keep('ebay_messages', m.id, { id: key, text: body, media, at: new Date().toISOString(), by: me.id });
});
