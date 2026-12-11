// The only way a suggested (or ambiguous) claim payment becomes a match: the user names the order. Idempotent.
import { prisma } from '@/lib/db';
import { linkClaim, recomputeOrderClaimTx, parseIds, UNLINKED } from './bgClaimsRun.ts';

export type ConfirmResult = { ok: true; already: boolean } | { ok: false; status: number; error: string };

export async function confirmClaim(userId: number, paymentId: string, orderId: number): Promise<ConfirmResult> {
  const claim = await prisma.groupClaim.findUnique({ where: { userId_paymentId: { userId, paymentId } } });
  if (!claim) return { ok: false, status: 404, error: 'no such claim payment' };
  if (claim.status === 'matched') {
    return claim.orderId === orderId ? { ok: true, already: true } : { ok: false, status: 409, error: 'claim payment is linked to another order' };
  }
  // Any BuyingGroup order of this user may be named (an unlink may be moving the payment to the right order); the payment row must not be linked.
  if (!(await prisma.order.findFirst({ where: { id: orderId, userId, buyer: { name: { contains: 'BuyingGroup' } } }, select: { id: true } }))) return { ok: false, status: 400, error: 'no such order' };
  return (await linkClaim(userId, paymentId, orderId, 'manual'))
    ? { ok: true, already: false }
    : { ok: false, status: 409, error: 'claim payment could not be linked to this order' };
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
    await tx.groupClaim.update({ where: { id: claim.id }, data: { status: 'unmatched', orderId: null, via: UNLINKED, candidates: null, setsOrderClaimId: false, unlinkedOrders: JSON.stringify([...new Set([...parseIds(claim.unlinkedOrders), orderId])]) } });
    await recomputeOrderClaimTx(tx, userId, orderId);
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
