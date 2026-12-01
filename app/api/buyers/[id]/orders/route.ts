import { prisma } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { NextRequest } from 'next/server';

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
  const userId = await getSessionUserId();
  if (userId == null) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  const { id } = await params;
  const orders = await prisma.order.findMany({
    where: { buyerId: parseInt(id), userId, salePrice: { not: null } },
    orderBy: { orderDate: 'desc' },
    select: {
      id: true,
      orderDate: true,
      platform: true,
      orderNumber: true,
      itemDescription: true,
      cost: true,
      salePrice: true,
    },
  });
  return Response.json(orders);
  } catch (e) {
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
