// Cards coming back from a cancelled, refunded or returned sale (eBay, Whatnot, website).
// shop_return_add records each card of an order once: a card that never left goes straight back
// in stock (live again, relisted on eBay/Whatnot by their triggers); one that was shipped waits in
// the ledger's Shop → "Coming back" list until a partner taps Restock. See migration
// 20261209230000_shop_returns.sql in partner-ledger.
import { db } from './cards.ts';
import { notifyLedger } from './push.ts';

export type ReturnLine = { listingId: string; qty: number; reason: string; shipped: boolean };
export type Source = 'ebay' | 'whatnot' | 'site';

const WHERE: Record<Source, string> = { ebay: 'eBay', whatnot: 'Whatnot', site: 'Website' };

/** Record the cards of one order. Returns how many were new. Pushes one note per order. */
export async function recordReturns(source: Source, orderRef: string, lines: ReturnLine[]): Promise<number> {
  const back: string[] = [], coming: string[] = [];
  let reason = '';
  for (const ln of lines) {
    const { data, error } = await db.rpc('shop_return_add', {
      p_source: source,
      p_order: orderRef,
      p_listing: ln.listingId,
      p_qty: Math.max(1, ln.qty || 1),
      p_reason: ln.reason,
      p_shipped: ln.shipped,
    });
    if (error) {
      console.error('return', source, orderRef, error.message);
      continue;
    }
    const row = (data ?? [])[0];
    if (!row) continue; // already recorded
    const name = `${row.title}${row.inventory_no ? ` (${row.inventory_no})` : ''}`;
    (row.state === 'restocked' ? back : coming).push(name);
    reason ||= ln.reason;
  }
  if (back.length) {
    await notifyLedger('orders', {
      title: `${WHERE[source]} order ${reason.toLowerCase()}: back in stock`,
      body: `${back.join(', ')} ${back.length === 1 ? 'is' : 'are'} back on the site${source === 'site' ? '' : ' and relisted'}.`,
      tag: `return-${source}-${orderRef}`,
    });
  }
  if (coming.length) {
    await notifyLedger('orders', {
      title: `${WHERE[source]}: ${reason}`,
      body: `${coming.join(', ')} should be coming back. Tap Restock in Shop → Coming back once it's in hand.`,
      tag: `return-${source}-${orderRef}-pending`,
    });
  }
  return back.length + coming.length;
}

const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
const usd = (c: number) => (c / 100).toFixed(2);

/**
 * Money side of a refund: once per new refunded amount, add a negative sale line to the ledger for
 * each owner's part of the original sale lines (found by notePrefix), so balances and reports drop
 * by what went back to the buyer. refundedCents is the order's total refunded so far; what's
 * already logged sits in <table>.refund_logged_cents, claimed first so a run never logs twice.
 *   feeKept true (Stripe): the processor keeps its fee, so the whole refund comes off.
 *   feeKept false (eBay): eBay credits its fee back in proportion, so only the net comes off.
 */
export async function logRefund(opts: {
  table: 'ebay_orders' | 'shop_orders';
  keyCol: 'order_id' | 'id';
  key: string;
  label: string; // "eBay order 12-345" / "Website order DB…"
  notePrefix: string; // the sale lines' note starts with this
  refundedCents: number;
  feeKept: boolean;
}): Promise<number> {
  const { data: row } = await db.from(opts.table).select('refund_logged_cents').eq(opts.keyCol, opts.key).maybeSingle();
  if (!row) return 0;
  const logged = (row as { refund_logged_cents: number | null }).refund_logged_cents ?? 0;
  const delta = opts.refundedCents - logged;
  if (delta <= 0) return 0;
  const { data: claimed } = await db.from(opts.table).update({ refund_logged_cents: opts.refundedCents })
    .eq(opts.keyCol, opts.key).eq('refund_logged_cents', logged).select(opts.keyCol);
  if (!claimed?.length) return 0; // another run got it

  const { data: sales } = await db.from('entries')
    .select('id, partner_id, owner_id, amount, fee, platform, description, photos')
    .eq('kind', 'sell').is('deleted_at', null).gt('amount', 0).like('note', `${opts.notePrefix}%`);
  const lines = sales ?? [];
  const grossOf = (e: { amount: number; fee: number }) => Math.round((Number(e.amount) + Number(e.fee)) * 100);
  const gross = lines.reduce((n, e) => n + grossOf(e), 0);
  if (!gross) return 0;
  let left = delta, added = 0;
  for (const [i, e] of lines.entries()) {
    const g = grossOf(e);
    const part = i === lines.length - 1 ? left : Math.round((delta * g) / gross);
    left -= part;
    const back = opts.feeKept ? part : Math.round((part * Number(e.amount) * 100) / g);
    if (back <= 0) continue;
    const desc = `Refund · ${e.description}`;
    const { error } = await db.from('entries').insert({
      occurred_on: today(),
      kind: 'sell',
      partner_id: e.partner_id,
      amount: -back / 100,
      owner_id: e.owner_id,
      fee: 0,
      platform: e.platform,
      description: desc.length > 200 ? desc.slice(0, 197) + '…' : desc,
      note: `${opts.label} refund · buyer got back $${usd(part)}${lines.length > 1 ? ' (this part)' : ''}${opts.feeKept ? ' · Stripe keeps its fee' : ` · less the eBay fee credited back = $${usd(back)}`}`,
      source: 'import',
      photos: e.photos ?? [],
      payments: [{ method: 'payout', amount: back / 100 }],
      created_by: e.partner_id,
    });
    if (error) console.error('refund entry', opts.label, error.message);
    else added++;
  }
  return added;
}
