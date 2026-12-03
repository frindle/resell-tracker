// Read-only health check of the store-card family after the fold. Counts, ids and cents only. Driven by scripts/check-store-cards.ts.
import { computeCashback } from './cashback.ts';
import { ratesOn, type RateEntry } from './cardRates.ts';
import { STORE_CARD_ID, STORE_CARD_RETIRED_IDS, stackedBonus } from './storeCard.ts';

type CardRow = { id: number; rewardsRate: number | null; excludeShippingFromCashback: boolean; rateHistory: RateEntry[] };
type OrderRow = { id: number; cardId: number | null; orderDate: Date; cost: number; shippingCost: number; insuranceCost: number; cashbackAmount: number; noRushBonusPercent: number | null; delayedShipping: boolean };
export type CheckDb = {
  creditCard: { findMany(a: unknown): Promise<CardRow[]> };
  order: { findMany(a: unknown): Promise<OrderRow[]> };
};
export type CheckReport = {
  onRetiredCards: number;
  bonusWithoutDelayed: number[];
  differing: { id: number; storedCents: number; computedCents: number }[]; // not in the baseline
  baselineStillDiffering: number;
};

const cents = (n: number) => Math.round(n * 100);

export async function checkStoreCards(db: CheckDb, baseline: number[] = []): Promise<CheckReport> {
  const ids = [STORE_CARD_ID, ...STORE_CARD_RETIRED_IDS];
  const cards = new Map((await db.creditCard.findMany({ where: { id: { in: ids } }, include: { rateHistory: true } })).map(c => [c.id, c]));
  const orders = await db.order.findMany({ where: { cardId: { in: ids } }, orderBy: { id: 'asc' } });
  const base = new Set(baseline);
  const rep: CheckReport = { onRetiredCards: 0, bonusWithoutDelayed: [], differing: [], baselineStillDiffering: 0 };
  for (const o of orders) {
    if (STORE_CARD_RETIRED_IDS.includes(o.cardId!)) rep.onRetiredCards++;
    if ((o.noRushBonusPercent ?? 0) > 0 && !o.delayedShipping) rep.bonusWithoutDelayed.push(o.id);
    const card = cards.get(o.cardId!);
    const rate = card ? ratesOn(card, o.orderDate).rewardsRate : null;
    if (!card || rate == null) continue;
    const computed = cents(computeCashback(o.cost, o.shippingCost, o.insuranceCost, rate, card.excludeShippingFromCashback, o.delayedShipping ? stackedBonus(o.cardId, o.noRushBonusPercent) : 0));
    if (computed === cents(o.cashbackAmount)) continue;
    if (base.has(o.id)) rep.baselineStillDiffering++;
    else rep.differing.push({ id: o.id, storedCents: cents(o.cashbackAmount), computedCents: computed });
  }
  return rep;
}

export function formatCheck(r: CheckReport): string {
  return [
    `orders on retired cards: ${r.onRetiredCards}`,
    `bonus > 0 but delayedShipping off: ${r.bonusWithoutDelayed.length}${r.bonusWithoutDelayed.length ? ` (ids ${r.bonusWithoutDelayed.join(',')})` : ''}`,
    `stored cashback differs from recompute, outside the baseline: ${r.differing.length}`,
    ...r.differing.map(d => `  id ${d.id}: stored ${d.storedCents}, computed ${d.computedCents}`),
    `baseline orders still differing: ${r.baselineStillDiffering}`,
  ].join('\n');
}
