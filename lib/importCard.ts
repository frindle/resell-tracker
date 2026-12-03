// Which saved card an imported order lands on, and the No-Rush bonus it carries. Retired cards are filtered out by
// the caller's query (retiredAt: null), so a store card folded into one record resolves to that record alone.
import { computeCashback } from './cashback.ts';
import { ratesOn, type CardWithRates } from './cardRates.ts';
import { STORE_CARD_ID, STORE_CARD_RETIRED_IDS } from './storeCard.ts';

export type PickerCard = CardWithRates & { id: number; last4: string | null; excludeShippingFromCashback: boolean; lastFours: { last4: string }[] };
export type PickRow = { cardId?: string; paymentLast4?: string; paymentRatePercent?: number; orderDate: string; noRushBonusPercent?: number; cost: number; shippingCost: number; cashbackAmount?: number };

export function makeCardPicker(cards: PickerCard[], log: (m: string) => void = () => {}) {
  const ref = (c: PickerCard) => ({ id: c.id, rewardsRate: c.rewardsRate, rateHistory: c.rateHistory });
  // Every last4 maps to its candidates. A last4 shared by several cards is ambiguous: it resolves only by the scraped rate.
  const byLast4 = new Map<string, ReturnType<typeof ref>[]>();
  const add = (l4: string, c: PickerCard) => { if (!byLast4.has(l4)) byLast4.set(l4, []); byLast4.get(l4)!.push(ref(c)); };
  for (const c of cards) {
    if (c.last4) add(c.last4, c);
    for (const lf of c.lastFours) if (lf.last4 && lf.last4 !== c.last4) add(lf.last4, c);
  }
  const byId = new Map(cards.map(c => [c.id, c]));

  function resolveCardId(r: PickRow): number | null {
    if (r.cardId) return parseInt(r.cardId); // explicit wins
    if (!r.paymentLast4) return null;
    let cands = byLast4.get(r.paymentLast4);
    if (!cands) return null;
    // The store card is one record (card 1) from deploy on, whether or not its siblings are retired yet: the extra rides on the order.
    if (cands.some(c => c.id === STORE_CARD_ID)) cands = cands.filter(c => !STORE_CARD_RETIRED_IDS.includes(c.id));
    if (cands.length === 1) return cands[0].id;
    if (r.paymentRatePercent != null) {
      const hit = cands.find(c => ratesOn(c, r.orderDate).rewardsRate === r.paymentRatePercent);
      if (hit) { log(`last4=${r.paymentLast4} ambiguous, resolved by scraped rate ${r.paymentRatePercent}% → card ${hit.id}`); return hit.id; }
    }
    return null;
  }

  /** The No-Rush bonus the order carries: the scraped one, else what the scraped rate shows above the card's own rate. */
  function bonusFor(r: PickRow, cardId: number | null): number | undefined {
    if (r.noRushBonusPercent != null) return r.noRushBonusPercent;
    if (cardId !== STORE_CARD_ID) return undefined; // only the store card carries its extra as a bonus; a promo on another card is not one
    const card = cardId != null ? byId.get(cardId) : null;
    const rate = card ? ratesOn(card, r.orderDate).rewardsRate : null;
    if (rate != null && r.paymentRatePercent != null && r.paymentRatePercent > rate) return r.paymentRatePercent - rate;
    return undefined;
  }

  function cashbackFor(r: PickRow, cardId: number | null): number {
    if (r.cashbackAmount) return r.cashbackAmount; // explicit wins
    const card = cardId != null ? byId.get(cardId) : null;
    const rate = card ? ratesOn(card, r.orderDate).rewardsRate : null; // the rate in effect on the order's own date
    if (!card || !rate) return 0;
    return computeCashback(r.cost, r.shippingCost, 0, rate, card.excludeShippingFromCashback, bonusFor(r, cardId) ?? 0);
  }

  /** Whether a re-sync of an existing order may write the bonus: store-card orders only, and only into an empty field. */
  function mayWriteBonus(cardId: number | null, existingBonus: number | null | undefined): boolean {
    return cardId === STORE_CARD_ID && existingBonus == null;
  }

  /** The order columns an import writes for the bonus: a new order takes the scraped or inferred one; a re-sync only fills an empty store-card field. */
  function bonusFields(r: PickRow, cardId: number | null, existing?: { noRushBonusPercent: number | null }): { delayedShipping?: true; noRushBonusPercent?: number } {
    const b = bonusFor(r, cardId);
    if (b == null || (existing && !mayWriteBonus(cardId, existing.noRushBonusPercent))) return {};
    return { delayedShipping: true, noRushBonusPercent: b };
  }

  return { resolveCardId, bonusFor, cashbackFor, mayWriteBonus, bonusFields };
}
