// Which saved card an imported order lands on, and the No-Rush bonus it carries. Retired cards are filtered out by
// the caller's query (retiredAt: null), so a store card folded into one record resolves to that record alone.
import { computeCashback } from './cashback.ts';
import { ratesOn, type CardWithRates } from './cardRates.ts';
import { STORE_CARD_ID, STORE_CARD_RETIRED_IDS, isStoreCardFamily, stackedBonus } from './storeCard.ts';
import { foldStoreOrder, type FoldCard } from './storeCardFold.ts';

export type PickerCard = CardWithRates & { id: number; last4: string | null; excludeShippingFromCashback: boolean; lastFours: { last4: string }[] };
export type PickRow = { cardId?: string; paymentLast4?: string; paymentRatePercent?: number; orderDate: string; noRushBonusPercent?: number; cost: number; shippingCost: number; cashbackAmount?: number };

/** `retired` holds the retired store-card records (3/4/20): never picked, only read for the extra their rate held. */
export function makeCardPicker(cards: PickerCard[], log: (m: string) => void = () => {}, retired: PickerCard[] = []) {
  const ref = (c: PickerCard) => ({ id: c.id, rewardsRate: c.rewardsRate, rateHistory: c.rateHistory });
  // Every last4 maps to its candidates. A last4 shared by several cards is ambiguous: it resolves only by the scraped rate.
  const byLast4 = new Map<string, ReturnType<typeof ref>[]>();
  const add = (l4: string, c: PickerCard) => { if (!byLast4.has(l4)) byLast4.set(l4, []); byLast4.get(l4)!.push(ref(c)); };
  for (const c of cards) {
    if (c.last4) add(c.last4, c);
    for (const lf of c.lastFours) if (lf.last4 && lf.last4 !== c.last4) add(lf.last4, c);
  }
  const byId = new Map(cards.map(c => [c.id, c]));
  const retiredById = new Map(retired.map(c => [c.id, c]));

  function resolveCardId(r: PickRow): number | null {
    if (r.cardId) {
      const id = parseInt(r.cardId); // explicit wins, but never a retired store-card record: that is card 1 plus the extra as a bonus
      return STORE_CARD_RETIRED_IDS.includes(id) && byId.has(STORE_CARD_ID) ? STORE_CARD_ID : id;
    }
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
    // An explicit retired record named by the row: the money rule wins, the bonus is what that record's rate held above card 1's.
    const named = r.cardId ? retiredById.get(parseInt(r.cardId)) : undefined;
    const base = byId.get(STORE_CARD_ID);
    if (cardId === STORE_CARD_ID && named && base) {
      const implied = (ratesOn(named, r.orderDate).rewardsRate ?? 0) - (ratesOn(base, r.orderDate).rewardsRate ?? 0);
      return implied > 1e-9 ? Math.round(implied * 1e6) / 1e6 : undefined;
    }
    if (cardId != null && STORE_CARD_RETIRED_IDS.includes(cardId)) return undefined; // a retired record's own rate already holds the extra
    if (r.noRushBonusPercent != null) return r.noRushBonusPercent;
    if (cardId !== STORE_CARD_ID) return undefined; // only the store card carries its extra as a bonus; a promo on another card is not one
    const card = cardId != null ? byId.get(cardId) : null;
    const rate = card ? ratesOn(card, r.orderDate).rewardsRate : null;
    if (rate != null && r.paymentRatePercent != null && r.paymentRatePercent > rate) return r.paymentRatePercent - rate;
    return undefined;
  }

  function cashbackFor(r: PickRow, cardId: number | null): number {
    if (r.cashbackAmount) return r.cashbackAmount; // explicit wins
    const card = cardId != null ? byId.get(cardId) ?? retiredById.get(cardId) : null;
    const rate = card ? ratesOn(card, r.orderDate).rewardsRate : null; // the rate in effect on the order's own date
    if (!card || !rate) return 0;
    return computeCashback(r.cost, r.shippingCost, 0, rate, card.excludeShippingFromCashback, bonusFor(r, cardId) ?? 0); // bonusFor is empty on a retired record
  }

  /** Whether a re-sync of an existing order may write the bonus: a store-card-family order only fills an empty field. */
  function mayWriteBonus(cardId: number | null, existingBonus: number | null | undefined): boolean {
    return isStoreCardFamily(cardId) && existingBonus == null;
  }

  /**
   * The order columns an import writes for the bonus. A new order takes the scraped or inferred one. On a re-sync a store-card
   * order only fills an empty field and a retired record never gets one; any other card behaves as before the fold (a scraped bonus is written).
   */
  function bonusFields(r: PickRow, cardId: number | null, existing?: { noRushBonusPercent: number | null }): { delayedShipping?: true; noRushBonusPercent?: number } {
    if (cardId != null && STORE_CARD_RETIRED_IDS.includes(cardId)) return {};
    const b = bonusFor(r, cardId);
    if (b == null) return {};
    if (existing && isStoreCardFamily(cardId) && !mayWriteBonus(cardId, existing.noRushBonusPercent)) return {};
    return { delayedShipping: true, noRushBonusPercent: b };
  }

  type Existing = { cardId: number | null; orderDate: Date; cost: number; shippingCost: number; insuranceCost: number; cashbackAmount: number; noRushBonusPercent: number | null; delayedShipping: boolean };
  /**
   * What a re-sync writes for card, cashback and bonus on an existing order. `swapTo` is the card the page now names (null: none).
   * An order on a retired store-card record whose page now says card 1, or that names nothing new, is moved exactly as the
   * migration would (card 1, the implied bonus, delayedShipping) and its cashback is never recomputed.
   */
  function resync(existing: Existing, r: PickRow, swapTo: number | null, cashbackTyped: boolean, family: Map<number, FoldCard>) {
    const onRetired = existing.cardId != null && STORE_CARD_RETIRED_IDS.includes(existing.cardId);
    const swapped0 = swapTo != null && swapTo !== existing.cardId;
    if (onRetired && (!swapped0 || swapTo === STORE_CARD_ID)) {
      const f = foldStoreOrder({ ...existing, cardId: existing.cardId! }, family);
      const cashbackAmount = existing.cashbackAmount !== 0 ? existing.cashbackAmount : cashbackFor(r, existing.cardId);
      if (f.ok) {
        const { cardId, ...rest } = f.data;
        return { cardId, cashbackAmount: existing.cashbackAmount !== 0 ? existing.cashbackAmount : f.afterCents / 100, bonus: rest, swapped: false };
      }
      return { cardId: existing.cardId, cashbackAmount, bonus: {}, swapped: false }; // cannot be expressed on card 1: left alone
    }
    const swapped = swapped0;
    const cardId = swapped ? swapTo : existing.cardId ?? resolveCardId(r);
    const bonus = bonusFields(r, cardId, existing);
    // A card-1 order whose No-Rush bonus this re-sync fills was figured without it (order created from the list page): refigure it.
    const fillsBonus = !cashbackTyped && cardId === STORE_CARD_ID && existing.cardId === STORE_CARD_ID && existing.noRushBonusPercent == null && bonus.noRushBonusPercent != null;
    let cashbackAmount: number;
    if (swapped && !cashbackTyped) cashbackAmount = cashbackFor(r, cardId);
    else if (existing.cashbackAmount !== 0 && !fillsBonus) cashbackAmount = existing.cashbackAmount;
    else if (cardId === STORE_CARD_ID && existing.cardId === STORE_CARD_ID) {
      // Filled from 0 (or with a newly filled bonus) on card 1: figure it from the order's own fields (its stored bonus), not the scraped row alone, which carries no bonus on a plain re-sync.
      const card = byId.get(STORE_CARD_ID);
      const rate = card ? ratesOn(card, r.orderDate).rewardsRate : null;
      const stackBonus = bonus.noRushBonusPercent ?? (existing.delayedShipping ? stackedBonus(STORE_CARD_ID, existing.noRushBonusPercent) : 0);
      cashbackAmount = !card || !rate ? 0 : computeCashback(existing.cost || r.cost, existing.shippingCost, existing.insuranceCost, rate, card.excludeShippingFromCashback, stackBonus);
    } else cashbackAmount = cashbackFor(r, cardId);
    return { cardId, cashbackAmount, bonus, swapped };
  }

  return { resolveCardId, bonusFor, cashbackFor, mayWriteBonus, bonusFields, resync };
}
