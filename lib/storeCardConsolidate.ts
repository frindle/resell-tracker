// One-off: fold the Amazon Store Card records at 6/7/8% into the 5% record, carrying the extra on each order as its
// No-Rush bonus. Every order on a retired record moves (lib/storeCardFold.ts): its cashback as the app computes it is the
// same before and after, and cashbackAmount is never written. Driven by scripts/consolidate-store-cards.ts.
import { type RateEntry } from './cardRates.ts';
import { foldStoreOrder, type FoldCard } from './storeCardFold.ts';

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

export type CardSummary = { cardId: number; moved: number; bonusSet: number; bonusKept: number; bonusChanged: number; delayedSet: number; refused: number; refusedIds: number[]; lockedMoved: number };
export type Report = {
  applied: boolean;
  perCard: CardSummary[];
  storedCentsBefore: number;
  storedCentsAfter: number;
  lockedMoved: number;
  /** Orders whose stored cashback already differed from what the app computes; they still move, money untouched. */
  alreadyDiffered: { id: number; storedCents: number; computedCents: number }[];
  /** An existing bonus that disagreed with the old record's rate: the implied one was written. */
  bonusConflicts: { id: number; oldPercent: number; newPercent: number }[];
  /** One row per moved order: the restore record. */
  moves: { id: number; oldCard: number; newBonus: number; cashbackCents: number }[];
  /** Orders that could not be expressed on card 1 (should stay empty). */
  refused: { id: number; reason: string }[];
  aborted: string | null;
};

const cents = (n: number) => Math.round(n * 100);

export async function consolidateStoreCards(db: Db, opts: { apply: boolean }): Promise<Report> {
  const report: Report = { applied: false, perCard: [], storedCentsBefore: 0, storedCentsAfter: 0, lockedMoved: 0, alreadyDiffered: [], bonusConflicts: [], moves: [], refused: [], aborted: null };
  const run = async (tx: Db): Promise<Report> => {
    const cards = await tx.creditCard.findMany({ where: { id: { in: [TARGET_CARD_ID, ...RETIRED_CARD_IDS] } }, include: { rateHistory: true } });
    const byId = new Map(cards.map(c => [c.id, c]));
    const target = byId.get(TARGET_CARD_ID);
    if (!target) { report.aborted = 'target card missing'; return report; }
    for (const id of RETIRED_CARD_IDS) {
      const c = byId.get(id);
      if (!c) continue;
      if (c.last4 !== target.last4 || c.userId !== target.userId) { report.aborted = `card ${id} is not the same physical card as card ${TARGET_CARD_ID}`; return report; }
      if (c.excludeShippingFromCashback !== target.excludeShippingFromCashback) { report.aborted = `card ${id} differs from card ${TARGET_CARD_ID} on shipping cashback`; return report; }
    }
    const orders = await tx.order.findMany({ where: { cardId: { in: RETIRED_CARD_IDS } }, orderBy: { id: 'asc' } });
    const foldCards = new Map<number, FoldCard>(cards.map(c => [c.id, c]));
    const sum = new Map<number, CardSummary>(RETIRED_CARD_IDS.map(id => [id, { cardId: id, moved: 0, bonusSet: 0, bonusKept: 0, bonusChanged: 0, delayedSet: 0, refused: 0, refusedIds: [], lockedMoved: 0 }]));
    const plan: { o: OrderRow; data: Record<string, unknown> }[] = [];
    for (const o of orders) {
      const s = sum.get(o.cardId!)!;
      const f = foldStoreOrder({ ...o, cardId: o.cardId! }, foldCards);
      if (!f.ok) {
        if (f.kind === 'rate') { report.aborted = `order ${o.id}: ${f.reason}`; return report; }
        s.refused++; s.refusedIds.push(o.id); report.refused.push({ id: o.id, reason: f.reason }); continue;
      }
      if (cents(o.cashbackAmount) !== f.beforeCents) report.alreadyDiffered.push({ id: o.id, storedCents: cents(o.cashbackAmount), computedCents: f.beforeCents });
      if (f.bonusConflict) { s.bonusChanged++; report.bonusConflicts.push({ id: o.id, oldPercent: f.oldBonus!, newPercent: f.newBonus ?? 0 }); }
      else if (f.bonusSet) s.bonusSet++;
      else if ((f.newBonus ?? 0) > 0) s.bonusKept++;
      if (f.delayedSet) s.delayedSet++;
      s.moved++;
      if (o.locked) { s.lockedMoved++; report.lockedMoved++; }
      report.storedCentsBefore += cents(o.cashbackAmount);
      report.moves.push({ id: o.id, oldCard: o.cardId!, newBonus: f.newBonus ?? 0, cashbackCents: cents(o.cashbackAmount) });
      plan.push({ o, data: f.data });
    }
    report.perCard = [...sum.values()];
    if (opts.apply) {
      // cashbackAmount is deliberately absent from every write.
      for (const { o, data } of plan) await tx.order.update({ where: { id: o.id }, data });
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

/** Counts, ids, enums and cents only. */
export function formatReport(r: Report): string {
  const lines = [r.applied ? 'APPLIED' : 'DRY RUN (nothing written)'];
  for (const c of r.perCard) lines.push(`card ${c.cardId}: moved ${c.moved}, bonus set ${c.bonusSet}, bonus kept ${c.bonusKept}, bonus changed ${c.bonusChanged}, delayedShipping set ${c.delayedSet}, refused ${c.refused}${c.refusedIds.length ? ` (order ids ${c.refusedIds.join(',')})` : ''}, locked moved ${c.lockedMoved}`);
  lines.push(`stored cashback cents before ${r.storedCentsBefore}, after ${r.storedCentsAfter}`);
  lines.push(`locked orders moved ${r.lockedMoved}`);
  for (const m of r.alreadyDiffered) lines.push(`ALREADY DIFFERED (moved anyway) order id ${m.id}: stored ${m.storedCents}, computed ${m.computedCents}`);
  for (const m of r.bonusConflicts) lines.push(`BONUS REPLACED order id ${m.id}: ${m.oldPercent} -> ${m.newPercent}`);
  for (const m of r.refused) lines.push(`REFUSED order id ${m.id}: ${m.reason}`);
  lines.push('MOVES (id oldCard newBonus cashbackCents)');
  for (const m of r.moves) lines.push(`${m.id} ${m.oldCard} ${m.newBonus} ${m.cashbackCents}`);
  if (r.aborted) lines.push(`ABORTED: ${r.aborted}`);
  return lines.join('\n');
}
