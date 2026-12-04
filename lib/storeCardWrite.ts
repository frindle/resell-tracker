// No write path may put an order on a retired store-card record (3/4/20). A form or API save that names one is turned
// into card 1 plus the bonus the old record's rate held, so the cashback the app computes stays the same.
import { prisma } from './db.ts';
import { STORE_CARD_RETIRED_IDS, STORE_CARD_ID } from './storeCard.ts';
import { foldStoreOrder } from './storeCardFold.ts';

export const isRetiredStoreCard = (id: number | null | undefined) => id != null && STORE_CARD_RETIRED_IDS.includes(id);

/** The card columns to write for `cardId` on an existing order. `orderDate` is the date the save will store. */
export async function cardWriteFor(userId: number | null, orderId: number, cardId: number | null, orderDate?: Date):
  Promise<{ ok: true; data: { cardId?: number | null; noRushBonusPercent?: number | null; delayedShipping?: true } } | { ok: false; error: string }> {
  if (!isRetiredStoreCard(cardId)) return { ok: true, data: { cardId } };
  const [order, cards] = await Promise.all([
    prisma.order.findFirst({ where: { id: orderId, userId }, select: { orderDate: true, cost: true, shippingCost: true, insuranceCost: true, noRushBonusPercent: true, delayedShipping: true } }),
    prisma.creditCard.findMany({ where: { userId, id: { in: [STORE_CARD_ID, ...STORE_CARD_RETIRED_IDS] } }, select: { id: true, rewardsRate: true, excludeShippingFromCashback: true, rateHistory: { select: { effectiveFrom: true, rewardsRate: true, basePointsPerDollar: true } } } }),
  ]);
  if (!order) return { ok: false, error: 'order not found' };
  const f = foldStoreOrder({ ...order, orderDate: orderDate ?? order.orderDate, cardId: cardId! }, new Map(cards.map(c => [c.id, c])));
  if (f.ok) return { ok: true, data: f.data };
  // An order the migration refused stays on its retired card: saving it with that same card is not an error, and writes no card.
  const current = await prisma.order.findFirst({ where: { id: orderId, userId }, select: { cardId: true } });
  if (current?.cardId === cardId) return { ok: true, data: {} };
  return { ok: false, error: 'This card record has been merged into the Amazon Store Card.' };
}

const RETIRED_MSG = 'This card record has been merged into the Amazon Store Card.';

/** POST /api/orders: a new order may not name a retired record. Returns the 400 message, else null. */
export const postCardError = (rawCardId: unknown): string | null =>
  isRetiredStoreCard(rawCardId ? parseInt(String(rawCardId)) : null) ? RETIRED_MSG : null;

/** PUT /api/orders/[id]: the card columns the form save writes (the full form always sends the card). */
export const putCardWrite = (userId: number | null, orderId: number, rawCardId: unknown, orderDate: Date) =>
  cardWriteFor(userId, orderId, rawCardId ? parseInt(String(rawCardId)) : null, orderDate);

/** PATCH /api/orders/[id]: coerces data.cardId to Int|null and applies cardWriteFor's columns in place. Returns an error message, else null. */
export async function patchCardWrite(userId: number | null, orderId: number, data: Record<string, unknown>): Promise<string | null> {
  data.cardId = data.cardId == null || data.cardId === '' ? null : parseInt(data.cardId as string);
  const w = await cardWriteFor(userId, orderId, data.cardId as number | null);
  if (!w.ok) return w.error;
  Object.assign(data, w.data);
  return null;
}
