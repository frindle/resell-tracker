import { NextRequest } from 'next/server';
import { withBooks } from '@/lib/books/api';
import { applyMatchAction, HttpError, type MatchAction } from '@/lib/books/bank/service';
import { markRowPurchase } from '@/lib/darkbloomPurchaseService';
import { cardAccountIdOf } from '@/lib/books/bank/cardPayments';
import { isBloomCategory } from '@/lib/darkbloomPurchase';

/**
 * Body { action: 'accept' | 'link' | 'ignore' | 'personal' | 'transfer' (partnerId) | 'card_payment' (cardAccountId: a card account the debit paid, no row on its side) | 'cost' | 'split' (parts) | 'reset' | 'deposit' | 'darkbloom' | 'darkbloom_topup' | 'darkbloom_cost' | 'interest' | 'cash_back' | 'utility' | 'shortfall' | 'commission' (commissionId: an unpaid commission of exactly the row's amount), orderId?, orderIds?, choice?, orderNumber?, txnIds?, returnId?, duplicate?, parts?, bonusCents? }.
 * For 'deposit', parts (optional) are [{ orderId, cents }] per chosen order and bonusCents the BG bonus the deposit holds (0-5c an order).
 * Writes BankMatch links; the books change only when accounting.bankPosting is on.
 * 'darkbloom_purchase' (orderId, category?, machineId?) links a debit to one of its suggested orders and marks that order
 * a Darkbloom purchase, which posts it to bloom-ledger. 'cost' with business 'darkbloom' is refused: those go to bloom-ledger.
 */
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withBooks(async userId => {
    const { id } = await params;
    const body = await req.json().catch(() => ({}));
    if (body.action === 'darkbloom_purchase') {
      // Link the charge to its order and mark the order a Darkbloom purchase: the order's items and cost go to bloom-ledger.
      if (!Number.isInteger(body.orderId)) return Response.json({ error: 'orderId is required' }, { status: 400 });
      if (body.category !== undefined && !isBloomCategory(body.category)) return Response.json({ error: 'unknown Darkbloom category' }, { status: 400 });
      try {
        return Response.json(await markRowPurchase(userId, Number(id), body.orderId, body.category, typeof body.machineId === 'string' ? body.machineId : undefined));
      } catch (e) {
        if (e instanceof HttpError) return Response.json({ error: e.message }, { status: e.status });
        throw e;
      }
    }
    if (!['accept', 'link', 'ignore', 'personal', 'transfer', 'card_payment', 'cost', 'reset', 'deposit', 'darkbloom', 'darkbloom_topup', 'darkbloom_cost', 'interest', 'cash_back', 'utility', 'shortfall', 'split', 'commission'].includes(body.action)) return Response.json({ error: 'action must be accept, link, ignore, personal, transfer, card_payment, cost, split, reset, deposit, darkbloom, a Darkbloom top-up or cost, interest, cash_back, utility, shortfall or commission' }, { status: 400 });
    if (body.action === 'card_payment' && cardAccountIdOf(body.cardAccountId) == null) return Response.json({ error: 'cardAccountId: a card account id (a whole number above 0)' }, { status: 400 });
    if (body.action === 'commission' && !Number.isInteger(body.commissionId)) return Response.json({ error: 'commissionId is required' }, { status: 400 });
    const ints = (v: unknown) => (Array.isArray(v) && v.every(x => Number.isInteger(x)) ? (v as number[]) : undefined);
    const act = {
      action: body.action,
      ...(Number.isInteger(body.commissionId) ? { commissionId: body.commissionId } : {}),
      ...(Number.isInteger(body.orderId) ? { orderId: body.orderId } : {}),
      ...(typeof body.orderNumber === 'string' && body.orderNumber.trim() ? { orderNumber: body.orderNumber.trim().slice(0, 100) } : {}),
      ...(ints(body.orderIds) ? { orderIds: ints(body.orderIds) } : {}),
      ...(['fee', 'returns', 'more'].includes(body.choice) ? { choice: body.choice } : {}),
      ...(ints(body.txnIds) ? { txnIds: ints(body.txnIds) } : {}),
      ...(Number.isInteger(body.returnId) ? { returnId: body.returnId } : {}),
      ...(body.cardAccountId !== undefined ? { cardAccountId: body.cardAccountId } : {}),
      ...(Number.isInteger(body.partnerId) ? { partnerId: body.partnerId } : {}),
      ...(body.duplicate === true ? { duplicate: true } : {}),
      ...(typeof body.category === 'string' ? { category: body.category } : {}),
      ...(body.business === 'shared' || body.business === 'resell' || body.business === 'darkbloom' ? { business: body.business } : {}),
      ...(typeof body.vendor === 'string' ? { vendor: body.vendor.slice(0, 120) } : {}),
      ...(typeof body.purpose === 'string' ? { purpose: body.purpose.slice(0, 200) } : {}),
      ...(Array.isArray(body.parts) ? { parts: body.parts.slice(0, 50) } : {}),
      ...(Number.isInteger(body.businessPct) ? { businessPct: body.businessPct } : {}),
      ...(Number.isInteger(body.bonusCents) ? { bonusCents: body.bonusCents } : {}),
    } as MatchAction;
    try {
      return Response.json(await applyMatchAction(userId, Number(id), act));
    } catch (e) {
      if (e instanceof HttpError) return Response.json({ error: e.message }, { status: e.status });
      throw e;
    }
  });
}
