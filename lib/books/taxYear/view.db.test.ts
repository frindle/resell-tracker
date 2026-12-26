// The 2026 view against a real SQLite file: it must not move the live books by one byte. Run with `npm run test:books-db`. All data is made up.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'tax-year-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma, upsertSetting } = await import('../../db.ts');
const { DEFAULT_GO_LIVE, applyOpening, reconcileInner, seedChart } = await import('../service.ts');
const { EMPTY_OPENING } = await import('../opening.ts');
const { PrismaStore } = await import('../prismaStore.ts');
const { buildYearView, saveAnswer } = await import('./service.ts');
const { takeSnapshot } = await import('../yearEnd/service.ts');
const { setMark } = await import('../start/marks.ts');
const { dumpDb } = await import('../testsupport/dumpDb.ts');

const at = (d: string) => new Date(`${d}T20:00:00Z`);
let me = 0, other = 0, group = 0, bank = 0, feed = 0;
const ids: Record<string, number> = {};

const tally = (month: string) => ({ month, final: true, hash: month, machines: [{ machine_id: 'm1', earnings_cents: 10000, depreciation_cents: 1500, power_cost_cents: 700, entries: [{ effect: 'capitalized', amount_cents: 200000, business_pct: 100 }] }], balances: null });
const fetched: string[] = [];
const fetchFn = (async (u: string) => {
  fetched.push(String(u));
  const m = /month=(.+)$/.exec(String(u));
  return Response.json(m ? tally(m[1]) : { months: ['2025-12', '2026-10', '2026-11', '2027-01'].map(month => ({ month, final: month !== '2026-11', hash: month })) });
}) as typeof fetch;
const opts = { now: at('2027-01-20'), fetchFn, ledgerUrl: 'http://ledger.invalid' };

async function world(userId: number, tag: string) {
  const mk = async (key: string, data: object) => { const o = await prisma.order.create({ data: { userId, platform: 'Acme', orderDate: at('2026-03-05'), cost: 100, shippingAddress: 'Newark, DE 19720', ...data } }); if (tag === '') ids[key] = o.id; return o.id; };
  await mk('sold', { salePrice: 130, buyerId: group, bgPaidAmount: 130, salePriceSynced: true, bgPaidAt: at('2026-04-01'), taxAmount: 7, cashbackAmount: 2 });
  await mk('held', { cost: 40 });
  await mk('older', { orderDate: at('2025-11-01'), cost: 25 });
  await mk('ignored', { ignoredByRule: true, salePrice: 1, buyerId: group, taxAmount: 99 });
  await mk('bloom', { ignoredByRule: true, darkbloomCategory: 'hardware', cost: 900, taxAmount: 60 });
}

before(async () => {
  me = (await prisma.user.create({ data: { name: 'one' } })).id;
  other = (await prisma.user.create({ data: { name: 'two' } })).id;
  group = (await prisma.buyer.create({ data: { name: 'Group Alpha' } })).id;
  await prisma.creditCard.create({ data: { userId: me, name: 'Test Card' } });
  await seedChart(new PrismaStore(), me);
  bank = (await prisma.ledgerAccount.create({ data: { userId: me, code: '1000', name: 'Checking', type: 'asset', business: 'shared' } })).id;
  await world(me, ''); await world(other, 'x');
  await prisma.order.create({ data: { userId: other, platform: 'SECRETSHOP', orderDate: at('2026-05-05'), cost: 5000, salePrice: 9000, buyerId: group, taxAmount: 400 } });
  feed = (await prisma.bankAccount.create({ data: { userId: me, provider: 'ofx', providerAccountId: 'a', name: 'Checking feed', kind: 'bank', ledgerAccountId: bank } })).id;
  const row = (n: string, cents: number, o: object = {}) => prisma.bankTransaction.create({ data: { userId: me, bankAccountId: feed, providerTxnId: n, postedDate: '2026-06-01', amountCents: cents, description: n, source: 'ofx', ...o } });
  await row('MYSTERY', -4200);
  await row('INTEREST', 300, { matchStatus: 'matched', links: { create: { userId: me, kind: 'interest', refId: 0, amountCents: 300 } } });
  await prisma.costEntry.create({ data: { userId: me, business: 'resell', date: '2026-05-01', amountCents: 1500, category: 'supplies', paidFromAccountId: bank } });
  await prisma.costEntry.create({ data: { userId: me, business: 'resell', date: '2027-01-05', amountCents: 9900, category: 'supplies', paidFromAccountId: bank } });
  await prisma.orderCommission.create({ data: { userId: me, orderId: ids.sold, amountCents: 300, payee: 'Pat Example', date: '2026-03-06' } });
  // Live 2027 books with bank posting on.
  await upsertSetting(me, 'accounting.enabled', 'true'); await upsertSetting(me, 'accounting.bankPosting', 'true');
  await takeSnapshot(me, { now: at('2027-01-01'), asOf: '2026-12-31' });
  await applyOpening(me, { ...EMPTY_OPENING, banks: [{ accountId: bank, cents: 100000 }] }, at('2027-01-02'));
  await prisma.order.update({ where: { id: ids.held }, data: { salePrice: 60, buyerId: group } }); // sold in January, no date anywhere
  await reconcileInner(me, at('2027-01-15'));
});
after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

test('building the 2026 view leaves every table byte for byte the same, and the live books still have nothing to post', async () => {
  assert.equal(DEFAULT_GO_LIVE, '2027-01-01');
  const db = await dumpDb(prisma);
  assert.ok(JSON.parse(db.JournalEntry).length >= 3 && 'PeriodLock' in db && 'OrderEventDate' in db);
  // The database file itself, with the write-ahead log folded in.
  const fileHash = async () => { await prisma.$queryRawUnsafe('PRAGMA wal_checkpoint(TRUNCATE)'); return createHash('sha256').update(readFileSync(path.join(dir, 'test.db'))).digest('hex'); };
  const file = await fileHash();
  const v = await buildYearView(me, opts);
  assert.deepEqual(v.errors, []);
  assert.equal(await fileHash(), file, 'the file is the same, byte for byte');
  assert.deepEqual(await dumpDb(prisma), db);
  const again = await reconcileInner(me, at('2027-01-15'));
  assert.deepEqual(Object.values(again).map(r => [r.posted, r.reversed]), [[0, 0], [0, 0], [0, 0], [0, 0]]);
  assert.deepEqual(await dumpDb(prisma), db);
  assert.ok(v.lines.every(l => l.date <= '2026-12-31'));
});

test('the worksheets hold the year\'s own sales, costs and Darkbloom months', async () => {
  const v = await buildYearView(me, opts);
  assert.equal(v.resell.line1Cents, 13000);
  assert.equal(v.resell.line4Cents, 9800, 'cost less cashback');
  assert.deepEqual(v.resell.expenses.map(e => [e.line, e.cents]), [['10', 300], ['22', 1500]]);
  assert.equal(v.darkbloom.line1Cents, 10000);
  assert.deepEqual(v.darkbloom.expenses.map(e => [e.line, e.cents]), [['13', 1500], ['25', 700]]);
  assert.ok(!fetched.some(u => u.includes('2027-01') || u.includes('2025-12')), 'only months of the year are read');
  assert.match(v.questions.find(q => q.key === 'dark_open')!.label, /2026-11/);
  // The order sold in January with no date anywhere is still stock on December 31, because the year-end record says so.
  assert.equal(v.inventory.totalCents, 4000 + 2500);
  assert.deepEqual(v.ties[0].differences, []);
  assert.deepEqual(v.unexplained.map(u => u.description), ['MYSTERY']);
  assert.match(v.accountant.find(a => a.topic === 'Equipment')!.fact, /\$2,000\.00 of Darkbloom equipment.*\$15\.00.*\$900\.00/);
  assert.match(v.accountant.find(a => a.topic === 'Bank interest')!.fact, /\$3\.00/);
  assert.deepEqual([v.salesTax.orders, v.salesTax.taxCents, v.salesTax.unknownOrders], [2, 700, 1]);
});

test('stock on January 1 is a question until it is answered, and the answer never reaches the books', async () => {
  const live = async () => { const d = await dumpDb(prisma, ['Setting']); return d; };
  const before = await live();
  const a = await buildYearView(me, opts);
  assert.ok(a.questions.some(q => q.key === 'start'));
  assert.equal(a.resell.partIII.beginInventoryCents, 2500, 'only what older orders show');
  await saveAnswer(me, { startCents: 10000, untrackedLeftCents: null });
  const b = await buildYearView(me, opts);
  assert.ok(b.questions.some(q => q.key === 'start_left') && !b.questions.some(q => q.key === 'start'));
  assert.deepEqual([b.resell.partIII.beginInventoryCents, b.resell.line4Cents], [10000, a.resell.line4Cents]);
  await saveAnswer(me, { startCents: 10000, untrackedLeftCents: 1500 });
  const c = await buildYearView(me, opts);
  assert.equal(c.resell.line4Cents, a.resell.line4Cents + 6000);
  assert.equal(c.inventory.totalCents, a.inventory.totalCents + 1500);
  await saveAnswer(me, { startCents: 0 });
  assert.ok((await buildYearView(me, opts)).questions.some(q => q.key === 'start_low'));
  for (const bad of [{ startCents: -1 }, { startCents: 1.5 }, { startCents: 'x' }]) await assert.rejects(saveAnswer(me, bad));
  assert.deepEqual(await live(), before);
  await saveAnswer(me, {});
});

test('one user\'s view never holds another user\'s rows, and only the owner gets Darkbloom months', async () => {
  const mine = JSON.stringify(await buildYearView(me, opts));
  assert.ok(!mine.includes('SECRETSHOP'));
  await saveAnswer(me, { startCents: 7777 });
  const theirs = await buildYearView(other, opts);
  assert.equal(theirs.startInventory.answer.startCents, null);
  assert.equal(theirs.resell.line1Cents, 13000 + 900000);
  assert.deepEqual([theirs.darkbloom.line1Cents, theirs.unexplained.length, theirs.resell.line28Cents], [0, 0, 0]);
  await saveAnswer(me, {});
});

test('a trial opening, its entries and its stamps do not change the view; a row marked made up is left out', async () => {
  const plain = async () => { const v = await buildYearView(other, opts); return JSON.stringify([v.resell, v.inventory, v.salesTax, v.startInventory]); };
  const clean = await plain();
  await seedChart(new PrismaStore(), other);
  const acct = (await prisma.ledgerAccount.create({ data: { userId: other, code: '1000', name: 'Trial bank', type: 'asset', business: 'shared' } })).id;
  await upsertSetting(other, 'accounting.goLive', '2026-06-01');
  await applyOpening(other, { ...EMPTY_OPENING, banks: [{ accountId: acct, cents: 123456 }] }, at('2026-06-02'));
  await reconcileInner(other, at('2026-06-10'));
  await upsertSetting(other, 'accounting.goLive', '2027-01-01');
  await applyOpening(other, { ...EMPTY_OPENING, banks: [{ accountId: acct, cents: 99 }] }, at('2026-12-02'));
  await reconcileInner(other, at('2026-12-10'));
  assert.equal(await plain(), clean);
  const cost = await prisma.costEntry.create({ data: { userId: other, business: 'resell', date: '2026-07-01', amountCents: 5000, category: 'supplies', paidFromAccountId: acct } });
  const v = await buildYearView(other, opts);
  assert.equal(v.resell.line28Cents, 5000);
  assert.match(v.questions.find(q => q.key === 'unconfirmed')!.detail, /1 cost/);
  await setMark(other, 'cost', cost.id, 'made_up');
  assert.equal(await plain(), clean);
});
