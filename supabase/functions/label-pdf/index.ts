/**
 * POST /label-pdf { kind: 'order' | 'deal' | 'whatnot', id } -> { ok, url }
 * POST /label-pdf { action: 'all' } -> { ok, url, count, skipped }: every label made but not marked
 *   shipped (To ship and eBay sold), each with its packing slip, in one PDF.
 *
 * The ledger's PDF links: one file with the label and then the packing slip, for any package
 * (website order, Log a deal label incl. eBay sales, Whatnot order sold outside a show).
 * Partners only: called from the ledger with the signed-in partner's token. Deploy with
 * --no-verify-jwt (the partner check below decides).
 */

import { createClient } from 'npm:@supabase/supabase-js@2';
import { allCurrentPdf, combinedPdf, type LabelKind } from '../_shared/labelpdf.ts';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
const KINDS = new Set(['order', 'deal', 'whatnot']);

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);

  // Partners only (row level security on partners decides).
  const asUser = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
    global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } },
  });
  const { data: partners } = await asUser.from('partners').select('id').limit(1);
  if (!partners?.length) return json({ error: 'Not a partner' }, 403);

  const { kind, id, action } = await req.json().catch(() => ({}));
  if (action === 'all') {
    try {
      const r = await allCurrentPdf();
      return json(r, r.ok ? 200 : 404);
    } catch (err) {
      console.error('label-pdf all', err);
      return json({ ok: false, error: (err as Error).message.slice(0, 300) }, 500);
    }
  }
  if (!KINDS.has(kind) || typeof id !== 'string') return json({ error: 'kind and id required' }, 400);
  try {
    const r = await combinedPdf(kind as LabelKind, id);
    return json(r, r.ok ? 200 : 404);
  } catch (err) {
    console.error('label-pdf', kind, id, err);
    return json({ ok: false, error: (err as Error).message.slice(0, 300) }, 500);
  }
});
