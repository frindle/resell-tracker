import { reportRouteFailure } from '@/lib/escalationFailures';
import { prisma } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';

export const dynamic = 'force-dynamic';

// The user's BuyingGroup claim payments: matched to an order, suggested for one, or unmatched (candidates listed when several fit).
export async function GET() {
  try {
    const userId = await getSessionUserId();
    if (userId == null) return Response.json({ error: 'not signed in' }, { status: 401 });
    const rows = await prisma.groupClaim.findMany({ where: { userId }, include: { shares: true }, orderBy: { paidDate: 'desc' } });
    return Response.json({
      claims: rows.map(c => ({
        paymentId: c.paymentId, amountCents: c.amountCents, paidDate: c.paidDate, status: c.status, orderId: c.orderId, via: c.via,
        shares: c.shares.map(s => ({ orderId: s.orderId, amountCents: s.amountCents })),
        candidates: JSON.parse(c.candidates ?? '[]') as number[],
        unlinkedOrders: JSON.parse(c.unlinkedOrders ?? '[]') as number[],
      })),
    });
  } catch (e) {
    reportRouteFailure('app/api/buyinggroup/claims/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
