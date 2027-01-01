// Store names, notes, own dates, half shares, reviewed marks and the budget's first day, against a real SQLite file. All data is made up.
// Run with `npm run test:budget-db`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'budget-edit-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
process.env.EXTENSION_DATA_KEY = 'cd'.repeat(32); // made-up 64-hex key
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma, upsertSetting } = await import('../db.ts');
const { NextRequest } = await import('next/server.js');
const { listTxns, getMonthPayload } = await import('./monthService.ts');
const { recurringRows } = await import('./billsService.ts');
const { getPrefs } = await import('./prefs.ts');
const txnsRoute = await import('../../app/api/budget/txns/route.ts');
const prefsRoute = await import('../../app/api/budget/prefs/route.ts');

after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

let n = 0;
const user = async () => {
  const id = (await prisma.user.create({ data: { name: `user${n++}` } })).id;
  await upsertSetting(id, 'budget.enabled', 'true');
  return id;
};
const as = (id: number | null) => { (globalThis as { __testCookies?: Record<string, string> }).__testCookies = id == null ? {} : { resell_uid: String(id) }; };
const req = (url: string, method = 'GET', body?: unknown) => new NextRequest(`http://internal.invalid${url}`, { method, headers: { 'content-type': 'application/json' }, body: body == null ? undefined : JSON.stringify(body) });
const account = (userId: number) => prisma.bankAccount.create({ data: { userId, provider: 'ofx', providerAccountId: `p${n++}`, name: `Test Account ${n}`, kind: 'bank' } });
const txn = (userId: number, bankAccountId: number, postedDate: string, amountCents: number, description = 'ACME CAFE 1234') =>
  prisma.bankTransaction.create({ data: { userId, bankAccountId, providerTxnId: `t${n++}`, postedDate, amountCents, description, source: 'ofx' } });
const category = (userId: number, name: string, kind = 'spending') => prisma.budgetCategory.create({ data: { userId, groupName: 'Test', name, kind } });
const assign = (userId: number, txnId: number, categoryId: number) => prisma.budgetTxn.create({ data: { userId, txnId, categoryId, source: 'user' } });
const patch = (body: unknown) => txnsRoute.PATCH(req('/api/budget/txns', 'PATCH', body));
const list = (userId: number, month = '2026-12') => listTxns(userId, { month });
const one = async (userId: number, txnId: number, month?: string) => (await list(userId, month)).find(r => r.txnId === txnId);

test('a note and the reviewed mark are kept, and only on your own charges', async () => {
  const u = await user(), other = await user(), a = await account(u);
  const x = await txn(u, a.id, '2026-12-10', -1000), y = await txn(u, a.id, '2026-12-11', -2000);
  as(u);
  assert.equal((await patch({ txnIds: [x.id], note: '  for the trip ' })).status, 200);
  assert.equal((await patch({ txnIds: [x.id, y.id], reviewed: true })).status, 200);
  assert.deepEqual((await list(u)).map(r => [r.txnId, r.note, r.reviewed]), [[y.id, null, true], [x.id, 'for the trip', true]]);
  await patch({ txnIds: [x.id], note: '' });
  assert.equal((await one(u, x.id))!.note, null);
  assert.equal((await one(u, x.id))!.reviewed, true, 'clearing the note leaves the mark');
  assert.equal((await patch({ txnIds: [x.id, y.id], note: 'both' })).status, 400);
  assert.equal((await patch({ txnIds: [x.id], note: 'x'.repeat(501) })).status, 400);
  as(other);
  assert.equal((await patch({ txnIds: [x.id], reviewed: false })).status, 404);
});

test('a charge moved to another month counts there, and the bank row keeps its day', async () => {
  const u = await user(), a = await account(u), c = await category(u, 'Food');
  const x = await txn(u, a.id, '2027-01-02', -5000);
  await assign(u, x.id, c.id);
  as(u);
  assert.equal((await patch({ txnIds: [x.id], date: '2026-12-30' })).status, 200);
  const r = (await one(u, x.id))!;
  assert.deepEqual([r.date, r.bankDate], ['2026-12-30', '2027-01-02']);
  assert.equal(await one(u, x.id, '2027-01'), undefined);
  assert.equal((await getMonthPayload(u, '2026-12', '2027-01-03')).spendCents, 5000);
  assert.equal((await getMonthPayload(u, '2027-01', '2027-01-03')).spendCents, 0);
  assert.equal((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: x.id } })).postedDate, '2027-01-02');
  assert.equal((await patch({ txnIds: [x.id], date: '2026-02-30' })).status, 400);
  await patch({ txnIds: [x.id], date: '2027-01-02' });
  assert.equal((await prisma.budgetEdit.findUniqueOrThrow({ where: { txnId: x.id } })).date, null, "the bank's own day is no change");
});

test('half of one charge, half of a whole store, and back', async () => {
  const u = await user(), a = await account(u);
  const x = await txn(u, a.id, '2026-12-01', -10001, 'POWER CO 1'), y = await txn(u, a.id, '2026-12-20', -8000, 'POWER CO 2'), z = await txn(u, a.id, '2026-12-21', -3000, 'OTHER SHOP');
  const counted = async () => { const m = new Map((await list(u)).map(r => [r.txnId, r.countedCents])); return [x, y, z].map(t => m.get(t.id)); };
  as(u);
  await patch({ txnIds: [x.id], half: true, halfStore: false });
  assert.deepEqual(await counted(), [-5001, -8000, -3000]);
  await patch({ txnIds: [x.id], half: true, halfStore: true });
  assert.deepEqual(await counted(), [-5001, -4000, -3000]);
  assert.equal((await one(u, y.id))!.halfStore, true);
  const later = await txn(u, a.id, '2026-12-28', -600, 'POWER CO 3');
  assert.equal((await one(u, later.id))!.countedCents, -300, 'a new charge follows the store');
  await patch({ txnIds: [y.id], half: false, halfStore: false });
  assert.deepEqual(await counted(), [-10001, -8000, -3000]);
  assert.deepEqual((await getPrefs(u)).halfStores, []);
});

test('a split charge keeps its proportions when half is switched', async () => {
  const u = await user(), a = await account(u), c = await category(u, 'Food'), d = await category(u, 'Home');
  const x = await txn(u, a.id, '2026-12-05', -10000);
  await prisma.budgetTxn.createMany({ data: [{ userId: u, txnId: x.id, categoryId: c.id, amountCents: 7000, source: 'user' }, { userId: u, txnId: x.id, categoryId: d.id, amountCents: 3000, source: 'user' }] });
  as(u);
  await patch({ txnIds: [x.id], half: true });
  assert.deepEqual((await one(u, x.id))!.parts.map(p => p.cents), [-3500, -1500]);
  await patch({ txnIds: [x.id], half: false });
  assert.deepEqual((await one(u, x.id))!.parts.map(p => p.cents), [-7000, -3000]);
});

test('charges before the first day leave the budget but still show monthly bills', async () => {
  const u = await user(), a = await account(u);
  for (const d of ['2026-10-05', '2026-11-05', '2026-12-05']) await txn(u, a.id, d, -4000, 'GYM CLUB');
  as(u);
  const put = (start: unknown) => prefsRoute.PUT(req('/api/budget/prefs', 'PUT', { start }));
  assert.equal((await put('2026-12-01')).status, 200);
  assert.equal((await list(u, '2026-11')).length, 0);
  assert.equal((await list(u)).length, 1);
  assert.equal((await getMonthPayload(u, '2026-12', '2026-12-31')).firstDataMonth, '2026-12');
  assert.equal((await recurringRows(u)).length, 3);
  const x = (await list(u))[0];
  assert.equal((await patch({ txnIds: [x.txnId], date: '2026-11-30' })).status, 400);
  assert.equal(await prisma.bankTransaction.count({ where: { userId: u } }), 3, 'nothing is deleted');
  assert.equal((await put('soon')).status, 400);
  await put(null);
  assert.equal((await list(u, '2026-11')).length, 1);
});

test('a charge Books matched to an order says what was bought', async () => {
  const u = await user(), a = await account(u);
  await upsertSetting(u, 'books.enabled', 'true');
  const o = await prisma.order.create({ data: { userId: u, platform: 'Amazon', orderNumber: 'T-1', orderDate: new Date('2026-12-09T20:00:00Z'), cost: 12.5, itemDescription: 'Desk lamp' } });
  const x = await txn(u, a.id, '2026-12-10', -1250), y = await txn(u, a.id, '2026-12-11', -900);
  for (const [t, refId] of [[x, o.id], [y, 0]] as const) await prisma.bankMatch.create({ data: { userId: u, txnId: t.id, kind: 'personal', refId, amountCents: -t.amountCents } });
  assert.deepEqual((await list(u)).map(r => r.items), [null, 'Desk lamp']);
});

test('a corrected store name is used everywhere in the budget, and the bank row keeps its own', async () => {
  const u = await user(), a = await account(u);
  const x = await txn(u, a.id, '2026-12-09', -10000, 'PET INSURER GROCERY AUCTION HOUSE'), y = await txn(u, a.id, '2026-12-10', -2000, 'AUCTION HOUSE');
  as(u);
  await patch({ txnIds: [y.id], half: true, halfStore: true });
  assert.equal((await patch({ txnIds: [x.id], name: ' Auction House ' })).status, 200);
  const r = (await one(u, x.id))!;
  assert.deepEqual([r.desc, r.bankDesc, r.key], ['Auction House', 'PET INSURER GROCERY AUCTION HOUSE', (await one(u, y.id))!.key]);
  assert.equal(r.countedCents, -5000, 'it follows the half setting of its real store');
  assert.equal((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: x.id } })).description, 'PET INSURER GROCERY AUCTION HOUSE');
  await patch({ txnIds: [x.id], name: '' });
  assert.equal((await one(u, x.id))!.desc, 'PET INSURER GROCERY AUCTION HOUSE');
  assert.equal((await one(u, x.id))!.countedCents, -10000);
  assert.equal((await patch({ txnIds: [x.id, y.id], name: 'Both' })).status, 400);
  assert.equal((await patch({ txnIds: [x.id], name: 'x'.repeat(101) })).status, 400);
});
