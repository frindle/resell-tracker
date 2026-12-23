import { canonicalGiftBrand } from './giftBrand.ts';
import { AWAITING_CODE_SOURCE } from './giftCardReview.ts';

// The slice of a prisma transaction this needs, so the dangling-card case can be tested without a database.
export type CardTx = {
  giftCard: {
    findUnique(a: { where: { id: number }; select: { id: true } }): Promise<{ id: number } | null>;
    findMany(a: { where: { orderId: number; value: { gt: number } }; select: { value: true }; distinct: ['value'] }): Promise<{ value: number }[]>;
    create(a: { data: { orderId: number; merchant: string; value: number; cardNumber: string; pin?: string | null; codeSource?: string | null } }): Promise<{ id: number }>;
  };
  order: { findUnique(a: { where: { id: number }; select: { itemDescription: true } }): Promise<{ itemDescription: string | null } | null> };
};

/** Brand from an order title such as "Instacart eGift Card". */
export function brandFromTitle(title: string | null | undefined): string {
  const s = String(title ?? '').replace(/\s*e-?\s*gift\s*card.*$/i, '').replace(/\s*gift\s*card.*$/i, '').trim();
  return canonicalGiftBrand(s || 'Gift card');
}

/** The face value in an order title such as "Best Buy eGift Card $500": 0 unless it names exactly one amount. */
export function valueFromTitle(title: string | null | undefined): number {
  const amounts = new Set([...String(title ?? '').matchAll(/\$\s?(\d[\d,]*(?:\.\d{2})?)/g)].map(m => Number(m[1].replace(/,/g, ''))));
  return amounts.size === 1 ? [...amounts][0] : 0;
}

/**
 * The link's card id. A link whose card was deleted (giftCardId has no foreign key) gets a fresh card, the way ingest
 * makes one: brand from the order title. Its face value is the one the order's other cards all share (an eGift order is
 * one denomination; order.cost is the whole order, never one card), else the one dollar amount in the title (a CashStar
 * order is "Best Buy eGift Card $500"), else 0. Either way the card stays on hold
 * (AWAITING_CODE_SOURCE) until the captured image is read (lib/egiftFaceValue.ts).
 */
export async function ensureLinkCard(
  tx: CardTx, orderId: number, giftCardId: number | null | undefined, code?: { cardNumber: string; pin: string | null },
): Promise<{ id: number; created: boolean }> {
  if (giftCardId != null && (await tx.giftCard.findUnique({ where: { id: giftCardId }, select: { id: true } }))) return { id: giftCardId, created: false };
  const o = await tx.order.findUnique({ where: { id: orderId }, select: { itemDescription: true } });
  const values = await tx.giftCard.findMany({ where: { orderId, value: { gt: 0 } }, select: { value: true }, distinct: ['value'] });
  const card = await tx.giftCard.create({
    data: {
      orderId, merchant: brandFromTitle(o?.itemDescription), value: values.length === 1 ? values[0].value : valueFromTitle(o?.itemDescription),
      cardNumber: code?.cardNumber ?? '', pin: code?.pin ?? null, codeSource: AWAITING_CODE_SOURCE,
    },
  });
  return { id: card.id, created: true };
}
