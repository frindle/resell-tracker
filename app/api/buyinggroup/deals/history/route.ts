import { reportRouteFailure } from '@/lib/escalationFailures';
import { prisma } from '@/lib/db';
import { NextRequest } from 'next/server';

export async function GET(req: NextRequest) {
  try {
  const dealId = req.nextUrl.searchParams.get('dealId');
  if (!dealId) return Response.json([]);

  const snapshots = await prisma.bgDealSnapshot.findMany({
    where: { group: 'bg', dealId },
    orderBy: { snapshotAt: 'asc' },
    // reliable: false = an old row whose payoutPrice is only the commission. Never chart it as a payout.
    select: { payoutPrice: true, retailPrice: true, commission: true, reliable: true, snapshotAt: true },
  });

  return Response.json(snapshots);
  } catch (e) {
    reportRouteFailure('app/api/buyinggroup/deals/history/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
