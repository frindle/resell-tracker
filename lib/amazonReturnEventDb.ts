// Database side of lib/amazonReturnEvent.ts: an Amazon return email creates or updates the OrderReturn on its order, then
// the order's cost is recalculated and, for a Darkbloom purchase, the ledger entry follows (lib/darkbloomRefund.ts).
// Safe on every poll: the same email changes nothing the second time.
import { prisma } from '@/lib/db';
import { applyAmazonReturnEvents as applyAll, isUndeliverableReturnRow, type EventDeps } from '@/lib/amazonReturnEvent';
import type { ParsedEmailOrder } from '@/lib/emailMessage';

export const SOURCE = 'amazon_email';

export const defaultDeps: EventDeps = {
  orderIdsByNumber: async orderNumber =>
    (await prisma.order.findMany({ where: { platform: 'Amazon', orderNumber }, select: { id: true } })).map(o => o.id),
  returnsOf: orderId => prisma.orderReturn.findMany({
    where: { orderId }, select: { id: true, status: true, quantity: true, refundAmount: true, externalKey: true, notes: true }, orderBy: { id: 'asc' },
  }),
  create: async (orderId, key, itemName, data) => {
    // externalKey is unique: a concurrent second pass loses the race harmlessly.
    await prisma.orderReturn.create({ data: { orderId, itemName, externalKey: key, source: SOURCE, ...data } as never }).catch(e => {
      if (e?.code !== 'P2002') throw e;
    });
  },
  update: async (id, data) => { await prisma.orderReturn.update({ where: { id }, data }); },
  changed: async orderId => {
    const { recalcAfterReturnChange } = await import('@/lib/orderReturns');
    await recalcAfterReturnChange(orderId);
    const o = await prisma.order.findUnique({ where: { id: orderId }, select: { darkbloomCategory: true, bloomEntryId: true } });
    if (o && (o.darkbloomCategory != null || o.bloomEntryId != null)) {
      const { pushOrder } = await import('@/lib/darkbloomPurchaseService');
      // The timer retries a push that fails; the return itself is already saved.
      await pushOrder(orderId).catch(e => console.error('[amazon-return-event] push failed:', String(e).slice(0, 120)));
    }
  },
};

/**
 * An order cancelled for an undeliverable package: delete the return rows an earlier read of the refund email made, then
 * recalculate the order's returns. Returns how many rows were deleted.
 */
export async function deleteUndeliverableReturns(orderId: number, orderNumber: string): Promise<number> {
  const rows = await prisma.orderReturn.findMany({
    where: { orderId, source: SOURCE, status: 'refunded' },
    select: { id: true, source: true, status: true, externalKey: true, bfmrLinkId: true, commitmentLinkId: true, createdAt: true, updatedAt: true },
  });
  const ids = rows.filter(r => isUndeliverableReturnRow(r, orderNumber)).map(r => r.id);
  if (!ids.length) return 0;
  const { count } = await prisma.orderReturn.deleteMany({ where: { id: { in: ids } } });
  const { recalcAfterReturnChange } = await import('@/lib/orderReturns');
  await recalcAfterReturnChange(orderId);
  return count;
}

/** Every return email in a poll, applied to the database. */
export const applyAmazonReturnEvents = (emails: readonly ParsedEmailOrder[]) => applyAll(emails, defaultDeps);
