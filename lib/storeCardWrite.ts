// No write path may put an order on a retired store-card record (3/4/20). A form or API save that names one is turned
// into card 1 plus the bonus the old record's rate held, so the cashback the app computes stays the same.
import { prisma } from './db.ts';
import { STORE_CARD_RETIRED_IDS, STORE_CARD_ID } from './storeCard.ts';
import { foldStoreOrder } from './storeCardFold.ts';

export const isRetiredStoreCard = (id: number | null | undefined) => id != null && STORE_CARD_RETIRED_IDS.includes(id);

/** The card columns to write for `cardId` on an existing order. `orderDate` is the date the save will store. */
export async function cardWriteFor(userId: number | null, orderId: number, cardId: number | null, orderDate?: Date):
  Promise<{ ok: true; data: { cardId: number | null; noRushBonusPercent?: number | null; delayedShipping?: true } } | { ok: false; error: string }> {
  if (!isRetiredStoreCard(cardId)) return { ok: true, data: { cardId } };
  const [order, cards] = await Promise.all([
    prisma.order.findFirst({ where: { id: orderId, userId }, select: { orderDate: true, cost: true, shippingCost: true, insuranceCost: true, noRushBonusPercent: true, delayedShipping: true } }),
    prisma.creditCard.findMany({ where: { userId, id: { in: [STORE_CARD_ID, ...STORE_CARD_RETIRED_IDS] } }, select: { id: true, rewardsRate: true, excludeShippingFromCashback: true, rateHistory: { select: { effectiveFrom: true, rewardsRate: true, basePointsPerDollar: true } } } }),
  ]);
  if (!order) return { ok: false, error: 'order not found' };
  const f = foldStoreOrder({ ...order, orderDate: orderDate ?? order.orderDate, cardId: cardId! }, new Map(cards.map(c => [c.id, c])));
  return f.ok ? { ok: true, data: f.data } : { ok: false, error: 'This card record has been merged into the Amazon Store Card.' };
}
