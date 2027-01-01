// The year-end snapshot against a real SQLite file. Run with `npm run test:books-db`. All data is made up.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'year-end-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma, upsertSetting } = await import('../../db.ts');
const { takeSnapshot, readSnapshot, listSnapshots, addItem, exportSnapshot, runScheduledSnapshots, openingFromSnapshot } = await import('./service.ts');
const { PrismaStore } = await import('../prismaStore.ts');
const { loadOrders } = await import('../service.ts');
const { buildOpening, EMPTY_OPENING } = await import('../opening.ts');
const { dumpDb } = await import('../testsupport/dumpDb.ts');

const NOW = new Date('2027-01-01T07:56:00Z'); // 2026-12-31 23:56 in Los Angeles
const OWN = ['YearEndSnapshot', 'YearEndSnapshotItem'];
const day = (d: string) => new Date(`${d}T20:00:00Z`);
const ids: Record<string, number> = {};
let me = 0, other = 0;

before(async () => {
  me = (await prisma.user.create({ data: { name: 'one' } })).id;
  other = (await prisma.user.create({ data: { name: 'two' } })).id;
  const group = await prisma.buyer.create({ data: { name: 'BuyingGroup' } });
  const card = await prisma.creditCard.create({ data: { userId: me, name: 'Test Card', last4: '1111' } });
  const lone = await prisma.creditCard.create({ data: { userId: me, name: 'Unfed Card' } });
  const mk = async (key: string, data: object) => { ids[key] = (await prisma.order.create({ data: { userId: me, platform: 'Acme', orderDate: day('2026-12-10'), cost: 100, ...data } })).id; };
  await mk('stock', { orderNumber: 'S-1', cashbackAmount: 5 });
  await mk('owed', { salePrice: 130, buyerId: group.id, cardId: card.id });
  await mk('received', { salePrice: 140, buyerId: group.id, bgCredited: true });
  await mk('partpaid', { salePrice: 150, buyerId: group.id, bgPaidAmount: 60 });
  await mk('paid', { salePrice: 160, buyerId: group.id, bgPaidAmount: 160, salePriceSynced: true });
  await mk('next', { orderDate: day('2027-01-02') });
  await mk('ignored', { ignoredByRule: true, cost: 999 });
  await mk('cancelled', { cancelled: true });
  await mk('gift', { platform: 'CardCenter', cost: 200, salePrice: 95 });
  await prisma.giftCard.createMany({ data: [
    { orderId: ids.gift, merchant: 'Shop', value: 100, cardNumber: 'x1', ccSubmittedAt: day('2026-12-12'), ccPurchasePrice: 95, ccPaymentStatus: 'Completed', ccPaymentDueAt: day('2026-12-20') },
    { orderId: ids.gift, merchant: 'Shop', value: 100, cardNumber: 'x2' },
  ] });
  await mk('returning', { cost: 80, returnedCost: 40 });
  await prisma.orderReturn.create({ data: { orderId: ids.returning, itemName: 'Thing', quantity: 1, status: 'in_transit' } });
  await prisma.orderCommission.create({ data: { userId: me, orderId: ids.stock, amountCents: 700, payee: 'Pat Example', date: '2026-12-10' } });
  const bank = await prisma.bankAccount.create({ data: { userId: me, provider: 'ofx', providerAccountId: 'a', name: 'Checking', kind: 'bank' } });
  await prisma.statementBalance.createMany({ data: [
    { bankAccountId: bank.id, date: '2026-12-31', balanceCents: 500000, source: 'simplefin' }, { bankAccountId: bank.id, date: '2026-12-31', balanceCents: 500100, source: 'manual' },
    { bankAccountId: bank.id, date: '2027-01-01', balanceCents: 1, source: 'simplefin' },
  ] });
  const cardAcct = await prisma.bankAccount.create({ data: { userId: me, provider: 'ofx', providerAccountId: 'b', name: 'Card feed', kind: 'credit', creditCardId: card.id, balanceCents: -30000, balanceDate: '2026-12-01' } });
  await prisma.bankTransaction.create({ data: { userId: me, bankAccountId: cardAcct.id, providerTxnId: 't1', postedDate: '2026-12-11', amountCents: -10000, description: 'ACME', source: 'ofx', matchStatus: 'matched', links: { create: { userId: me, kind: 'order_charge', refId: ids.cancelled, amountCents: 10000 } } } });
  await prisma.loan.create({ data: { userId: me, kind: 'line', name: 'Credit line' } });
  void lone;
  // The other user's data must never appear in mine.
  await prisma.order.create({ data: { userId: other, platform: 'SECRETSHOP', orderDate: day('2026-12-01'), cost: 7777, itemDescription: 'SECRETITEM' } });
  await prisma.bankAccount.create({ data: { userId: other, provider: 'ofx', providerAccountId: 'z', name: 'SECRETBANK', balanceCents: 4242, balanceDate: '2026-12-31' } });
});
after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

const take = async (userId: number, o = {}) => { const r = await takeSnapshot(userId, { now: NOW, ...o }); assert.ok('id' in r); return r.id; };

test('the snapshot freezes stock, owed money, refunds, balances and commissions, and names what it could not read', async () => {
  const s = await readSnapshot(me, await take(me));
  const p = s.payload;
  assert.equal(p.asOf, '2026-12-31');
  assert.deepEqual(p.goods.map(r => [r.orderId, r.cents]), [[ids.stock, 9500], [ids.returning, 8000]]);
  assert.deepEqual(p.giftCards.map(r => [r.orderId, r.cents]), [[ids.gift, 10000]], 'half of the gift card order is unsent and still stock');
  const owed = Object.fromEntries(p.owed.map(r => [r.orderId, [r.cents, r.groupHas]]));
  assert.equal(owed[ids.owed][0], 13000);
  assert.deepEqual(owed[ids.received], [14000, 'yes']);
  assert.equal(owed[ids.partpaid][0], 9000, 'the rest of a part payment is still owed');
  assert.equal(owed[ids.paid], undefined);
  assert.deepEqual(p.refunds.map(r => [r.orderId, r.cents]).sort(), [[ids.cancelled, 10000], [ids.returning, 4000]].sort());
  assert.deepEqual(p.balances.map(b => [b.group, b.cents, b.date]), [['bank', 500100, '2026-12-31'], ['card', -30000, '2026-12-01']], 'a typed balance beats the feed on the same day; a later one is not used');
  assert.deepEqual(p.commissions.map(c => c.cents), [700]);
  const unread = p.unread.map(u => u.label).join('|');
  assert.match(unread, /Unfed Card/); assert.match(unread, /Credit line/); assert.match(unread, /Test Card/); assert.match(unread, /count of the goods/);
});

test('stock and receivables equal what the opening balance flow computes, plus the part payments it leaves out', async () => {
  const p = (await readSnapshot(me, await take(me))).payload;
  const orders = await loadOrders(me);
  const o = buildOpening(orders, EMPTY_OPENING, { goLive: '2027-01-01', now: NOW, events: await new PrismaStore().eventDates(orders.map(x => x.id)) });
  assert.equal(p.totals.goods + p.totals.giftCards, o.inventoryCents);
  assert.equal(p.totals.owed - 9000, o.receivableCents);
});

test('taking a snapshot writes its own two tables and nothing else, and a second press leaves the first alone', async () => {
  const db = await dumpDb(prisma, OWN);
  const a = await take(me), first = await readSnapshot(me, a);
  const b = await take(me);
  assert.notEqual(a, b);
  assert.deepEqual(await readSnapshot(me, a), first);
  assert.deepEqual(await dumpDb(prisma, OWN), db);
});

test('the database refuses to change or delete a snapshot or an added figure', async () => {
  const id = await take(me);
  const it = await addItem(me, id, { key: 'count', label: 'Counted', amountCents: 100, date: '2026-12-31' });
  await assert.rejects(prisma.yearEndSnapshot.update({ where: { id }, data: { payload: '{}' } }));
  await assert.rejects(prisma.yearEndSnapshot.delete({ where: { id } }));
  await assert.rejects(prisma.yearEndSnapshotItem.update({ where: { id: it.id }, data: { amountCents: 1 } }));
  await assert.rejects(prisma.yearEndSnapshotItem.delete({ where: { id: it.id } }));
  assert.equal((await readSnapshot(me, id)).intact, true);
});

test('a figure added by hand sits next to the record; a later one replaces it on screen and both are exported', async () => {
  const id = await take(me);
  await addItem(me, id, { key: 'other', label: '=Cash', amountCents: 1000, date: '2026-12-31' });
  await addItem(me, id, { key: 'other', label: '=Cash', amountCents: 2000, date: '2026-12-31' });
  for (const bad of [{ amountCents: 1.5 }, { date: '2026-02-30' }, { key: '' }]) await assert.rejects(addItem(me, id, { key: 'k', label: 'l', amountCents: 1, date: '2026-12-31', ...bad }));
  const csv = (await exportSnapshot(me, id)).body;
  assert.match(csv, /'=Cash,other,10\.00,.*replaced by a later entry/);
  assert.match(csv, /'=Cash,other,20\.00/);
  assert.match(csv, /Goods on hand, at cost.*TOTAL.*175\.00/);
});

test('the opening form starts from the newest snapshot: owed is positive, a figure added by hand wins, unknown amounts are named', async () => {
  const ledger = await prisma.ledgerAccount.create({ data: { userId: me, code: '1000', name: 'Checking', type: 'asset' } });
  await prisma.bankAccount.updateMany({ where: { userId: me, name: 'Checking' }, data: { ledgerAccountId: ledger.id } });
  const id = await take(me);
  const loan = await prisma.loan.findFirstOrThrow({ where: { userId: me } });
  const cardId = (await prisma.bankAccount.findFirstOrThrow({ where: { userId: me, name: 'Card feed' } })).creditCardId;
  const first = (await openingFromSnapshot(me, '2027-01-01'))!;
  assert.deepEqual([first.asOf, first.input.banks, first.input.cards, first.input.loans], ['2026-12-31', [{ accountId: ledger.id, cents: 500100 }], [{ cardId, cents: 30000 }], []]);
  assert.match(first.check.join('|'), /Credit line/);
  await addItem(me, id, { key: `loan:${loan.id}`, label: 'Credit line', amountCents: -25000, date: '2026-12-31' });
  const typed = (await openingFromSnapshot(me, '2027-01-01'))!;
  assert.deepEqual(typed.input.loans, [{ loanId: loan.id, cents: 25000 }]);
  assert.doesNotMatch(typed.check.join('|'), /Credit line/);
  assert.equal(await openingFromSnapshot(me, '2028-01-01'), null, 'no snapshot of that day');
});

test('one user can never read or add to another user\'s snapshot', async () => {
  const mine = await take(me), theirs = await take(other);
  await assert.rejects(readSnapshot(other, mine), /not found/);
  await assert.rejects(exportSnapshot(other, mine), /not found/);
  await assert.rejects(addItem(other, mine, { key: 'k', label: 'l', amountCents: 1, date: '2026-12-31' }), /not found/);
  assert.ok(!(await listSnapshots(other)).some(s => s.id === mine));
  assert.ok(!JSON.stringify(await readSnapshot(me, mine)).includes('SECRET'));
  const p = (await readSnapshot(other, theirs)).payload;
  assert.deepEqual([p.goods.length, p.balances.length, p.owed.length], [1, 1, 0]);
  assert.ok(!JSON.stringify(p).includes('Test Card'));
});

test('the automatic run covers every user once, only when due', async () => {
  assert.deepEqual(await runScheduledSnapshots(new Date('2026-12-31T20:00:00Z')), { taken: 0, failed: 0 });
  assert.deepEqual(await runScheduledSnapshots(NOW), { taken: 2, failed: 0 });
  assert.deepEqual(await runScheduledSnapshots(new Date('2027-01-01T07:58:00Z')), { taken: 0, failed: 0 });
  assert.deepEqual(await runScheduledSnapshots(new Date('2027-01-03T20:00:00Z')), { taken: 0, failed: 0 }, 'no late one when the night run worked');
});

test('stamps left by a trial of the books do not reach the snapshot', async () => {
  const plain = (await readSnapshot(me, await take(me))).payload;
  // A trial opening with go-live 2027-01-01 stamps every later event ON 2027-01-01 without calling it inferred.
  await upsertSetting(me, 'accounting.goLive', '2027-01-01');
  await prisma.orderEventDate.createMany({ data: [
    { orderId: ids.owed, event: 'sold', date: '2027-01-01', inferred: false }, { orderId: ids.received, event: 'sold', date: '2027-01-01', inferred: false },
    { orderId: ids.stock, event: 'sold', date: '2026-11-01', inferred: false }, { orderId: ids.stock, event: 'cb:0:99900:0:0', date: '2026-11-01', inferred: true },
  ] });
  const p = (await readSnapshot(me, await take(me))).payload;
  assert.deepEqual(p.totals, plain.totals);
  await prisma.orderEventDate.deleteMany({});
});
