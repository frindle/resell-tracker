import { prisma } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { recalcBfmrSalePrice } from '@/lib/bfmrSalePrice';
import { dismissOnUnlink } from '@/lib/autoLinkPolicy';
import { planLinkPatch } from '@/lib/bfmrLinkPatch';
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

  const link = await prisma.orderBfmrLink.findUnique({
    where: { id: linkId },
    include: { reservation: { select: { userId: true } } },
  });
  if (!link || link.reservation.userId !== uid) {
    return Response.json({ error: 'not found' }, { status: 404 });
  }

  const orderId = link.orderId;
  await prisma.orderBfmrLink.delete({ where: { id: linkId } });
  // Last link gone: remember the user removed it so auto-link doesn't re-add it.
  if (dismissOnUnlink(await prisma.orderBfmrLink.count({ where: { reservationId: link.reservationId } }))) {
    await prisma.bfmrReservation.update({ where: { id: link.reservationId }, data: { autoLinkDismissedAt: new Date() } });
  }
  const salePrice = await recalcBfmrSalePrice(orderId);
  await refreshDeadline(orderId);
  await syncOrderFromLinks(orderId);
  return Response.json({ deleted: true, salePrice });
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const uid = await getSessionUserId();
  if (uid == null) return Response.json({ error: 'not authenticated' }, { status: 401 });

  const { id } = await params;
  const linkId = parseInt(id);
  if (isNaN(linkId)) return Response.json({ error: 'invalid id' }, { status: 400 });

  const link = await prisma.orderBfmrLink.findUnique({
    where: { id: linkId },
    include: { reservation: { select: { userId: true } } },
  });
  if (!link || link.reservation.userId !== uid) {
    return Response.json({ error: 'not found' }, { status: 404 });
  }

  const body = await req.json() as { quantity?: number; value?: number | null; trackingNumber?: string | null };
  // Same invariants as the create path (POST /api/bfmr/links): an edit must not
  // over-allocate the reservation or duplicate a tracking number.
  const [orderLinks, reservation, order] = await Promise.all([
    prisma.orderBfmrLink.findMany({
      where: { orderId: link.orderId },
      select: { id: true, reservationId: true, quantity: true, trackingNumber: true },
    }),
    prisma.bfmrReservation.findUnique({ where: { id: link.reservationId }, select: { qty: true, bfmrOrderId: true } }),
    prisma.order.findUnique({ where: { id: link.orderId }, select: { orderNumber: true } }),
  ]);
  if (!reservation) return Response.json({ error: 'reservation not found' }, { status: 404 });
  const plan = planLinkPatch(link, orderLinks, reservation, order?.orderNumber ?? null, body);
  if (!plan.ok) return Response.json({ error: plan.reason }, { status: 409 });

  const updated = await prisma.orderBfmrLink.update({ where: { id: linkId }, data: plan.patch });
  const salePrice = await recalcBfmrSalePrice(link.orderId);
  if (body.quantity !== undefined) await syncOrderFromLinks(link.orderId);
  return Response.json({ ...updated, salePrice });
}
