import { reportRouteFailure } from '@/lib/escalationFailures';
import { prisma } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { NextRequest } from 'next/server';

export const dynamic = 'force-dynamic';

// What the app sent to a buying group's API for this order, newest first (lib/groupActionLog.ts writes the rows).
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const userId = await getSessionUserId();
    const orderId = parseInt((await params).id);
    if (!Number.isInteger(orderId)) return Response.json({ error: 'Not found' }, { status: 404 });
    const order = await prisma.order.findFirst({
      where: { id: orderId, ...(userId ? { userId } : { userId: null }) },
      select: { id: true },
    });
    if (!order) return Response.json({ error: 'Not found' }, { status: 404 });
    const rows = await prisma.groupAction.findMany({
      where: { orderId, userId: userId ?? null },
      orderBy: [{ at: 'desc' }, { id: 'desc' }],
      take: 200,
    });
    return Response.json(rows);
  } catch (e) {
    reportRouteFailure('app/api/orders/[id]/group-actions/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
