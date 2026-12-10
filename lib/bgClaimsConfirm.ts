// The only way a suggested (or ambiguous) claim payment becomes a match: the user names the order. Idempotent.
import { prisma } from '@/lib/db';
import { linkClaim } from './bgClaimsRun.ts';

export type ConfirmResult = { ok: true; already: boolean } | { ok: false; status: number; error: string };

export async function confirmClaim(userId: number, paymentId: string, orderId: number): Promise<ConfirmResult> {
  const claim = await prisma.groupClaim.findUnique({ where: { userId_paymentId: { userId, paymentId } } });
  if (!claim) return { ok: false, status: 404, error: 'no such claim payment' };
  if (claim.status === 'matched') {
    return claim.orderId === orderId ? { ok: true, already: true } : { ok: false, status: 409, error: 'claim payment is linked to another order' };
  }
  const offered = new Set<number>([...(claim.orderId != null ? [claim.orderId] : []), ...(JSON.parse(claim.candidates ?? '[]') as number[])]);
  if (!offered.has(orderId)) return { ok: false, status: 400, error: 'order is not a candidate for this claim payment' };
  return (await linkClaim(userId, paymentId, orderId, 'manual'))
    ? { ok: true, already: false }
    : { ok: false, status: 409, error: 'order already has a claim payment' };
}
