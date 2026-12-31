import { getBgAccessToken, isBgConfigured } from '@/lib/bgAuth';
import { getSessionUserId } from '@/lib/auth';
import { getActivities, getAllReceipts, getPayments } from '@/lib/buyinggroup';
import { bgRefKey, bonusRowsApart, heldReceiptKeys, ledgerFromFeed, openPaymentIds, withLedgerPaid } from '@/lib/bgPaymentLedger';
import { NextRequest } from 'next/server';

export async function GET(req: NextRequest) {
  const userId = await getSessionUserId();
  const configured = await isBgConfigured(userId ?? null);
  console.log('[BG] receipts GET userId:', userId, 'configured:', configured);
  if (!configured) return new Response('BuyingGroup not configured', { status: 400 });

  const { searchParams } = new URL(req.url);
  const page = parseInt(searchParams.get('page') ?? '1');
  const pageSize = parseInt(searchParams.get('page_size') ?? '50');

  try {
    const token = await getBgAccessToken(userId ?? null);
    // Optional, so 10 s for the whole feed, running beside the two calls the page needs.
    const feed = getActivities(token, AbortSignal.timeout(10_000));
    feed.catch(() => {}); // handled where it is awaited; this only covers the other calls failing first
    const [payments, allItems] = await Promise.all([
      getPayments(token),
      getAllReceipts(token),
    ]);
    const requestedTotal = payments
      .filter(p => p.status === 'REQUESTED')
      .reduce((sum, p) => sum + (parseFloat(p.amount) || 0), 0);
    // Receipts credited to the BG balance but not paid out, from the activity feed (one request per 25 rows, as the sync). null = feed
    // unusable or slow: the page then guesses. It never fails this route.
    let heldReceiptIds: string[] | null = null, receipts: unknown[] = allItems;
    try {
      const { ledger } = ledgerFromFeed(bonusRowsApart(await feed), payments);
      if (ledger) {
        const open = openPaymentIds(payments), held = heldReceiptKeys(ledger, open);
        receipts = withLedgerPaid(allItems, ledger, open);
        heldReceiptIds = allItems.map(r => String((r as Record<string, unknown>).receipt_id ?? '')).filter(id => held.has(bgRefKey(id)));
      } else console.warn('[BG receipts] activity feed unusable; page falls back to its guess');
    } catch (e) {
      console.warn('[BG receipts] activity feed failed; page falls back to its guess:', String(e).slice(0, 160));
    }
    return Response.json({ receipts, requested_total: requestedTotal, held_receipt_ids: heldReceiptIds });
  } catch (e) {
    console.error('[BG receipts] error:', e);
    return new Response(String(e), { status: 502 });
  }
}
