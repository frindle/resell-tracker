import { prisma } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { recalcSalePrice } from '@/lib/commitmentSalePrice';
import { NextRequest } from 'next/server';
import { refreshDeadline } from '@/lib/deliveryDeadlineDb';
import { syncOrderFromLinks } from '@/lib/linkedItemsSync';

export const dynamic = 'force-dynamic';

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const uid = await getSessionUserId();
  if (uid == null) return Response.json({ error: 'not authenticated' }, { status: 401 });

  const { id } = await params;
  const linkId = parseInt(id);
  if (isNaN(linkId)) return Response.json({ error: 'invalid id' }, { status: 400 });

  const link = await prisma.orderCommitmentLink.findUnique({
    where: { id: linkId },
    include: { commitment: { select: { userId: true } } },
  });
  if (!link || link.commitment.userId !== uid) {
    return Response.json({ error: 'not found' }, { status: 404 });
  }

  const orderId = link.orderId;
  await prisma.orderCommitmentLink.delete({ where: { id: linkId } });
  // Removed on purpose: automatic matching must not link this commitment again.
  await prisma.buyingGroupCommitment.update({ where: { id: link.commitmentId }, data: { autoLinkDismissedAt: new Date() } });
  const salePrice = await recalcSalePrice(orderId);
  await refreshDeadline(orderId);
  await syncOrderFromLinks(orderId);
  return Response.json({ deleted: true, salePrice });
}
