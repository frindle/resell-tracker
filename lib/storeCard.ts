// The Amazon Store Card record family: card 1 (5%) and the siblings folded into it (3, 4, 20 at 6/7/8%, same physical card).
// A sibling's own rate already includes the extra; card 1's does not, so the No-Rush bonus is added on card 1 only.
import { computeCashback } from './cashback.ts';

export const STORE_CARD_ID = 1;
export const STORE_CARD_RETIRED_IDS = [3, 4, 20];
export const isStoreCardFamily = (id: number | null | undefined) => id != null && (id === STORE_CARD_ID || STORE_CARD_RETIRED_IDS.includes(id));

/**
 * Bonus percent that stacks on the card's own rate for cashback: every card keeps stacking it (as before the fold) except
 * the retired siblings 3/4/20, whose own rate already contains it.
 */
export function stackedBonus(cardId: number | null | undefined, bonus: number | null | undefined): number {
  if (cardId != null && STORE_CARD_RETIRED_IDS.includes(cardId)) return 0;
  return bonus != null && bonus > 0 ? bonus : 0;
}

/** Cashback an order form saves when the card, cost or date is edited. */
export function editedCashback(o: { cost: number; shipping: number; insurance: number; rate: number; excludeShipping: boolean; cardId: number; delayedShipping: boolean; noRushBonusPercent: number | null | undefined }): number {
  return computeCashback(o.cost, o.shipping, o.insurance, o.rate, o.excludeShipping, o.delayedShipping ? stackedBonus(o.cardId, o.noRushBonusPercent) : 0);
}

/**
 * Miles rate of a store-card order on card 1: an exact merchant rate at min + bonus when the card has one, else min + bonus.
 * null = not a stacked-bonus order (caller keeps its own rule), so no other card's figure changes.
 */
export function storeCardMilesRate(card: { id?: number; merchantRates: { merchant: string; pointsPerDollar: number }[] } | null, platform: string, bonus: number | null | undefined): number | null {
  const b = card?.id === STORE_CARD_ID && bonus != null && bonus > 0 ? bonus : 0; // miles: the folded store card only
  if (!card || b === 0) return null;
  const rates = card.merchantRates.filter(r => r.merchant.toLowerCase() === platform.toLowerCase());
  if (!rates.length) return null;
  const target = Math.min(...rates.map(r => r.pointsPerDollar)) + b;
  return rates.find(r => Math.abs(r.pointsPerDollar - target) < 0.01)?.pointsPerDollar ?? target;
}
