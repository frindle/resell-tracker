import { prisma } from '@/lib/db';

/** The Order.salePrice write for a card submit: add to what the order already has atomically, or set it for the first one. */
export async function salePriceUpdate(orderId: number, hasPrior: boolean, amount: number): Promise<number | { increment: number }> {
  if (!hasPrior) return amount;
  // SQL NULL + n stays NULL, so an order with a prior submission but no price yet starts at 0 (a locked order is left alone, like the caller's write).
  await prisma.order.updateMany({ where: { id: orderId, salePrice: null, locked: false }, data: { salePrice: 0 } });
  return { increment: amount };
}
