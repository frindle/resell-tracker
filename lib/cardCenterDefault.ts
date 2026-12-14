import { isCardCenterBuyer } from './bgReceiptAttribution.ts';

/** The buyer to plan an imported gift card's sale to: CardCenter, only while the order has no buyer yet. Never starts a sale. */
export function defaultCardCenterBuyerId(orderBuyerId: number | null, buyers: readonly { id: number; name: string }[]): number | null {
  return orderBuyerId == null ? buyers.find(b => isCardCenterBuyer(b.name))?.id ?? null : null;
}
