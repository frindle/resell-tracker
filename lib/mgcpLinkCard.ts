import { canonicalGiftBrand } from '@/lib/giftBrand';
import { AWAITING_CODE_SOURCE } from '@/lib/giftCardReview';

// The slice of a prisma transaction this needs, so the dangling-card case can be tested without a database.
export type CardTx = {
  giftCard: {
    findUnique(a: { where: { id: number }; select: { id: true } }): Promise<{ id: number } | null>;
    create(a: { data: { orderId: number; merchant: string; value: number; cardNumber: string; pin?: string | null; codeSource?: string | null } }): Promise<{ id: number }>;
  };
  order: { findUnique(a: { where: { id: number }; select: { itemDescription: true; cost: true } }): Promise<{ itemDescription: string | null; cost: number | null } | null> };
};

/** Brand from an order title such as "Instacart eGift Card". */
export function brandFromTitle(title: string | null | undefined): string {
  const s = String(title ?? '').replace(/\s*e-?\s*gift\s*card.*$/i, '').replace(/\s*gift\s*card.*$/i, '').trim();
  return canonicalGiftBrand(s || 'Gift card');
}

/**
 * The link's card id. A link whose card was deleted (giftCardId has no foreign key) gets a fresh card, the way ingest
 * makes one: brand and face value from the order. `code` set means the card is filled and released; unset means pending.
 */
export async function ensureLinkCard(
  tx: CardTx, orderId: number, giftCardId: number | null | undefined, code?: { cardNumber: string; pin: string | null },
): Promise<{ id: number; created: boolean }> {
  if (giftCardId != null && (await tx.giftCard.findUnique({ where: { id: giftCardId }, select: { id: true } }))) return { id: giftCardId, created: false };
  const o = await tx.order.findUnique({ where: { id: orderId }, select: { itemDescription: true, cost: true } });
  const card = await tx.giftCard.create({
    data: {
      orderId, merchant: brandFromTitle(o?.itemDescription), value: o?.cost ?? 0,
      cardNumber: code?.cardNumber ?? '', pin: code?.pin ?? null, codeSource: code ? null : AWAITING_CODE_SOURCE,
    },
  });
  return { id: card.id, created: true };
}
