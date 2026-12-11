// The only way a suggested (or ambiguous) claim payment becomes a match: the user names the order. Idempotent.
import { prisma } from '@/lib/db';
import { linkClaim, recomputeOrderClaimTx, parseIds, UNLINKED } from './bgClaimsRun.ts';

export type ConfirmResult = { ok: true; already: boolean } | { ok: false; status: number; error: string };

export async function confirmClaim(userId: number, paymentId: string, orderId: number | number[], amountsCents?: number[]): Promise<ConfirmResult> {
  const ids = Array.isArray(orderId) ? orderId : [orderId];
  if (ids.length === 0 || new Set(ids).size !== ids.length) return { ok: false, status: 400, error: 'name each order once' };
  const claim = await prisma.groupClaim.findUnique({ where: { userId_paymentId: { userId, paymentId } }, include: { shares: true } });
  if (!claim) return { ok: false, status: 404, error: 'no such claim payment' };
  if (amountsCents && (amountsCents.length !== ids.length || !amountsCents.every(a => Number.isInteger(a) && a > 0) || amountsCents.reduce((n, a) => n + a, 0) !== claim.amountCents)) {
    return { ok: false, status: 400, error: 'amountsCents must match orderIds and sum to the payment amount' };
  }
  if (claim.status === 'matched') {
    const linked = claim.shares.length ? claim.shares.map(s => s.orderId) : [claim.orderId];
    return linked.length === ids.length && ids.every(id => linked.includes(id)) ? { ok: true, already: true } : { ok: false, status: 409, error: 'claim payment is linked to another order' };
  }
  // Any BuyingGroup order of this user may be named (an unlink may be moving the payment to the right order); the payment row must not be linked.
  if ((await prisma.order.count({ where: { id: { in: ids }, userId, buyer: { name: { contains: 'BuyingGroup' } } } })) !== ids.length) return { ok: false, status: 400, error: 'no such order' };
  if (ids.length === 1) {
    return (await linkClaim(userId, paymentId, ids[0], 'manual'))
      ? { ok: true, already: false }
      : { ok: false, status: 409, error: 'claim payment could not be linked to this order' };
  }
  // Several orders: even split in cents, the leftover cents to the first orders (or the user's amounts).
  const base = Math.floor(claim.amountCents / ids.length), extra = claim.amountCents % ids.length;
  const amounts = amountsCents ?? ids.map((_, i) => base + (i < extra ? 1 : 0));
  return prisma.$transaction(async tx => {
    const cur = await tx.groupClaim.findUnique({ where: { id: claim.id } });
    if (cur?.status === 'matched') return { ok: false as const, status: 409, error: 'claim payment could not be linked to these orders' };
    await tx.groupClaim.update({ where: { id: claim.id }, data: { status: 'matched', orderId: ids[0], via: 'manual', candidates: null } });
    await tx.groupClaimShare.createMany({ data: ids.map((id, i) => ({ claimId: claim.id, orderId: id, amountCents: amounts[i] })) });
    for (const id of ids) await recomputeOrderClaimTx(tx, userId, id);
    return { ok: true as const, already: false };
  });
}

export type UnlinkResult = { ok: true } | { ok: false; status: number; error: string };

/**
 * Undo a match: one transaction re-reads the row, sets it back to unmatched (no order, via 'unlinked' so a later sync only suggests it),
 * recomputes the old order's claim total and date from its remaining matched rows, and clears the order's claim id when no remaining
 * matched row carries it. An unmatched or suggested row is a 409.
 */
export async function unlinkClaim(userId: number, paymentId: string): Promise<UnlinkResult> {
  return prisma.$transaction(async tx => {
    const claim = await tx.groupClaim.findUnique({ where: { userId_paymentId: { userId, paymentId } } });
    if (!claim) return { ok: false as const, status: 404, error: 'no such claim payment' };
    if (claim.status !== 'matched' || claim.orderId == null) return { ok: false as const, status: 409, error: 'claim payment is not linked' };
    const orderId = claim.orderId;
    const shared = (await tx.groupClaimShare.findMany({ where: { claimId: claim.id }, select: { orderId: true } })).map(s => s.orderId);
    const all = shared.length ? shared : [orderId];
    await tx.groupClaim.update({ where: { id: claim.id }, data: { status: 'unmatched', orderId: null, via: UNLINKED, candidates: null, setsOrderClaimId: false, unlinkedOrders: JSON.stringify([...new Set([...parseIds(claim.unlinkedOrders), ...all])]) } });
    await tx.groupClaimShare.deleteMany({ where: { claimId: claim.id } });
    for (const id of all) await recomputeOrderClaimTx(tx, userId, id);
    const order = await tx.order.findFirst({ where: { id: orderId, userId }, select: { bgClaimId: true } });
    const key = (order?.bgClaimId ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (key) {
      const rest = await tx.groupClaim.findMany({ where: { userId, orderId, status: 'matched' }, select: { claimId: true } });
      const same = (c: string | null) => (c ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '') === key;
      if (claim.setsOrderClaimId && same(claim.claimId) && !rest.some(c => same(c.claimId))) await tx.order.updateMany({ where: { id: orderId, userId }, data: { bgClaimId: null } });
    }
    return { ok: true as const };
  });
}
