import type { Prisma } from '@/app/generated/prisma/client';
import { prisma } from '@/lib/db';
import { scheduleBooksReconcile } from '@/lib/books/service';
import { parseUserEditedFields } from '@/lib/orderFieldSync';
import { logCancel, type CancelLog } from '@/lib/orderCancelLog';
import { withCancelledTotal, parseCancelledTotal, stripCancelledTotal } from '@/lib/orderNotes';

// Cancelling an order, from the order page's Cancel button or a retailer's
// cancellation email. Its units stop counting against every group it was
// linked to (BigSky set-asides, BuyingGroup commitments, BFMR reservations),
// so those show as open again. Nothing is sent to the groups from here; what a
// cancel email does on BuyingGroup and BFMR is lib/cancelReducePlan.ts's job.

export type ReleasedLink = { group: 'BigSky' | 'BuyingGroup' | 'BFMR'; name: string; quantity: number; /** BuyingGroup: the commitment row the units came off, for the BG reduction. */ commitmentId?: number };

type Db = Prisma.TransactionClient;
/** `log` says where the cancel came from and who did it; without one it is recorded as read off the store's page, by nobody known. */
type CancelOpts = { total?: number; log?: CancelLog };

export async function releaseOrderLinks(tx: Db, orderId: number): Promise<ReleasedLink[]> {
  const [bigsky, bg, bfmr] = await Promise.all([
    tx.orderBigSkyLink.findMany({ where: { orderId }, select: { quantity: true, commitment: { select: { itemName: true } } } }),
    tx.orderCommitmentLink.findMany({ where: { orderId }, select: { quantity: true, commitmentId: true, commitment: { select: { dealTitle: true } } } }),
    tx.orderBfmrLink.findMany({ where: { orderId }, select: { quantity: true, reservation: { select: { itemName: true, dealTitle: true } } } }),
  ]);
  await tx.orderBigSkyLink.deleteMany({ where: { orderId } });
  await tx.orderCommitmentLink.deleteMany({ where: { orderId } });
  await tx.orderBfmrLink.deleteMany({ where: { orderId } });
  return [
    ...bigsky.map(l => ({ group: 'BigSky' as const, name: l.commitment.itemName, quantity: l.quantity })),
    ...bg.map(l => ({ group: 'BuyingGroup' as const, name: l.commitment.dealTitle, quantity: l.quantity, commitmentId: l.commitmentId })),
    ...bfmr.map(l => ({ group: 'BFMR' as const, name: l.reservation.itemName ?? l.reservation.dealTitle ?? 'reservation', quantity: l.quantity })),
  ];
}

/**
 * `total` is the cancelled amount the email gave, used when the order has no
 * cost of its own. The real total goes into the order's notes before the money
 * fields are zeroed, so it stays visible while the order stays out of P&L.
 */
export async function cancelOrder(orderId: number, userId: number | null, opts: CancelOpts = {}) {
  scheduleBooksReconcile(userId);
  return prisma.$transaction(tx => cancelIn(tx, orderId, opts));
}

/**
 * cancelOrder for a cancel email: the order is claimed in the same transaction by a conditional update, so one that is
 * already cancelled or locked by the time it runs (by another run, or by hand since the import read it) is left alone.
 * Null when it was.
 */
export async function cancelLiveOrder(orderId: number, userId: number | null, opts: CancelOpts = {}) {
  scheduleBooksReconcile(userId);
  return prisma.$transaction(async tx => {
    // An order the person set back to not cancelled stays so: its cancel email is read again on every sync.
    // A NULL userEditedFields fails a bare NOT contains in SQL, so it is matched on its own.
    const claimed = await tx.order.updateMany({ where: { id: orderId, cancelled: false, locked: false, OR: [{ userEditedFields: null }, { NOT: { userEditedFields: { contains: `"${UNCANCELLED_FIELD}"` } } }] }, data: { cancelled: true } });
    return claimed.count === 0 ? null : cancelIn(tx, orderId, opts);
  });
}

/** Marker in Order.userEditedFields: the person undid a cancel, so the import and cancel emails must not redo it. */
export const UNCANCELLED_FIELD = 'cancelled';

/**
 * Undo a wrong cancel: not cancelled, unlocked, cost back from the total the cancel noted (left as is when none).
 * Group links released by the cancel are not restored. Null when the order is not the user's or not cancelled.
 */
export async function uncancelOrder(orderId: number, userId: number | null) {
  scheduleBooksReconcile(userId);
  return prisma.$transaction(async tx => {
    const o = await tx.order.findFirst({ where: { id: orderId, userId: userId ?? null, cancelled: true }, select: { notes: true, userEditedFields: true } });
    if (!o) return null;
    await tx.orderCancel.deleteMany({ where: { orderId } }); // it was not cancelled after all
    const total = parseCancelledTotal(o.notes);
    const edited = parseUserEditedFields(o.userEditedFields);
    return tx.order.update({
      where: { id: orderId },
      data: {
        cancelled: false,
        locked: false,
        ...(total != null ? { cost: total, notes: stripCancelledTotal(o.notes) } : {}),
        userEditedFields: JSON.stringify([...new Set([...edited, UNCANCELLED_FIELD])]),
      },
    });
  });
}

async function cancelIn(tx: Db, orderId: number, opts: CancelOpts) {
  const released = await releaseOrderLinks(tx, orderId);
  const before = await tx.order.findUnique({ where: { id: orderId }, select: { cost: true, notes: true, id: true, userId: true, platform: true, itemDescription: true } });
  if (before) await logCancel(tx, before, released, opts.log ?? { source: 'page' });
  const total = before && before.cost > 0 ? before.cost : (opts.total ?? 0);
  const order = await tx.order.update({
    where: { id: orderId },
    data: {
      notes: withCancelledTotal(before?.notes, total),
      cost: 0,
      shippingCost: 0,
      insuranceCost: 0,
      salePrice: 0,
      cashbackAmount: 0,
      memberReward: null,
      retailerReward: null,
      cancelled: true,
      locked: true,
    },
  });
  return { order, released };
}

/** An order that was already cancelled but still holds group units. */
export async function releaseCancelledOrder(orderId: number): Promise<ReleasedLink[]> {
  return prisma.$transaction(tx => releaseOrderLinks(tx, orderId));
}
