/**
 * Read or turn on eBay account selling preferences the ebay function doesn't manage.
 * Auth: x-hub-token (vault shop_sync_token). Body: { action: 'get' | 'oos_on' }.
 * Uses the access token the ebay function keeps fresh in ebay_account.
 */
import { createClient } from 'npm:@supabase/supabase-js@2';

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } });

async function trading(call: string, inner: string, token: string) {
  const r = await fetch('https://api.ebay.com/ws/api.dll', {
    method: 'POST',
    headers: {
      'Content-Type': 'text/xml',
      'X-EBAY-API-CALL-NAME': call,
      'X-EBAY-API-SITEID': '0',
      'X-EBAY-API-COMPATIBILITY-LEVEL': '1271',
      'X-EBAY-API-IAF-TOKEN': token,
    },
    body: `<?xml version="1.0" encoding="utf-8"?><${call}Request xmlns="urn:ebay:apis:eBLBaseComponents"><ErrorLanguage>en_US</ErrorLanguage>${inner}</${call}Request>`,
  });
  return await r.text();
}

const oos = (x: string) => /<OutOfStockControlPreference>(true|false)</.exec(x)?.[1] ?? null;
const ack = (x: string) => /<Ack>([^<]+)</.exec(x)?.[1] ?? null;
const errs = (x: string) => [...x.matchAll(/<LongMessage>([^<]*)</g)].map((m) => m[1]);

Deno.serve(async (req) => {
  const hub = req.headers.get('x-hub-token');
  const { data: ok } = hub ? await db.rpc('shop_sync_token_ok', { p_token: hub }) : { data: false };
  if (ok !== true) return json({ error: 'Forbidden' }, 403);
  const b = await req.json().catch(() => ({}));
  const { data: a } = await db.from('ebay_account').select('access_token, access_expires_at').eq('id', 1).single();
  if (!a?.access_token || Date.parse(a.access_expires_at) < Date.now() + 60_000) return json({ error: 'access token not fresh; wait for the next ebay tick' }, 409);
  const get = () => trading('GetUserPreferences', '<ShowOutOfStockControlPreference>true</ShowOutOfStockControlPreference>', a.access_token);
  if (b.action === 'oos_on') {
    const s = await trading('SetUserPreferences', '<OutOfStockControlPreference>true</OutOfStockControlPreference>', a.access_token);
    const g = await get();
    return json({ set_ack: ack(s), set_errors: errs(s), out_of_stock_control: oos(g) });
  }
  const g = await get();
  return json({ ack: ack(g), errors: errs(g), out_of_stock_control: oos(g) });
});
