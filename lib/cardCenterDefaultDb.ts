import { prisma } from '@/lib/db';
import { defaultCardCenterBuyerId } from '@/lib/cardCenterDefault';

/** An imported eGift order's planned sale is CardCenter (Order.buyerId); it only sets the buyer, it never submits anything. */
export async function planCardCenterSale(orderId: number): Promise<void> {
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { buyerId: true } });
  if (!order || order.buyerId != null) return;
  const buyerId = defaultCardCenterBuyerId(order.buyerId, await prisma.buyer.findMany({ select: { id: true, name: true } }));
  if (buyerId != null) await prisma.order.updateMany({ where: { id: orderId, buyerId: null }, data: { buyerId } });
}
