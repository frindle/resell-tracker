// DB-level test of the store-card consolidation (lib/storeCardConsolidate.ts) and what reads the retired cards, against a
// real SQLite file. Invented data only. Run with `npm run test:store-card-db`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'store-card-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma } = await import('./db.ts');
const { consolidateStoreCards, formatReport } = await import('./storeCardConsolidate.ts');
const { makeCardPicker } = await import('./importCard.ts');
const { loadSavedCardLast4s } = await import('./amazonExisting.ts');
const { orderCardOkForAccount } = await import('./books/cardTiesLoad.ts');
const svc = await import('./books/bank/service.ts');
const { loadLearned } = await import('./books/cardTiesLoad.ts');
const { listPickerCards, bankPickerCards } = await import('./cardPickers.ts');
const { STATS_MILES_SELECT } = await import('./statsSelect.ts');
const { calcMiles } = await import('./analytics.ts');

after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

let n = 0;
async function world(name: string, opts: { conflict?: boolean; badCashback?: boolean } = {}) {
  await prisma.order.deleteMany({}); await prisma.creditCard.deleteMany({});
  const userId = (await prisma.user.create({ data: { name } })).id;
  for (const [id, rate] of [[1, 5], [3, 6], [4, 7], [20, 8]] as const) {
    await prisma.creditCard.create({ data: { id, userId, name: `Store card ${rate}`, last4: '4242', rewardsRate: rate } });
  }
  const mk = (cardId: number, cost: number, cashbackAmount: number, extra: Record<string, unknown> = {}) =>
    prisma.order.create({ data: { userId, platform: 'Acme', orderNumber: `T-${name}-${++n}`, orderDate: new Date('2026-11-05T20:00:00Z'), cost, cardId, cashbackAmount, ...extra } });
  const orders = {
    a: await mk(3, 100, opts.badCashback ? 9 : 6),
    b: await mk(3, 33.33, 2),                                              // 6% of 33.33 = 2.00
    c: await mk(4, 50, 3.5, { locked: true }),
    d: await mk(20, 100, 8, { noRushBonusPercent: 3, delayedShipping: true }), // bonus already set and consistent
    e: await mk(4, 100, 7, opts.conflict ? { noRushBonusPercent: 1, delayedShipping: true } : {}),
    f: await mk(1, 100, 5),
  };
  return { userId, orders };
}
const snapshot = async () => (await prisma.order.findMany({ orderBy: { id: 'asc' } })).map(o => ({ id: o.id, cb: o.cashbackAmount, locked: o.locked }));

test('dry run writes nothing; apply moves every order to card 1 with the bonus and leaves cashback byte-identical', async () => {
  const { orders } = await world('mig', { conflict: true });
  const before = await snapshot();
  const dry = await consolidateStoreCards(prisma as never, { apply: false });
  assert.equal(dry.applied, false);
  assert.deepEqual(await snapshot(), before);
  assert.equal((await prisma.order.findMany({ where: { cardId: { in: [3, 4, 20] } } })).length, 5);

  const rep = await consolidateStoreCards(prisma as never, { apply: true });
  assert.equal(rep.aborted, null);
  assert.equal(rep.applied, true);
  assert.deepEqual(await snapshot(), before); // every cashbackAmount, locked ones included, unchanged
  const by = Object.fromEntries(rep.perCard.map(c => [c.cardId, c]));
  assert.deepEqual([by[3].moved, by[3].bonusSet, by[3].refused], [2, 2, 0]);
  assert.deepEqual([by[4].moved, by[4].bonusSet, by[4].refused, by[4].lockedMoved], [1, 1, 1, 1]); // e conflicts: bonus 1 on a 7% card
  assert.deepEqual([by[20].moved, by[20].bonusKept], [1, 1]);
  assert.deepEqual(by[4].refusedIds, [orders.e.id]);
  assert.equal(rep.lockedMoved, 1);
  assert.equal(rep.storedCentsBefore, rep.storedCentsAfter);
  assert.ok(!/T-mig|Store card|4242/.test(formatReport(rep)), 'no order numbers, names or last4s in the output');

  const o = (id: number) => prisma.order.findUniqueOrThrow({ where: { id } });
  for (const k of ['a', 'b', 'c', 'd'] as const) assert.equal((await o(orders[k].id)).cardId, 1);
  assert.equal((await o(orders.a.id)).noRushBonusPercent, 1);
  assert.equal((await o(orders.c.id)).noRushBonusPercent, 2);
  assert.equal((await o(orders.d.id)).noRushBonusPercent, 3);
  const e = await o(orders.e.id); // the conflict stays put, all four columns untouched
  assert.deepEqual([e.cardId, e.noRushBonusPercent, e.delayedShipping, e.cashbackAmount], [4, 1, true, 7]);
  assert.equal((await prisma.creditCard.findMany({ where: { retiredAt: { not: null } } })).length, 3);
  assert.equal((await prisma.creditCard.findUniqueOrThrow({ where: { id: 1 } })).retiredAt, null);

  const again = await consolidateStoreCards(prisma as never, { apply: true }); // second run: only the refused one is left
  assert.deepEqual(again.perCard.map(c => c.moved), [0, 0, 0]);
  assert.equal((await o(orders.e.id)).cardId, 4);
});

test('a second run with nothing left is a no-op', async () => {
  await world('noop');
  await consolidateStoreCards(prisma as never, { apply: true });
  const snap = await prisma.order.findMany({ orderBy: { id: 'asc' } });
  const again = await consolidateStoreCards(prisma as never, { apply: true });
  assert.equal(again.aborted, null);
  assert.deepEqual(again.perCard.map(c => c.moved + c.refused), [0, 0, 0]);
  assert.deepEqual(await prisma.order.findMany({ orderBy: { id: 'asc' } }), snap);
});

test('an order whose stored cashback differs from its post-move value is refused and listed; the rest still move', async () => {
  const { orders } = await world('abort', { badCashback: true });
  const rep = await consolidateStoreCards(prisma as never, { apply: true });
  assert.equal(rep.aborted, null);
  assert.deepEqual(rep.mismatchIds.map(m => [m.id, m.storedCents, m.afterCents]), [[orders.a.id, 900, 600]]);
  assert.equal(rep.perCard.find(c => c.cardId === 3)!.refused, 1);
  const kept = await prisma.order.findUniqueOrThrow({ where: { id: orders.a.id } }); // refused: all four columns exactly as they were
  assert.deepEqual([kept.cardId, kept.noRushBonusPercent, kept.delayedShipping, kept.cashbackAmount], [3, null, false, 9]);
  assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: orders.b.id } })).cardId, 1);
});

test('card-20 orders with the bonus already set: stored at 8% moves, stored at 11% (rate plus bonus counted twice) is refused', async () => {
  const { userId } = await world('c20');
  const mk = (cashbackAmount: number) => prisma.order.create({ data: { userId, platform: 'Acme', orderNumber: `T-c20-${++n}`, orderDate: new Date('2026-11-05T20:00:00Z'), cost: 100, cardId: 20, cashbackAmount, noRushBonusPercent: 3, delayedShipping: true } });
  const ok = await mk(8), twice = await mk(11);
  const rep = await consolidateStoreCards(prisma as never, { apply: true });
  assert.equal(rep.aborted, null);
  assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: ok.id } })).cardId, 1);
  assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: twice.id } })).cardId, 20);
  assert.ok(rep.perCard.find(c => c.cardId === 20)!.refusedIds.includes(twice.id));
});

test('an import between deploy and apply, with all four records still active, lands on card 1 plus the bonus at the same money', async () => {
  const { userId } = await world('gap');
  const cards = await prisma.creditCard.findMany({ where: { userId, retiredAt: null }, include: { lastFours: true, rateHistory: true } });
  assert.equal(cards.length, 4);
  const pick = makeCardPicker(cards);
  const r = { paymentLast4: '4242', paymentRatePercent: 8, noRushBonusPercent: 3, orderDate: '2026-11-05', cost: 100, shippingCost: 0 };
  const id = pick.resolveCardId(r);
  assert.equal(id, 1);
  assert.equal(pick.cashbackFor(r, id), 8);
});

test('a retired card is in no picker or matcher', async () => {
  const { userId } = await world('ret');
  await prisma.creditCard.create({ data: { userId, name: 'Old retired', last4: '7777', rewardsRate: 6, retiredAt: new Date() } });
  await consolidateStoreCards(prisma as never, { apply: true });
  assert.deepEqual((await prisma.creditCard.findMany({ where: { userId, retiredAt: null }, select: { id: true } })).map(c => c.id), [1]);
  assert.equal((await loadSavedCardLast4s(userId)).has('7777'), false); // the scrape's saved-card matching
  assert.equal((await loadSavedCardLast4s(userId)).has('4242'), true);
  const cards = await prisma.creditCard.findMany({ where: { userId, retiredAt: null }, include: { lastFours: true, rateHistory: true } });
  const pick = makeCardPicker(cards);
  assert.equal(pick.resolveCardId({ paymentLast4: '4242', orderDate: '2026-11-05', cost: 1, shippingCost: 0 }), 1);
  assert.equal(pick.resolveCardId({ paymentLast4: '7777', orderDate: '2026-11-05', cost: 1, shippingCost: 0 }), null);
});

test('the bank card guard links a store-card charge to a moved order', async () => {
  const { userId, orders } = await world('bank');
  await consolidateStoreCards(prisma as never, { apply: true });
  const acct = await prisma.bankAccount.create({ data: { userId, provider: 'ofx', providerAccountId: 'ofx:bank', name: 'Bank acct', last4: '4242', creditCardId: 1 } });
  assert.equal(await orderCardOkForAccount(userId, acct.id, 1), true);
  const t = await prisma.bankTransaction.create({ data: { userId, bankAccountId: acct.id, providerTxnId: 'x1', source: 'ofx', postedDate: '2026-11-08', amountCents: -600, description: 'made up' } });
  await svc.applyMatchAction(userId, t.id, { action: 'link', orderId: orders.a.id }); // moved off card 3
  assert.equal(await prisma.bankMatch.count({ where: { txnId: t.id } }), 1);
});

// A db whose order.update fails on its 3rd call, or writes cashback on its 2nd, to prove the transaction and the post-move check.
function wrapped(mode: 'fail' | 'cashback') {
  let calls = 0;
  const wrapTx = (tx: any): any => ({
    creditCard: tx.creditCard,
    order: {
      findMany: (a: unknown) => tx.order.findMany(a),
      update: (a: any) => {
        calls++;
        if (mode === 'fail' && calls === 3) throw new Error('forced failure');
        if (mode === 'cashback' && calls === 2) return tx.order.update({ ...a, data: { ...a.data, cashbackAmount: 99 } });
        return tx.order.update(a);
      },
    },
    $transaction: (fn: any) => fn(wrapTx(tx)),
  });
  return { ...wrapTx(prisma), $transaction: (fn: any) => (prisma as any).$transaction((tx: any) => fn(wrapTx(tx))) };
}

test('one transaction: a failure part-way leaves no order moved and no card retired', async () => {
  await world('tx');
  const snap = await prisma.order.findMany({ orderBy: { id: 'asc' } });
  await assert.rejects(consolidateStoreCards(wrapped('fail') as never, { apply: true }), /forced failure/);
  assert.deepEqual(await prisma.order.findMany({ orderBy: { id: 'asc' } }), snap);
  assert.equal(await prisma.creditCard.count({ where: { retiredAt: { not: null } } }), 0);
});

test('the post-move check rolls everything back when a write changed stored cashback', async () => {
  await world('pm');
  const snap = await prisma.order.findMany({ orderBy: { id: 'asc' } });
  await assert.rejects(consolidateStoreCards(wrapped('cashback') as never, { apply: true }), /post-move check failed/);
  assert.deepEqual(await prisma.order.findMany({ orderBy: { id: 'asc' } }), snap);
});

test('card ties are still learned for orders that sit on a retired card', async () => {
  const { userId } = await world('ties');
  await prisma.creditCard.update({ where: { id: 3 }, data: { retiredAt: new Date() } });
  const acct = await prisma.bankAccount.create({ data: { userId, provider: 'ofx', providerAccountId: 'ofx:ties', name: 'Tie acct' } });
  for (let i = 0; i < 2; i++) {
    const o = await prisma.order.create({ data: { userId, platform: 'Acme', orderNumber: `T-ties-${++n}`, orderDate: new Date('2027-02-05T20:00:00Z'), cost: 10, cardId: 3 } });
    const t = await prisma.bankTransaction.create({ data: { userId, bankAccountId: acct.id, providerTxnId: `tie${++n}`, source: 'ofx', postedDate: '2027-02-10', amountCents: -1000, description: 'made up' } });
    await prisma.bankMatch.create({ data: { userId, txnId: t.id, kind: 'order_charge', refId: o.id, amountCents: 1000, matchedBy: 'user' } });
  }
  assert.deepEqual((await loadLearned(userId)).learned.map(t => [t.cardId, t.accountId]), [[3, acct.id]]);
});

test('the card list: a retired card is omitted, and returned labelled only when asked for by id; the bank picker never lists it', async () => {
  const { userId } = await world('pick');
  await consolidateStoreCards(prisma as never, { apply: true });
  assert.deepEqual((await listPickerCards(userId)).map(c => c.id), [1]);
  const kept = await listPickerCards(userId, 20);
  assert.deepEqual(kept.map(c => c.id).sort((a, b) => a - b), [1, 20]);
  assert.ok(kept.find(c => c.id === 20)!.retiredAt, 'carries retiredAt for the label');
  assert.equal(kept.find(c => c.id === 1)!.retiredAt, null);
  assert.deepEqual((await bankPickerCards(userId)).map(c => c.id), [1]);
});

test('dashboard miles through the real query shape: a moved order keeps its 6x', async () => {
  const { userId, orders } = await world('miles');
  await prisma.cardMerchantRate.create({ data: { cardId: 1, merchant: 'Acme', pointsPerDollar: 5 } });
  await consolidateStoreCards(prisma as never, { apply: true });
  const rows = await prisma.order.findMany({ where: { userId, id: orders.a.id }, select: { cost: true, shippingCost: true, insuranceCost: true, platform: true, orderDate: true, ...STATS_MILES_SELECT } });
  assert.equal(calcMiles(rows[0] as never), 600); // 100 x (5 + 1), not 500
});
