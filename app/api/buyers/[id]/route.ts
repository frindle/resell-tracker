import { prisma } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { mayTouchBuyer } from '@/lib/rowOwner';
import { NextRequest } from 'next/server';

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
  const userId = await getSessionUserId();
  if (userId == null) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  const { id } = await params;
  const buyerId = parseInt(id);
  // A buyer is deleted only when no other user's orders or shipping rules point at it.
  const [orders, rules] = await Promise.all([
    prisma.order.findMany({ where: { buyerId }, select: { userId: true }, distinct: ['userId'] }),
    prisma.shippingRule.findMany({ where: { buyerId }, select: { userId: true }, distinct: ['userId'] }),
  ]);
  if (!mayTouchBuyer(userId, [...orders, ...rules].map(r => r.userId))) {
    return new Response('Not found', { status: 404 });
  }
  await prisma.buyer.delete({ where: { id: buyerId } });
  return new Response(null, { status: 204 });
  } catch (e) {
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
