import { reportRouteFailure } from '@/lib/escalationFailures';
import { prisma } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { planBatchDelete } from '@/lib/bulkResult';
import { poolPhotosForOrders } from '@/lib/poolPhotosForOrders';
import { NextRequest } from 'next/server';

export async function POST(req: NextRequest) {
  try {
  const userId = await getSessionUserId();
  const { ids } = await req.json() as { ids: number[] };
  if (!Array.isArray(ids) || ids.length === 0) return new Response('ids required', { status: 400 });
  const owner = userId ? { userId } : { userId: null };
  const found = await prisma.order.findMany({
    where: { id: { in: ids }, ...owner },
    select: { id: true, locked: true, orderNumber: true, groupReferenceId: true },
  });
  const { deletable, results } = planBatchDelete(ids, found);
  const toDelete = found.filter(o => deletable.includes(o.id));
  await poolPhotosForOrders(deletable, userId ?? null);
  // locked: false also guards a lock landing between the read and the delete.
  const { count } = await prisma.order.deleteMany({
    where: { id: { in: deletable }, locked: false, ...owner },
  });
  const skipNumbers = [...new Set(toDelete.flatMap(o => [o.orderNumber, o.groupReferenceId].filter(Boolean) as string[]))];
  for (const orderNumber of skipNumbers) {
    await prisma.bfmrSkip.upsert({ where: { orderNumber }, create: { orderNumber }, update: {} });
  }
  return Response.json({ deleted: count, results });
  } catch (e) {
    reportRouteFailure('app/api/orders/batch-delete/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
