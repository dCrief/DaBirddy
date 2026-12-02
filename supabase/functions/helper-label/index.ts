/**
 * POST /helper-label — envelope labels for label helpers: people who aren't partners but may sign in to the
 * Partner Ledger to make and print tracked envelope labels (customer address + number of cards), and see
 * nothing else. A helper is a row in public.label_helpers (matched on the signed-in email).
 *
 * Helper actions (signed in as the helper):
 *   { action: 'me' }                         -> { name }            (403 if not a helper)
 *   { action: 'verify', ship_to }            -> { valid, address, messages }
 *   { action: 'make', ship_to, cards?, oz?, force? } -> { id, ref, tracking_number, pdf }   (oz: typed weight, wins over cards)
 *   { action: 'list' }                       -> { labels: [...] }   their last 30 labels
 *   { action: 'pdf', id }                    -> { url }             one of their labels, fresh link
 *   { action: 'email', id }                  -> { ok, to }          emails that label's PDF to the helper's own address
 * Invites:
 *   { action: 'invite', helper_id }  signed in as a partner, or with { token } from private.label_helper_invites.
 *
 * The label is bought exactly like an envelope label from Log a deal (TCG Tracking + EasyPost postage when
 * envelope postage is on). It's made for the helper's partner; the postage is logged as an expense paid by the
 * payout partner (David's accounts) and charged to the helper's owner_id (null = shared 50/50).
 */

import { createClient } from 'npm:@supabase/supabase-js@2';
import { db, loadSettings, postageHow, postagePlatform, tcgTrackingLabel, verifyAddress, type Order } from '../_shared/cards.ts';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
const str = (v: unknown, max = 100) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const APP_URL = 'https://partner-ledger-rosy.vercel.app';

type Helper = { id: string; name: string; email: string; partner_id: string; owner_id: string | null };

async function signedPdf(path: string | null, fallback: string | null): Promise<string | null> {
  if (!path) return fallback;
  const { data } = await db.storage.from('shop-labels').createSignedUrl(path, 3600);
  return data?.signedUrl ?? fallback;
}

const b64 = (bytes: Uint8Array) => {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};

/** Email one label PDF to the helper's own sign-in address (never anyone else), through Resend. */
async function emailLabel(helper: Helper, id: string) {
  const { data: l } = await db.from('shipping_labels').select('ref, ship_to, tracking_number, label_path, label_url')
    .eq('id', id).eq('label_helper_id', helper.id).maybeSingle();
  if (!l) return json({ error: 'Label not found' }, 404);
  let bytes: Uint8Array | null = null;
  if (l.label_path) {
    const { data } = await db.storage.from('shop-labels').download(l.label_path);
    if (data) bytes = new Uint8Array(await data.arrayBuffer());
  } else if (l.label_url) {
    const r = await fetch(l.label_url);
    if (r.ok) bytes = new Uint8Array(await r.arrayBuffer());
  }
  if (!bytes) return json({ error: 'The PDF isn’t ready yet. Try again in a minute.' }, 404);
  const key = Deno.env.get('RESEND_API_KEY');
  if (!key) return json({ error: 'Email isn’t set up yet' }, 503);
  const who = l.ship_to?.name ? ` for ${l.ship_to.name}` : '';
  const text = `Hi ${helper.name},\n\nYour envelope label ${l.ref}${who} is attached (4×6 PDF). Print it at 100% (actual size).\n\nTracking: ${l.tracking_number ?? ''}\n\nDaBirddy`;
  const esc = (v: string) => v.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: Deno.env.get('SHOP_EMAIL_FROM') ?? 'DaBirddy <orders@dabirddy.com>',
      to: [helper.email],
      subject: `Envelope label ${l.ref}${who}`,
      text,
      html: `<p>${esc(text).replace(/\n/g, '<br>')}</p>`,
      attachments: [{ filename: `label-${l.ref}.pdf`, content: b64(bytes) }],
    }),
  });
  if (!r.ok) {
    console.error('email label', l.ref, r.status, await r.text().catch(() => ''));
    return json({ error: 'The email didn’t send. Try again in a minute.' }, 502);
  }
  return json({ ok: true, to: helper.email });
}

async function invite(helperId: string) {
  const { data: h } = await db.from('label_helpers').select('id, email, active').eq('id', helperId).maybeSingle();
  if (!h?.active) return json({ error: 'No such label helper' }, 404);
  const { error } = await db.auth.admin.inviteUserByEmail(h.email, { redirectTo: APP_URL });
  if (error) {
    // Already has an account (shared with the other apps): send a set-password link instead.
    if (!/already|registered|exists/i.test(error.message)) return json({ error: error.message }, 502);
    const { error: re } = await createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!)
      .auth.resetPasswordForEmail(h.email, { redirectTo: APP_URL });
    if (re) return json({ error: re.message }, 502);
  }
  await db.from('label_helpers').update({ invited_at: new Date().toISOString() }).eq('id', h.id);
  return json({ ok: true });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
  const b = await req.json().catch(() => ({}));

  // First invite, sent once with a short-lived one-time token (no partner signed in).
  if (b.action === 'invite' && typeof b.token === 'string' && UUID.test(b.token)) {
    const { data: helperId } = await db.rpc('claim_label_helper_invite', { p_token: b.token });
    if (!helperId) return json({ error: 'Invite link expired' }, 403);
    return invite(helperId as string);
  }

  const asUser = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
    global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } },
  });
  const { data: { user } } = await asUser.auth.getUser();
  if (!user?.email) return json({ error: 'Sign in first' }, 401);
  const email = user.email.toLowerCase();

  if (b.action === 'invite') {
    const { data: partner } = await db.from('partners').select('id').ilike('email', email).maybeSingle();
    if (!partner) return json({ error: 'Partners only' }, 403);
    if (typeof b.helper_id !== 'string' || !UUID.test(b.helper_id)) return json({ error: 'Pick a helper' }, 400);
    return invite(b.helper_id);
  }

  const { data: helper } = await db.from('label_helpers').select('id, name, email, partner_id, owner_id')
    .eq('email', email).eq('active', true).maybeSingle<Helper>();
  if (!helper) return json({ error: 'This account can’t make labels' }, 403);

  if (b.action === 'me') return json({ name: helper.name });

  if (b.action === 'list') {
    const { data, error } = await db.from('shipping_labels')
      .select('id, ref, ship_to, tracking_number, created_at')
      .eq('label_helper_id', helper.id).not('tracking_number', 'is', null)
      .order('created_at', { ascending: false }).limit(30);
    if (error) return json({ error: error.message }, 500);
    return json({ labels: (data ?? []).map((l) => ({ id: l.id, ref: l.ref, name: l.ship_to?.name ?? '', city: l.ship_to?.city ?? '', state: l.ship_to?.state ?? '', tracking_number: l.tracking_number, created_at: l.created_at })) });
  }

  if (b.action === 'pdf') {
    if (typeof b.id !== 'string' || !UUID.test(b.id)) return json({ error: 'Pick a label' }, 400);
    const { data: l } = await db.from('shipping_labels').select('label_path, label_url')
      .eq('id', b.id).eq('label_helper_id', helper.id).maybeSingle();
    if (!l) return json({ error: 'Label not found' }, 404);
    const url = await signedPdf(l.label_path, l.label_url);
    return url ? json({ url }) : json({ error: 'The PDF isn’t ready yet. Try again in a minute.' }, 404);
  }

  if (b.action === 'email') {
    if (typeof b.id !== 'string' || !UUID.test(b.id)) return json({ error: 'Pick a label' }, 400);
    return emailLabel(helper, b.id);
  }

  const t = b.ship_to ?? {};
  const ship_to = {
    name: str(t.name),
    line1: str(t.line1),
    line2: str(t.line2) || null,
    city: str(t.city),
    state: str(t.state, 2).toUpperCase(),
    postal_code: str(t.postal_code, 10),
    country: 'US',
  };

  if (b.action === 'verify') {
    if (!ship_to.line1 || !ship_to.city || !ship_to.state || !ship_to.postal_code) return json({ error: 'Fill in the street, city, state and ZIP' }, 400);
    try {
      return json(await verifyAddress(ship_to));
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : String(err) }, 502);
    }
  }

  if (b.action !== 'make') return json({ error: 'Unknown action' }, 400);
  if (!ship_to.name || !ship_to.line1 || !ship_to.city) return json({ error: 'Fill in the name, street and city' }, 400);
  if (!/^[A-Z]{2}$/.test(ship_to.state)) return json({ error: 'State must be 2 letters, like MD' }, 400);
  if (!/^\d{5}(-\d{4})?$/.test(ship_to.postal_code)) return json({ error: 'ZIP must be 5 digits' }, 400);
  // Postage weight: typed in ounces (wins) or picked from the card count by the weight tiers.
  const oz = typeof b.oz === 'number' && b.oz > 0 ? Math.round(b.oz * 10) / 10 : null;
  if (oz !== null && oz > 3.5) return json({ error: 'Envelopes can weigh at most 3.5 oz (the USPS letter limit)' }, 400);
  const cards = Number.isInteger(b.cards) && b.cards > 0 ? Math.min(b.cards, 99) : oz ? 1 : 0;
  if (!cards) return json({ error: 'Enter how many cards are in the envelope' }, 400);

  try {
    const check = await verifyAddress(ship_to);
    if (check.valid) Object.assign(ship_to, check.address);
    else if (b.force !== true) {
      return json({ error: `USPS couldn’t confirm this address${check.messages[0] ? `: ${check.messages[0]}` : ''}`, needs_confirm: true }, 422);
    }
  } catch (err) {
    if (b.force !== true) return json({ error: err instanceof Error ? err.message : String(err), needs_confirm: true }, 422);
  }

  const description = oz ? `${oz} oz envelope` : `${cards} card${cards === 1 ? '' : 's'}`;
  const { data: row, error: ie } = await db.from('shipping_labels')
    .insert({ method: 'envelope', ship_to, description, partner_id: helper.partner_id, owner_id: helper.owner_id, created_by: helper.partner_id, label_helper_id: helper.id })
    .select('id, ref').single();
  if (ie) return json({ error: ie.message }, 500);

  try {
    const s = await loadSettings();
    const order = {
      id: row.id,
      order_number: row.ref,
      status: 'paid',
      items: [{ listing_id: '', title: 'Trading cards', set: null, number: null, category: 'single', price_cents: 100, qty: cards, photo: null }],
      subtotal_cents: 100,
      shipping_cents: 0,
      total_cents: null,
      method: 'envelope',
      buyer_name: ship_to.name,
      buyer_email: null,
      buyer_phone: null,
      ship_to,
      tracking_number: null,
      label_path: null,
      label_url: null,
      label_error: null,
      stripe_fee_cents: null,
      ledger_entry_id: null,
    } satisfies Order;
    const label = await tcgTrackingLabel(order, s, cards, oz ?? undefined);
    const cost = label.label_cost_cents ?? s.envelope_cost_cents;

    let expense_entry_id: string | null = null;
    if (cost) {
      const { data: e, error: ee } = await db.from('entries').insert({
        occurred_on: today(),
        kind: 'expense',
        partner_id: s.payout_partner_id ?? helper.partner_id,
        owner_id: helper.owner_id,
        amount: -cost / 100,
        platform: postagePlatform('envelope', label),
        description: `Postage: ${description} (${ship_to.name})`.slice(0, 200),
        note: `Label ${row.ref} · ${postageHow(label).toLowerCase()} · tracking ${label.tracking_number} · made by ${helper.name} (label helper)`,
        source: 'import',
        payments: [{ method: 'card', amount: cost / 100 }],
        created_by: helper.partner_id,
      }).select('id').single();
      if (ee) console.error('postage entry', row.ref, ee.message);
      expense_entry_id = e?.id ?? null;
    }

    await db.from('shipping_labels').update({
      tracking_number: label.tracking_number,
      label_path: label.label_path ?? null,
      label_url: label.label_url ?? null,
      cost_cents: cost,
      expense_entry_id,
    }).eq('id', row.id);

    const pdf = await signedPdf(label.label_path ?? null, label.label_url ?? null);
    return json({ ok: true, id: row.id, ref: row.ref, tracking_number: label.tracking_number, pdf });
  } catch (err) {
    await db.from('shipping_labels').delete().eq('id', row.id);
    return json({ error: err instanceof Error ? err.message : String(err) }, 502);
  }
});
