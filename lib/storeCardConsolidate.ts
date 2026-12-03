// One-off: fold the Amazon Store Card records at 6/7/8% into the 5% record, carrying the extra on each order as its
// No-Rush bonus. Money never changes: cashbackAmount is not written, and every moved order must recompute to its stored
// cashback both before and after the move or nothing moves. Driven by scripts/consolidate-store-cards.ts.
import { computeCashback } from './cashback.ts';
import { ratesOn, type RateEntry } from './cardRates.ts';

export const TARGET_CARD_ID = 1;
export const RETIRED_CARD_IDS = [3, 4, 20];

type CardRow = { id: number; last4: string | null; userId: number | null; rewardsRate: number | null; excludeShippingFromCashback: boolean; retiredAt: Date | null; rateHistory: RateEntry[] };
type OrderRow = { id: number; cardId: number | null; orderDate: Date; cost: number; shippingCost: number; insuranceCost: number; cashbackAmount: number; noRushBonusPercent: number | null; delayedShipping: boolean; locked: boolean };

/** The slice of the Prisma client this touches, so a test can pass a real client on a fake DB. */
export type Db = {
  creditCard: { findMany(a: unknown): Promise<CardRow[]>; updateMany(a: unknown): Promise<unknown> };
  order: { findMany(a: unknown): Promise<OrderRow[]>; update(a: unknown): Promise<unknown> };
  $transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
};

export type CardSummary = { cardId: number; moved: number; bonusSet: number; bonusKept: number; refused: number; refusedIds: number[]; lockedMoved: number };
export type Report = {
  applied: boolean;
  perCard: CardSummary[];
  storedCentsBefore: number;
  storedCentsAfter: number;
  lockedMoved: number;
  mismatchIds: { id: number; storedCents: number; beforeCents: number; afterCents: number }[];
  aborted: string | null;
};

const cents = (n: number) => Math.round(n * 100);

export async function consolidateStoreCards(db: Db, opts: { apply: boolean }): Promise<Report> {
  const report: Report = { applied: false, perCard: [], storedCentsBefore: 0, storedCentsAfter: 0, lockedMoved: 0, mismatchIds: [], aborted: null };
  const run = async (tx: Db): Promise<Report> => {
    const cards = await tx.creditCard.findMany({ where: { id: { in: [TARGET_CARD_ID, ...RETIRED_CARD_IDS] } }, include: { rateHistory: true } });
    const byId = new Map(cards.map(c => [c.id, c]));
    const target = byId.get(TARGET_CARD_ID);
    if (!target) { report.aborted = 'target card missing'; return report; }
    for (const id of RETIRED_CARD_IDS) {
      const c = byId.get(id);
      if (c && (c.last4 !== target.last4 || c.userId !== target.userId)) { report.aborted = `card ${id} is not the same physical card as card ${TARGET_CARD_ID}`; return report; }
    }
    const orders = await tx.order.findMany({ where: { cardId: { in: RETIRED_CARD_IDS } }, orderBy: { id: 'asc' } });
    const plan: { o: OrderRow; bonus: number | null; setBonus: boolean }[] = [];
    const sum = new Map<number, CardSummary>(RETIRED_CARD_IDS.map(id => [id, { cardId: id, moved: 0, bonusSet: 0, bonusKept: 0, refused: 0, refusedIds: [], lockedMoved: 0 }]));
    for (const o of orders) {
      const s = sum.get(o.cardId!)!;
      const old = byId.get(o.cardId!)!;
      const oldRate = ratesOn(old, o.orderDate).rewardsRate;
      const baseRate = ratesOn(target, o.orderDate).rewardsRate;
      if (oldRate == null || baseRate == null || oldRate < baseRate) { s.refused++; s.refusedIds.push(o.id); continue; }
      const diff = oldRate - baseRate;
      if (o.noRushBonusPercent == null) { plan.push({ o, bonus: diff > 0 ? diff : null, setBonus: diff > 0 }); s.bonusSet += diff > 0 ? 1 : 0; }
      else if (Math.abs(oldRate - (baseRate + o.noRushBonusPercent)) < 1e-9) { plan.push({ o, bonus: o.noRushBonusPercent, setBonus: false }); s.bonusKept++; }
      else { s.refused++; s.refusedIds.push(o.id); continue; }
      s.moved++;
      if (o.locked) { s.lockedMoved++; report.lockedMoved++; }
    }
    // The invariant: stored cashback == computeCashback(the order as it will be after the move). An order that breaks it
    // is refused and listed (ids and cents), not moved; the rest still go. The pre-move figure is informational only.
    const moving: typeof plan = [];
    for (const p of plan) {
      const { o, bonus } = p;
      const old = byId.get(o.cardId!)!;
      const after = computeCashback(o.cost, o.shippingCost, o.insuranceCost, ratesOn(target, o.orderDate).rewardsRate!, target.excludeShippingFromCashback, bonus ?? 0);
      if (cents(after) !== cents(o.cashbackAmount)) {
        const before = computeCashback(o.cost, o.shippingCost, o.insuranceCost, ratesOn(old, o.orderDate).rewardsRate!, old.excludeShippingFromCashback, 0);
        const s = sum.get(o.cardId!)!;
        s.moved--; s.refused++; s.refusedIds.push(o.id);
        if (p.setBonus) s.bonusSet--; else if (o.noRushBonusPercent != null) s.bonusKept--;
        if (o.locked) { s.lockedMoved--; report.lockedMoved--; }
        report.mismatchIds.push({ id: o.id, storedCents: cents(o.cashbackAmount), beforeCents: cents(before), afterCents: cents(after) });
        continue;
      }
      report.storedCentsBefore += cents(o.cashbackAmount);
      moving.push(p);
    }
    plan.length = 0; plan.push(...moving);
    report.perCard = [...sum.values()];
    if (opts.apply) {
      for (const { o, bonus, setBonus } of plan) {
        // cashbackAmount is deliberately absent. delayedShipping goes with a new bonus because the order form only adds the bonus when it is on.
        await tx.order.update({ where: { id: o.id }, data: { cardId: TARGET_CARD_ID, ...(setBonus ? { noRushBonusPercent: bonus, ...(o.delayedShipping ? {} : { delayedShipping: true }) } : {}) } });
      }
      await tx.creditCard.updateMany({ where: { id: { in: RETIRED_CARD_IDS }, retiredAt: null }, data: { retiredAt: new Date() } });
      const after = await tx.order.findMany({ where: { id: { in: plan.map(p => p.o.id) } } });
      report.storedCentsAfter = after.reduce((a, o) => a + cents(o.cashbackAmount), 0);
      if (report.storedCentsAfter !== report.storedCentsBefore || after.some(o => o.cardId !== TARGET_CARD_ID)) throw new Error('post-move check failed');
      report.applied = true;
    } else {
      report.storedCentsAfter = report.storedCentsBefore;
    }
    return report;
  };
  return opts.apply ? db.$transaction(run) : run(db);
}

/** Counts, ids and cents only. */
export function formatReport(r: Report): string {
  const lines = [r.applied ? 'APPLIED' : 'DRY RUN (nothing written)'];
  for (const c of r.perCard) lines.push(`card ${c.cardId}: moved ${c.moved}, bonus set ${c.bonusSet}, bonus kept ${c.bonusKept}, refused ${c.refused}${c.refusedIds.length ? ` (order ids ${c.refusedIds.join(',')})` : ''}, locked moved ${c.lockedMoved}`);
  lines.push(`stored cashback cents before ${r.storedCentsBefore}, after ${r.storedCentsAfter}`);
  lines.push(`locked orders moved ${r.lockedMoved}`);
  for (const m of r.mismatchIds) lines.push(`REFUSED (stored cashback differs from the post-move value) order id ${m.id}: stored ${m.storedCents}, before ${m.beforeCents}, after ${m.afterCents}`);
  if (r.aborted) lines.push(`ABORTED: ${r.aborted}`);
  return lines.join('\n');
}
