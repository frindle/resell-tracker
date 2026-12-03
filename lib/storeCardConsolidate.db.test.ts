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
const { cardWriteFor, postCardError, putCardWrite, patchCardWrite } = await import('./storeCardWrite.ts');
const { loadImportCards } = await import('./importCardLoad.ts');
const { checkStoreCards } = await import('./storeCardCheck.ts');
const { compareOrder } = await import('./amazonCompare.ts');
const { editedCashback } = await import('./storeCard.ts');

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

test('dry run writes nothing; apply moves EVERY order to card 1 with the implied bonus and leaves cashback byte-identical', async () => {
  const { orders } = await world('mig', { conflict: true });
  const before = await snapshot();
  const dry = await consolidateStoreCards(prisma as never, { apply: false });
  assert.equal(dry.applied, false);
  assert.deepEqual(await snapshot(), before);
  assert.equal((await prisma.order.findMany({ where: { cardId: { in: [3, 4, 20] } } })).length, 5);

  const rep = await consolidateStoreCards(prisma as never, { apply: true });
  assert.equal(rep.aborted, null);
  assert.equal(rep.applied, true);
  assert.deepEqual(rep.refused, []);
  assert.deepEqual(await snapshot(), before); // every cashbackAmount, locked ones included, unchanged
  const by = Object.fromEntries(rep.perCard.map(c => [c.cardId, c]));
  assert.deepEqual([by[3].moved, by[3].bonusSet, by[3].refused], [2, 2, 0]);
  assert.deepEqual([by[4].moved, by[4].bonusSet, by[4].bonusChanged, by[4].lockedMoved], [2, 1, 1, 1]); // e held bonus 1 on a 7% record: the implied 2 wins
  assert.deepEqual([by[20].moved, by[20].bonusKept], [1, 1]);
  assert.deepEqual(rep.bonusConflicts, [{ id: orders.e.id, oldPercent: 1, newPercent: 2 }]);
  assert.equal(rep.lockedMoved, 1);
  assert.equal(rep.storedCentsBefore, rep.storedCentsAfter);
  assert.deepEqual(rep.moves.map(m => [m.id, m.oldCard, m.newBonus]), [[orders.a.id, 3, 1], [orders.b.id, 3, 1], [orders.c.id, 4, 2], [orders.d.id, 20, 3], [orders.e.id, 4, 2]]);
  const text = formatReport(rep);
  assert.ok(!/T-mig|Store card|4242/.test(text), 'no order numbers, names or last4s in the output');
  assert.ok(text.includes(`${orders.a.id} 3 1 600`), 'the restore record line');

  const o = (id: number) => prisma.order.findUniqueOrThrow({ where: { id } });
  for (const k of ['a', 'b', 'c', 'd', 'e'] as const) assert.equal((await o(orders[k].id)).cardId, 1);
  assert.equal((await o(orders.a.id)).noRushBonusPercent, 1);
  assert.equal((await o(orders.c.id)).noRushBonusPercent, 2);
  assert.equal((await o(orders.d.id)).noRushBonusPercent, 3);
  const e = await o(orders.e.id);
  assert.deepEqual([e.cardId, e.noRushBonusPercent, e.delayedShipping, e.cashbackAmount], [1, 2, true, 7]);
  assert.equal((await o(orders.f.id)).noRushBonusPercent, null); // card 1's own order untouched
  assert.equal((await prisma.creditCard.findMany({ where: { retiredAt: { not: null } } })).length, 3);
  assert.equal((await prisma.creditCard.findUniqueOrThrow({ where: { id: 1 } })).retiredAt, null);
  assert.deepEqual((await checkStoreCards(prisma as never)), { onRetiredCards: 0, bonusWithoutDelayed: [], differing: [], baselineStillDiffering: 0 });

  const again = await consolidateStoreCards(prisma as never, { apply: true }); // second --apply: a no-op
  assert.deepEqual(again.perCard.map(c => c.moved), [0, 0, 0]);
  assert.deepEqual(again.moves, []);
  assert.deepEqual(await snapshot(), before);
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

test('an order whose stored cashback already differed from its recompute still moves, money untouched, and is listed', async () => {
  const { orders } = await world('differ', { badCashback: true });
  const rep = await consolidateStoreCards(prisma as never, { apply: true });
  assert.equal(rep.aborted, null);
  assert.deepEqual(rep.alreadyDiffered, [{ id: orders.a.id, storedCents: 900, computedCents: 600 }]);
  const a = await prisma.order.findUniqueOrThrow({ where: { id: orders.a.id } });
  assert.deepEqual([a.cardId, a.noRushBonusPercent, a.delayedShipping, a.cashbackAmount], [1, 1, true, 9]);
});

test('an order the app cannot express on card 1 (old rate below it) is refused and keeps cardId, bonus, delayedShipping and cashback exactly', async () => {
  const { orders } = await world('refuse');
  await prisma.creditCard.update({ where: { id: 3 }, data: { rewardsRate: 4 } });
  const rep = await consolidateStoreCards(prisma as never, { apply: true });
  assert.equal(rep.aborted, null);
  assert.deepEqual(rep.refused.map(r => r.id), [orders.a.id, orders.b.id]);
  const kept = await prisma.order.findUniqueOrThrow({ where: { id: orders.a.id } });
  assert.deepEqual([kept.cardId, kept.noRushBonusPercent, kept.delayedShipping, kept.cashbackAmount], [3, null, false, 6]);
  assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: orders.c.id } })).cardId, 1);
});

test('abort before writing: sibling with a different shipping rule, last4 or an unknown rate on an order date', async () => {
  for (const [name, change] of [['ship', { excludeShippingFromCashback: true }], ['last4', { last4: '9999' }], ['rate', { rewardsRate: null }]] as const) {
    await world(`abort-${name}`);
    await prisma.creditCard.update({ where: { id: 20 }, data: change });
    const snap = await prisma.order.findMany({ orderBy: { id: 'asc' } });
    const rep = await consolidateStoreCards(prisma as never, { apply: true });
    assert.ok(rep.aborted, name);
    assert.deepEqual(await prisma.order.findMany({ orderBy: { id: 'asc' } }), snap, name);
    assert.equal(await prisma.creditCard.count({ where: { retiredAt: { not: null } } }), 0, name);
  }
});

test('card-20 orders: bonus kept at 8% moves; 11% stored (counted twice) also moves, listed as already differing', async () => {
  const { userId } = await world('c20');
  const mk = (cashbackAmount: number, extra: Record<string, unknown>) => prisma.order.create({ data: { userId, platform: 'Acme', orderNumber: `T-c20-${++n}`, orderDate: new Date('2026-11-05T20:00:00Z'), cost: 100, cardId: 20, cashbackAmount, ...extra } });
  const ok = await mk(8, { noRushBonusPercent: 3, delayedShipping: true }), twice = await mk(11, { noRushBonusPercent: 3, delayedShipping: true });
  const keptNoFlag = await mk(8, { noRushBonusPercent: 3, delayedShipping: false }); // bonus held, flag off: a later form save would drop it
  const rep = await consolidateStoreCards(prisma as never, { apply: true });
  assert.equal(rep.aborted, null);
  for (const o of [ok, twice, keptNoFlag]) assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).cardId, 1);
  assert.deepEqual(rep.alreadyDiffered.map(d => d.id), [twice.id]);
  const k = await prisma.order.findUniqueOrThrow({ where: { id: keptNoFlag.id } });
  assert.deepEqual([k.noRushBonusPercent, k.delayedShipping, k.cashbackAmount], [3, true, 8]);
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

// An order already differing before the move: card 20 (8%) with a stored 11.00 (the bonus counted twice). No write path may touch its cashback.
const mkDiffered = (userId: number, name: string) => prisma.order.create({ data: { userId, platform: 'Acme', orderNumber: `T-${name}-diff-${++n}`, orderDate: new Date('2026-11-05T20:00:00Z'), cost: 100, cardId: 20, cashbackAmount: 11, noRushBonusPercent: 3, delayedShipping: true } });

// ---- replay: re-syncs and saves after (and before) the migration never change card, bonus, delayedShipping or cashback ----
async function resyncOnce(userId: number, orderId: number, rowExtra: Record<string, unknown>, opts: { replace?: boolean } = {}) {
  const { picker, familyCards } = await loadImportCards(prisma, userId); // the import route's own card loading
  const existing = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
  const r = { orderDate: '2026-11-05', cost: existing.cost, shippingCost: 0, paymentLast4: '4242', ...rowExtra } as never;
  const swapTo = opts.replace && existing.cardId != null ? picker.resolveCardId(r) : null;
  const f = picker.resync(existing, r, swapTo, false, familyCards);
  await prisma.order.update({ where: { id: orderId }, data: { cardId: f.cardId, cashbackAmount: f.cashbackAmount, ...f.bonus } });
}
const money = async (id: number) => { const o = await prisma.order.findUniqueOrThrow({ where: { id } }); return [o.cardId, o.noRushBonusPercent, o.delayedShipping, o.cashbackAmount]; };
const VARIANTS: [string, Record<string, unknown>, { replace?: boolean }][] = [
  ['scraped with the bonus', { paymentRatePercent: 8, noRushBonusPercent: 3 }, {}],
  ['scraped without the bonus', { paymentRatePercent: 5 }, {}],
  ['scraped with a different bonus', { paymentRatePercent: 7, noRushBonusPercent: 1 }, {}],
  ['replaceCard', { paymentRatePercent: 8, noRushBonusPercent: 3 }, { replace: true }],
  ['replaceCard without bonus', { paymentRatePercent: 5 }, { replace: true }],
  ['naming the old card id explicitly', { cardId: '20', paymentRatePercent: 8, noRushBonusPercent: 3 }, {}],
  ['naming card 4 explicitly', { cardId: '4' }, { replace: true }],
];

test('replay after the migration: no re-sync, order-form save or card re-check changes a moved order', async () => {
  const { userId, orders } = await world('replay');
  const g = await mkDiffered(userId, 'replay');
  await consolidateStoreCards(prisma as never, { apply: true });
  for (const k of ['a', 'b', 'c', 'd', 'e', 'g'] as const) {
    const id = k === 'g' ? g.id : orders[k].id, settled = await money(id);
    for (const [name, row, opts] of VARIANTS) { await resyncOnce(userId, id, row, opts); assert.deepEqual(await money(id), settled, `${k}: ${name}`); }
    // the order form save: the cashback it computes for card 1 at the stored bonus equals the stored one (except the one that already differed)
    const o = await prisma.order.findUniqueOrThrow({ where: { id } });
    if (k !== 'g') assert.equal(editedCashback({ cost: o.cost, shipping: 0, insurance: 0, rate: 5, excludeShipping: false, cardId: 1, delayedShipping: o.delayedShipping, noRushBonusPercent: o.noRushBonusPercent }), o.cashbackAmount, `${k}: form save`);
    assert.deepEqual((await cardWriteFor(userId, id, 1)).ok && (await cardWriteFor(userId, id, 1)), { ok: true, data: { cardId: 1 } });
    // the card re-check from a page scrape (PR 316)
    const bonus = o.noRushBonusPercent ?? 0;
    const a = compareOrder(
      { orderNumber: o.orderNumber!, orderDate: '2026-11-05', cost: o.cost, itemDescription: 'Widget', shippingAddress: '100 Example St, Testville, ZZ 00000', trackingNumbers: [], paymentLast4: '4242', paymentRatePercent: 5 + bonus, ...(bonus ? { noRushBonusPercent: bonus } : {}), taxAmount: 0, trackUrls: [] } as never,
      { id, orderNumber: o.orderNumber, orderDate: o.orderDate, cost: o.cost, itemDescription: 'Widget', shippingAddress: '100 Example St, Testville, ZZ 00000', trackingNumbers: null, taxAmount: 0, cardId: 1, cardLast4s: ['4242'], noRushBonusPercent: o.noRushBonusPercent, locked: false, cancelled: false, userEditedFields: null, hasPhoto: true } as never,
      { savedCardLast4s: new Set(['4242']) });
    assert.equal(a.discrepancies.filter(d => d.field === 'card').length, 0, `${k}: card re-check`);
  }
});

test('replay on an UNmigrated order (deploy before --apply): the re-sync ends it on card 1 with the implied bonus, cashback unchanged', async () => {
  for (const [name, row, opts] of VARIANTS) {
    const { userId, orders } = await world(`gap-${name}`);
    const g = await mkDiffered(userId, `gap-${name}`);
    const todo = [orders.a, orders.c, orders.d, orders.e, g];
    for (const ord of todo) {
      const stored = (await money(ord.id))[3];
      await resyncOnce(userId, ord.id, row, opts);
      const [cardId, bonus, delayed, cb] = await money(ord.id);
      const implied = { [orders.a.id]: 1, [orders.c.id]: 2, [orders.d.id]: 3, [orders.e.id]: 2, [g.id]: 3 }[ord.id];
      assert.deepEqual([cardId, bonus, delayed, cb], [1, implied, true, stored], `${name} order ${ord.id}`);
    }
  }
});

test('a scraped bonus never stacks on a retired record, and an explicit retired id is card 1 plus the implied bonus', async () => {
  const { userId } = await world('retstack');
  const active = await prisma.creditCard.findMany({ where: { userId, id: 1 }, include: { lastFours: true, rateHistory: true } });
  const retired = await prisma.creditCard.findMany({ where: { userId, id: { in: [3, 4, 20] } }, include: { lastFours: true, rateHistory: true } });
  const p = makeCardPicker(active, undefined, retired);
  const r = { orderDate: '2026-11-05', cost: 100, shippingCost: 0, noRushBonusPercent: 2 };
  assert.equal(p.cashbackFor(r, 4), 7); // not 9
  assert.equal(p.resolveCardId({ ...r, cardId: '20' }), 1);
  assert.equal(p.bonusFor({ ...r, cardId: '20' }, 1), 3);
  assert.equal(p.cashbackFor({ ...r, cardId: '20' }, 1), 8);
  const nonStore = makeCardPicker([{ id: 9, last4: '1111', rewardsRate: 2, excludeShippingFromCashback: false, rateHistory: [], lastFours: [] }]);
  assert.deepEqual(nonStore.bonusFields({ ...r, paymentLast4: '1111' }, 9, { noRushBonusPercent: 1 }), { delayedShipping: true, noRushBonusPercent: 2 }); // other cards behave as before the fold
});

test('writes naming a retired record become card 1 plus the bonus; the check script counts a clean state', async () => {
  const { userId, orders } = await world('write');
  const w = await cardWriteFor(userId, orders.c.id, 4);
  assert.deepEqual(w, { ok: true, data: { cardId: 1, noRushBonusPercent: 2, delayedShipping: true } });
  assert.deepEqual(await cardWriteFor(userId, orders.f.id, 9), { ok: true, data: { cardId: 9 } });
  const c = await checkStoreCards(prisma as never);
  assert.equal(c.onRetiredCards, 5);
  await prisma.order.update({ where: { id: orders.f.id }, data: { noRushBonusPercent: 1, delayedShipping: false } });
  assert.deepEqual((await checkStoreCards(prisma as never)).bonusWithoutDelayed, [orders.f.id]);
  assert.deepEqual((await checkStoreCards(prisma as never, [])).differing.map(d => d.id), []);
  await prisma.order.update({ where: { id: orders.f.id }, data: { cashbackAmount: 1, delayedShipping: true } });
  assert.deepEqual((await checkStoreCards(prisma as never)).differing.map(d => d.id), [orders.f.id]);
  assert.equal((await checkStoreCards(prisma as never, [orders.f.id])).baselineStillDiffering, 1);
});

test('P1: a migrated card-1 order with stored cashback 0 and a stored bonus, re-synced by a row with no rate or bonus, is filled at card 1 plus its own bonus', async () => {
  const { userId } = await world('fill0');
  const o = await prisma.order.create({ data: { userId, platform: 'Acme', orderNumber: `T-fill0-${++n}`, orderDate: new Date('2026-11-05T20:00:00Z'), cost: 100, cardId: 4, cashbackAmount: 0 } });
  await consolidateStoreCards(prisma as never, { apply: true });
  assert.deepEqual(await money(o.id), [1, 2, true, 0]);
  await resyncOnce(userId, o.id, {}); // no rate, no bonus: what amazonIngest normally sends
  assert.deepEqual(await money(o.id), [1, 2, true, 7]); // not 5
  await resyncOnce(userId, o.id, {});
  assert.deepEqual(await money(o.id), [1, 2, true, 7]);
});

test('P2: a sibling at card 1\'s own rate folds to bonus 0 (not null), and a later scraped bonus is not written', async () => {
  const { userId } = await world('zero');
  await prisma.creditCard.update({ where: { id: 3 }, data: { rewardsRate: 5 } });
  const o = await prisma.order.create({ data: { userId, platform: 'Acme', orderNumber: `T-zero-${++n}`, orderDate: new Date('2026-11-05T20:00:00Z'), cost: 100, cardId: 3, cashbackAmount: 5 } });
  const rep = await consolidateStoreCards(prisma as never, { apply: true });
  assert.equal(rep.aborted, null);
  assert.deepEqual(await money(o.id), [1, 0, false, 5]);
  await resyncOnce(userId, o.id, { paymentRatePercent: 7, noRushBonusPercent: 2 });
  assert.deepEqual(await money(o.id), [1, 0, false, 5]);
  const { picker } = await loadImportCards(prisma, userId);
  assert.equal(picker.mayWriteBonus(1, 0), false);
});

test('P3: saving an order that sits on a retired card (migration refused it) with that same card is ok and writes no card; another retired card still folds', async () => {
  const { userId, orders } = await world('same');
  await prisma.creditCard.update({ where: { id: 3 }, data: { rewardsRate: 4 } });
  const rep = await consolidateStoreCards(prisma as never, { apply: true });
  assert.deepEqual(rep.refused.map(r => r.id), [orders.a.id, orders.b.id]);
  assert.deepEqual(await cardWriteFor(userId, orders.a.id, 3), { ok: true, data: {} });
  assert.equal((await cardWriteFor(userId, orders.a.id, 4)).ok, false); // a different retired card still errors on the refused order
  const data: Record<string, unknown> = { cardId: '3' };
  assert.equal(await patchCardWrite(userId, orders.a.id, data), null);
  assert.equal(data.cardId, 3); // left as the order has it
});

test('route wiring: POST names a retired card -> 400 message; PUT and PATCH fold it; the import loads only active cards and resyncs through the picker', async () => {
  const { userId, orders } = await world('wiring');
  assert.match(postCardError('4')!, /merged into the Amazon Store Card/);
  assert.match(postCardError(20)!, /merged/);
  assert.equal(postCardError('1'), null);
  assert.equal(postCardError(''), null);
  assert.equal(postCardError(undefined), null);
  // PUT: the form save sends the card as a string
  assert.deepEqual(await putCardWrite(userId, orders.c.id, '4', new Date('2026-11-05T20:00:00Z')), { ok: true, data: { cardId: 1, noRushBonusPercent: 2, delayedShipping: true } });
  assert.deepEqual(await putCardWrite(userId, orders.f.id, '', new Date('2026-11-05T20:00:00Z')), { ok: true, data: { cardId: null } });
  // PATCH mutates the data in place
  const patch: Record<string, unknown> = { cardId: '20', other: 1 };
  assert.equal(await patchCardWrite(userId, orders.d.id, patch), null);
  assert.deepEqual(patch, { cardId: 1, other: 1 }); // card 20 already holds its bonus 3: only the card changes
  const unassign: Record<string, unknown> = { cardId: '' };
  assert.equal(await patchCardWrite(userId, orders.f.id, unassign), null);
  assert.equal(unassign.cardId, null);
  assert.match((await patchCardWrite(9999999, orders.c.id, { cardId: '4' }))!, /not found/);
  // import: after the retire, only card 1 is a candidate; before it, retired records are still read for the extra
  const before = await loadImportCards(prisma, userId);
  assert.deepEqual(before.userCards.map(c => c.id).sort(), [1, 3, 4, 20]);
  await consolidateStoreCards(prisma as never, { apply: true });
  const after = await loadImportCards(prisma, userId);
  assert.deepEqual(after.userCards.map(c => c.id), [1]);
  assert.deepEqual(after.retiredCards.map(c => c.id).sort(), [3, 4, 20]);
  assert.deepEqual([...after.familyCards.keys()].sort(), [1, 3, 4, 20]);
  assert.equal(after.picker.resolveCardId({ orderDate: '2026-11-05', cost: 1, shippingCost: 0, paymentLast4: '4242', paymentRatePercent: 7 }), 1);
  // the import update writes what resync returns (cashback, bonus, card)
  await prisma.order.update({ where: { id: orders.c.id }, data: { cashbackAmount: 0 } });
  await resyncOnce(userId, orders.c.id, { paymentRatePercent: 7 });
  assert.deepEqual(await money(orders.c.id), [1, 2, true, 3.5]);
});
