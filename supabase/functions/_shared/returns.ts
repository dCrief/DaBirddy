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
