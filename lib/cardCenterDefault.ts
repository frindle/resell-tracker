import { isCardCenterBuyer } from './bgReceiptAttribution.ts';

/** "DoorDash Two $50 eGift Cards", "Instacart eGift Card": an order for gift cards, before any card is saved on it. */
export const isGiftCardDescription = (d: string | null | undefined): boolean => /\be-?gift\b|\bgift ?cards?\b/i.test(d ?? '');

/** The buyer to plan an imported gift card's sale to: CardCenter, only while the order has no buyer yet. Never starts a sale. */
export function defaultCardCenterBuyerId(orderBuyerId: number | null, buyers: readonly { id: number; name: string }[]): number | null {
  return orderBuyerId == null ? buyers.find(b => isCardCenterBuyer(b.name))?.id ?? null : null;
}
