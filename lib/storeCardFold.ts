// Moving one order from a retired store-card record (3/4/20) onto card 1. The extra the old record's rate held becomes the
// order's No-Rush bonus, so the cashback the app computes is the same before and after. Shared by the migration and every
// write path that could meet an order still on a retired record. cashbackAmount is never part of the result.
import { computeCashback } from './cashback.ts';
import { ratesOn, type RateEntry } from './cardRates.ts';
import { stackedBonus, STORE_CARD_ID } from './storeCard.ts';

export type FoldCard = { id: number; rewardsRate: number | null; excludeShippingFromCashback: boolean; rateHistory: RateEntry[] };
export type FoldOrder = { cardId: number; orderDate: Date; cost: number; shippingCost: number; insuranceCost: number; noRushBonusPercent: number | null; delayedShipping: boolean };
export type Fold =
  | { ok: true; data: { cardId: number; noRushBonusPercent?: number | null; delayedShipping?: true }; newBonus: number | null; oldBonus: number | null; bonusConflict: boolean; bonusSet: boolean; delayedSet: boolean; beforeCents: number; afterCents: number }
  | { ok: false; kind: 'rate' | 'order'; reason: string };

const cents = (n: number) => Math.round(n * 100);
const same = (a: number | null, b: number | null) => (a == null && b == null) || (a != null && b != null && Math.abs(a - b) < 1e-9);

export function foldStoreOrder(o: FoldOrder, byId: Map<number, FoldCard>): Fold {
  const old = byId.get(o.cardId), target = byId.get(STORE_CARD_ID);
  if (!old || !target) return { ok: false, kind: 'rate', reason: 'card record missing' };
  if (old.excludeShippingFromCashback !== target.excludeShippingFromCashback) return { ok: false, kind: 'rate', reason: 'shipping rule differs' };
  const oldRate = ratesOn(old, o.orderDate).rewardsRate, baseRate = ratesOn(target, o.orderDate).rewardsRate;
  if (oldRate == null || baseRate == null) return { ok: false, kind: 'rate', reason: 'rate unknown on the order date' };
  const implied = Math.round((oldRate - baseRate) * 1e6) / 1e6;
  if (implied < 0) return { ok: false, kind: 'order', reason: 'old rate is below card 1' };
  const newBonus = implied > 0 ? implied : 0; // 0, not null: an explicit zero keeps a later scraped bonus from being written (mayWriteBonus)
  // What the app computes now (a retired record's own rate already holds the extra, so no bonus stacks) and after (card 1 + bonus, delayedShipping on).
  const before = computeCashback(o.cost, o.shippingCost, o.insuranceCost, oldRate, old.excludeShippingFromCashback, o.delayedShipping ? stackedBonus(o.cardId, o.noRushBonusPercent) : 0);
  const after = computeCashback(o.cost, o.shippingCost, o.insuranceCost, baseRate, target.excludeShippingFromCashback, newBonus ?? 0);
  if (cents(before) !== cents(after)) return { ok: false, kind: 'order', reason: 'recompute differs after the move' };
  const bonusChanged = !same(o.noRushBonusPercent, newBonus);
  const delayedSet = newBonus > 0 && !o.delayedShipping;
  return {
    ok: true,
    data: { cardId: STORE_CARD_ID, ...(bonusChanged ? { noRushBonusPercent: newBonus } : {}), ...(delayedSet ? { delayedShipping: true as const } : {}) },
    newBonus, oldBonus: o.noRushBonusPercent,
    bonusConflict: bonusChanged && o.noRushBonusPercent != null,
    bonusSet: bonusChanged && o.noRushBonusPercent == null,
    delayedSet, beforeCents: cents(before), afterCents: cents(after),
  };
}
