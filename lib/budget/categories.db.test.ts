// Budget categories, assignment, store rules, auto-sort and the review queue against a real SQLite file.
// Run with `npm run test:budget-db`. All data is made up; nothing touches the network.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'budget-categories-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
process.env.EXTENSION_DATA_KEY = 'cd'.repeat(32); // made-up 64-hex key
delete process.env.SESSION_SECRET;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma, upsertSetting, getSetting } = await import('../db.ts');
const { NextRequest } = await import('next/server.js');
const { exclusive } = await import('../books/exclusive.ts');
const { loadSlices } = await import('./load.ts');
const { getPrefs } = await import('./prefs.ts');
const { storeKey } = await import('./storeKey.ts');
const cats = await import('./categories.ts');
const { assignTxns, undoAssign, undoAutoSort } = await import('./assign.ts');
const { applyStoreRules } = await import('./applyRules.ts');
const { loadReview } = await import('./review.ts');
const svc = await import('../books/bank/service.ts');
const categoriesRoute = await import('../../app/api/budget/categories/route.ts');
const assignRoute = await import('../../app/api/budget/assign/route.ts');
const reviewRoute = await import('../../app/api/budget/review/route.ts');
const rulesRoute = await import('../../app/api/budget/rules/route.ts');
const ruleRoute = await import('../../app/api/budget/rules/[id]/route.ts');

after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

let n = 0;
const user = async (books = false, budget = true) => {
  const id = (await prisma.user.create({ data: { name: `user${n++}` } })).id;
  if (books) await upsertSetting(id, 'accounting.enabled', 'true');
  if (budget) await upsertSetting(id, 'budget.enabled', 'true');
  return id;
};
const account = (userId: number, kind = 'bank') => prisma.bankAccount.create({ data: { userId, provider: 'ofx', providerAccountId: `p${n++}`, name: `Test Account ${n}`, kind } });
const txn = (userId: number, bankAccountId: number, amountCents: number, description = 'ACME CAFE 1234', extra: object = {}) =>
  prisma.bankTransaction.create({ data: { userId, bankAccountId, providerTxnId: `t${n++}`, postedDate: '2026-11-10', amountCents, description, source: 'ofx', ...extra } });
const cat = async (userId: number, name: string) => (await prisma.budgetCategory.findFirstOrThrow({ where: { userId, name } })).id;
const as = (id: number | null) => { (globalThis as { __testCookies?: Record<string, string> }).__testCookies = id == null ? {} : { resell_uid: String(id) }; };
const post = (body: unknown) => new NextRequest('http://internal.invalid/api/budget/x', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const sliceOf = async (u: number, txnId: number) => (await loadSlices(u)).slices.filter(s => s.txnId === txnId).map(s => [s.categoryId, s.cents, s.source]);

test('seed: concurrent calls, also inside the lock, give exactly the 27 defaults once', async () => {
  const u = await user();
  await Promise.all([cats.ensureSeed(u), cats.ensureSeed(u), exclusive(u, () => cats.ensureSeed(u))]);
  assert.equal(await prisma.budgetCategory.count({ where: { userId: u } }), 27);
  assert.equal((await getSetting(u, 'budget.seeded'))?.value, 'true');
  await prisma.budgetCategory.delete({ where: { id: await cat(u, 'Hobbies') } });
  await cats.ensureSeed(u);
  assert.equal(await prisma.budgetCategory.count({ where: { userId: u } }), 26); // a third call changes nothing
});

test('categories: names unique ignoring case, rename keeps an alias, archive, delete only when unused, other users get 404', async () => {
  const u = await user(), v = await user();
  await cats.ensureSeed(u);
  await assert.rejects(cats.createCategory(u, { groupName: 'Food', name: ' groceries ', kind: 'spending' }), { status: 409 });
  await assert.rejects(cats.createCategory(u, { groupName: 'Food', name: 'X', kind: 'bogus' as 'spending' }), { status: 400 });
  await assert.rejects(cats.createCategory(u, { groupName: '', name: 'X', kind: 'spending' }), { status: 400 });
  const pets = await cats.createCategory(u, { groupName: 'Home', name: 'Pets', kind: 'spending' });
  assert.equal(pets.sort, 270);
  const renamed = await cats.updateCategory(u, pets.id, { name: 'Animals' });
  assert.deepEqual([renamed.name, renamed.aliases], ['Animals', ['pets']]);
  await assert.rejects(cats.updateCategory(u, pets.id, { name: 'groceries' }), { status: 409 });
  assert.match((await cats.updateCategory(u, pets.id, { rolloverOn: true })).rolloverFrom ?? '', /^\d{4}-\d{2}$/);
  assert.equal((await cats.updateCategory(u, pets.id, { rolloverOn: false })).rolloverFrom, null);
  assert.equal((await cats.updateCategory(u, pets.id, { archived: true })).archived, true);
  assert.equal((await cats.listCategories(u)).some(c => c.id === pets.id), false);
  assert.equal((await cats.listCategories(u, { archived: true })).some(c => c.id === pets.id), true);
  await assert.rejects(cats.updateCategory(v, pets.id, { name: 'Mine' }), { status: 404 });
  await assert.rejects(cats.deleteCategory(v, pets.id), { status: 404 });
  const a = await account(u);
  const t = await txn(u, a.id, -1000);
  await prisma.budgetTxn.create({ data: { userId: u, txnId: t.id, categoryId: await cat(u, 'Fuel'), source: 'user' } });
  await assert.rejects(cats.deleteCategory(u, await cat(u, 'Fuel')), { status: 409, message: 'in use, archive or merge instead' });
  await assert.rejects(assignTxns(u, { txnIds: [t.id], categoryId: pets.id }), { status: 409 }); // archived: not offered
  await cats.deleteCategory(u, pets.id);
  assert.equal(await prisma.budgetCategory.count({ where: { userId: u, name: 'Animals' } }), 0);
});

test('assign: whole row, parts, undo, income needs money in, pending and ignored rows are not found', async () => {
  const u = await user(), v = await user();
  await cats.ensureSeed(u); await cats.ensureSeed(v);
  const a = await account(u);
  const dining = await cat(u, 'Dining out'), groceries = await cat(u, 'Groceries'), fuel = await cat(u, 'Fuel'), pay = await cat(u, 'Pay');
  const t = await txn(u, a.id, -5000);
  const r = await assignTxns(u, { txnIds: [t.id], categoryId: dining });
  assert.deepEqual([r.changed, r.skipped], [1, 0]);
  assert.deepEqual(await sliceOf(u, t.id), [[dining, -5000, 'user']]);
  assert.deepEqual(await undoAssign(u, r.undo), { restored: 1 });
  assert.deepEqual(await sliceOf(u, t.id), [[null, -5000, null]]);

  const p = await assignTxns(u, { txnIds: [t.id], categoryId: null, parts: [{ categoryId: groceries, amountCents: 3000 }, { categoryId: fuel, amountCents: null }] });
  assert.deepEqual(await sliceOf(u, t.id), [[groceries, -3000, 'user'], [fuel, -2000, 'user']]);
  await assert.rejects(assignTxns(u, { txnIds: [t.id], categoryId: null, parts: [{ categoryId: groceries, amountCents: 3000 }, { categoryId: fuel, amountCents: 1000 }] }), { status: 400 });
  await assert.rejects(assignTxns(u, { txnIds: [t.id], categoryId: dining, parts: [{ categoryId: groceries, amountCents: 3000 }, { categoryId: fuel, amountCents: null }] }), { status: 400 });
  await undoAssign(u, p.undo);
  assert.deepEqual(await sliceOf(u, t.id), [[null, -5000, null]]);

  await assert.rejects(assignTxns(u, { txnIds: [t.id], categoryId: pay }), { status: 400, message: 'income categories need money in' });
  const pending = await txn(u, a.id, -900, 'ACME CAFE', { pending: true });
  const ignored = await txn(u, a.id, -300, 'ACME CAFE', { matchStatus: 'ignored' });
  for (const id of [pending.id, ignored.id]) await assert.rejects(assignTxns(u, { txnIds: [id], categoryId: dining }), { status: 404 });
  await assert.rejects(assignTxns(v, { txnIds: [t.id], categoryId: await cat(v, 'Dining out') }), { status: 404 }); // another user's row
  await assert.rejects(assignTxns(v, { txnIds: [t.id], categoryId: dining }), { status: 404 });
  await assert.rejects(assignTxns(u, { categoryId: dining }), { status: 400 });
  await assert.rejects(undoAssign(v, r.undo), { status: 404 });
});

test('always: a store rule, applied to the rows already waiting; the key bulk skips rows an income category cannot take; undo drops the rule', async () => {
  const u = await user();
  await cats.ensureSeed(u);
  const a = await account(u);
  const shopping = await cat(u, 'Shopping'), pay = await cat(u, 'Pay'), gifts = await cat(u, 'Gifts and donations');
  const one = await txn(u, a.id, -1000, 'ACME MARKET 12'), two = await txn(u, a.id, -2000, 'ACME MARKET 12'), back = await txn(u, a.id, 500, 'ACME MARKET 12');
  const key = storeKey('ACME MARKET 12');
  await assert.rejects(assignTxns(u, { key, categoryId: null, always: true }), { status: 400 });
  const r = await assignTxns(u, { key, categoryId: shopping, always: true });
  assert.deepEqual([r.changed, r.skipped, r.rule], [3, 0, { key, categoryId: shopping, applied: 3 }]);
  assert.equal(await prisma.budgetStoreRule.count({ where: { userId: u, key } }), 1);
  await undoAssign(u, r.undo);
  assert.equal(await prisma.budgetStoreRule.count({ where: { userId: u, key } }), 0);
  assert.equal(await prisma.budgetTxn.count({ where: { userId: u } }), 0);

  const inc = await assignTxns(u, { key, categoryId: pay, always: true });
  assert.deepEqual([inc.changed, inc.skipped, inc.rule?.applied], [1, 2, 1]);
  assert.deepEqual(await sliceOf(u, back.id), [[pay, 500, 'user']]);
  assert.deepEqual(await sliceOf(u, one.id), [[null, -1000, null]]);
  // A user rule replaces the rule it found; its undo puts the old one back.
  const swap = await assignTxns(u, { key, categoryId: shopping, always: true });
  assert.deepEqual(swap.undo.rule?.before, { categoryId: pay, source: 'user' });
  await undoAssign(u, swap.undo);
  assert.equal((await prisma.budgetStoreRule.findFirstOrThrow({ where: { userId: u, key } })).categoryId, pay);

  // applyStoreRules: new rows get the rule; no assignment of any kind is overwritten, a broad retailer key included.
  await prisma.budgetStoreRule.update({ where: { userId_key: { userId: u, key } }, data: { categoryId: shopping } });
  const later = await txn(u, a.id, -700, 'ACME MARKET 99');
  const outflowOnly = await applyStoreRules(u);
  assert.equal(outflowOnly.assigned, 3); // the two charges still waiting and the new one; the refund already holds Pay
  assert.deepEqual(await sliceOf(u, later.id), [[shopping, -700, 'rule']]);
  assert.deepEqual(await sliceOf(u, back.id), [[pay, 500, 'user']]);
  assert.equal((await prisma.budgetStoreRule.findFirstOrThrow({ where: { userId: u, key } })).hits, 3);

  const amz = await txn(u, a.id, -1499, 'AMZN Mktp US*AB1CD2');
  assert.equal(storeKey('AMZN Mktp US*AB1CD2'), 'amazon');
  await assignTxns(u, { txnIds: [amz.id], categoryId: gifts });
  await prisma.budgetStoreRule.create({ data: { userId: u, key: 'amazon', categoryId: shopping, source: 'user' } });
  const fresh = await txn(u, a.id, -2599, 'AMZN Mktp US*ZZ99');
  await applyStoreRules(u);
  assert.deepEqual(await sliceOf(u, amz.id), [[gifts, -1499, 'user']]);
  assert.deepEqual(await sliceOf(u, fresh.id), [[shopping, -2599, 'rule']]);
  assert.equal((await loadReview(u)).groups.find(g => g.key === 'amazon'), undefined); // nothing waiting under that key now
  await txn(u, a.id, -100, 'AMZN Mktp US*QQ11');
  assert.equal((await loadReview(u)).groups.find(g => g.key === 'amazon')?.broad, true);
});

test('pending row: not assignable; the posted row takes the store rule on the next pass; a user choice survives', async () => {
  const u = await user();
  await cats.ensureSeed(u);
  const a = await account(u);
  const dining = await cat(u, 'Dining out'), fuel = await cat(u, 'Fuel');
  const key = storeKey('ACME DINER 5');
  await prisma.budgetStoreRule.create({ data: { userId: u, key, categoryId: dining, source: 'user' } });
  const pend = await txn(u, a.id, -900, 'ACME DINER 5', { pending: true });
  await assert.rejects(assignTxns(u, { txnIds: [pend.id], categoryId: dining }), { status: 404, message: 'not found' });
  await applyStoreRules(u);
  assert.equal(await prisma.budgetTxn.count({ where: { userId: u } }), 0);
  await prisma.bankTransaction.delete({ where: { id: pend.id } });
  const posted = await txn(u, a.id, -900, 'ACME DINER 5');
  await applyStoreRules(u);
  assert.deepEqual(await sliceOf(u, posted.id), [[dining, -900, 'rule']]);
  await assignTxns(u, { txnIds: [posted.id], categoryId: fuel });
  await applyStoreRules(u);
  assert.deepEqual(await sliceOf(u, posted.id), [[fuel, -900, 'user']]);
});

test('merge: parts of one row keep their amounts, rules and limits move, kinds must match, the source is archived', async () => {
  const u = await user();
  await cats.ensureSeed(u);
  const a = await account(u);
  const mk = (name: string, kind = 'spending') => prisma.budgetCategory.create({ data: { userId: u, groupName: 'Test', name, kind } });
  const from = await mk('Cafe A'), to = await mk('Cafe B'), income = await mk('Side pay', 'income');
  const t1 = await txn(u, a.id, -3000), t2 = await txn(u, a.id, -3000), t3 = await txn(u, a.id, -500);
  const row = (txnId: number, categoryId: number, amountCents: number | null) => prisma.budgetTxn.create({ data: { userId: u, txnId, categoryId, amountCents, source: 'user' } });
  await row(t1.id, from.id, 1000); await row(t1.id, to.id, null);
  await row(t2.id, from.id, 1000); await row(t2.id, to.id, 500);
  await row(t3.id, from.id, null);
  await prisma.budgetLimit.create({ data: { userId: u, categoryId: from.id, limitCents: 100 } });
  await prisma.budgetLimit.create({ data: { userId: u, categoryId: from.id, month: '2026-11', limitCents: 200 } });
  await prisma.budgetLimit.create({ data: { userId: u, categoryId: from.id, month: '2026-12+', limitCents: 300 } }); // the target has its own usual limit, so this one stays behind
  await prisma.budgetLimit.create({ data: { userId: u, categoryId: to.id, limitCents: 999 } });
  await prisma.budgetStoreRule.create({ data: { userId: u, key: 'cafe a', categoryId: from.id, source: 'user' } });
  await assert.rejects(cats.mergeCategories(u, from.id, income.id), { status: 400 });
  await assert.rejects(cats.mergeCategories(u, from.id, from.id), { status: 400 });
  assert.deepEqual(await cats.mergeCategories(u, from.id, to.id), { moved: 3 });
  const left = (id: number) => prisma.budgetTxn.findMany({ where: { userId: u, txnId: id }, select: { categoryId: true, amountCents: true }, orderBy: { id: 'asc' } });
  assert.deepEqual(await left(t1.id), [{ categoryId: to.id, amountCents: 1000 }, { categoryId: to.id, amountCents: null }]);
  assert.deepEqual(await left(t2.id), [{ categoryId: to.id, amountCents: 1000 }, { categoryId: to.id, amountCents: 500 }]);
  assert.deepEqual(await left(t3.id), [{ categoryId: to.id, amountCents: null }]);
  assert.deepEqual((await prisma.budgetLimit.findMany({ where: { categoryId: to.id }, orderBy: { month: 'asc' } })).map(l => [l.month, l.limitCents]), [['', 999], ['2026-11', 200]]);
  assert.equal((await prisma.budgetStoreRule.findFirstOrThrow({ where: { userId: u, key: 'cafe a' } })).categoryId, to.id);
  const after = (await cats.listCategories(u, { archived: true })).find(c => c.id === to.id)!;
  assert.deepEqual(after.aliases, ['cafe a']);
  assert.equal((await cats.listCategories(u, { archived: true })).find(c => c.id === from.id)!.archived, true);
});

test('bills: a merge repoints their category and a delete clears it', async () => {
  const u = await user();
  const mk = (name: string) => prisma.budgetCategory.create({ data: { userId: u, groupName: 'Test', name, kind: 'spending' } });
  const [from, to, lone] = [await mk('Test A'), await mk('Test B'), await mk('Test C')];
  const bill = (key: string, categoryId: number) => prisma.budgetBill.create({ data: { userId: u, key, status: 'manual', label: 'Test bill', amountCents: -1000, cadence: 'monthly', nextDate: '2026-12-01', categoryId } });
  const [b1, b2] = [await bill('m:00000001', from.id), await bill('m:00000002', lone.id)];
  await cats.mergeCategories(u, from.id, to.id);
  assert.equal((await prisma.budgetBill.findUniqueOrThrow({ where: { id: b1.id } })).categoryId, to.id);
  await cats.deleteCategory(u, lone.id);
  assert.equal((await prisma.budgetBill.findUniqueOrThrow({ where: { id: b2.id } })).categoryId, null);
});

test('auto-sort: both sides of a card payment leave the spending, undo-auto restores them and stays off; a lone debit stays', async () => {
  const u = await user(false, true);
  await cats.ensureSeed(u);
  const bank = await account(u), card = await account(u, 'credit');
  const pay1 = await txn(u, bank.id, -50000, 'ACH PAYMENT ACME CARD', { postedDate: '2026-12-03' });
  const pay2 = await txn(u, card.id, 50000, 'PAYMENT THANK YOU', { postedDate: '2026-12-04' });
  const buy1 = await txn(u, card.id, -30000, 'ACME CAFE', { postedDate: '2026-12-05' });
  const buy2 = await txn(u, card.id, -20000, 'ACME CAFE', { postedDate: '2026-12-06' });
  const lone = await txn(u, bank.id, -8000, 'ZELLE TO ACME', { postedDate: '2026-12-07' });
  assert.deepEqual(await applyStoreRules(u), { assigned: 2 });
  const cp = await cat(u, 'Card payments');
  assert.deepEqual(await sliceOf(u, pay1.id), [[cp, -50000, 'auto']]);
  assert.deepEqual(await sliceOf(u, pay2.id), [[cp, 50000, 'auto']]);
  for (const t of [buy1, buy2, lone]) assert.equal((await sliceOf(u, t.id))[0][0], null);
  assert.deepEqual(await applyStoreRules(u), { assigned: 0 }); // nothing more, and nothing twice
  const rv = await loadReview(u);
  assert.equal(rv.groups.find(g => g.txnIds.includes(lone.id))?.looksLikeTransfer, true);
  assert.equal(rv.uncategorisedOutCents, 58000);

  assert.deepEqual(await undoAutoSort(u), { restored: 2 });
  assert.equal((await getPrefs(u)).autoSort, false);
  assert.equal((await sliceOf(u, pay1.id))[0][0], null);
  assert.deepEqual(await applyStoreRules(u), { assigned: 0 });
  assert.equal(await prisma.budgetTxn.count({ where: { userId: u } }), 0);
});

test('auto-sort never touches a row someone already categorised, and skips a missing target', async () => {
  const u = await user();
  await cats.ensureSeed(u);
  const a = await account(u), b = await account(u);
  const out = await txn(u, a.id, -7000, 'MOVE TO SAVINGS'), inn = await txn(u, b.id, 7000, 'MOVE FROM CHECKING');
  await assignTxns(u, { txnIds: [out.id], categoryId: await cat(u, 'Shopping') });
  assert.deepEqual(await applyStoreRules(u), { assigned: 0 }); // the pair is half decided, so it stays as it is
  await prisma.budgetTxn.deleteMany({ where: { userId: u } });
  await prisma.budgetCategory.update({ where: { id: await cat(u, 'Transfers') }, data: { archivedAt: new Date() } });
  assert.deepEqual(await applyStoreRules(u), { assigned: 0 });
  await prisma.budgetCategory.update({ where: { id: await cat(u, 'Transfers') }, data: { archivedAt: null } });
  assert.deepEqual(await applyStoreRules(u), { assigned: 2 });
  assert.deepEqual((await sliceOf(u, inn.id))[0], [await cat(u, 'Transfers'), 7000, 'auto']);
});

test('store rules: a plain pick makes none, a ticked one is listed, removing it keeps what it sorted', async () => {
  const u = await user(), other = await user();
  await cats.ensureSeed(u);
  const a = await account(u), dining = await cat(u, 'Dining out'), key = storeKey('ACME CAFE 1');
  const first = await txn(u, a.id, -500, 'ACME CAFE 1');
  await assignTxns(u, { key, categoryId: dining });
  assert.equal(await prisma.budgetStoreRule.count({ where: { userId: u } }), 0);
  await txn(u, a.id, -700, 'ACME CAFE 2');
  await assignTxns(u, { key, categoryId: dining, always: true });

  as(u);
  const { rules } = (await (await rulesRoute.GET()).json()) as { rules: { id: number; key: string; category: string }[] };
  assert.deepEqual(rules.map(r => [r.key, r.category]), [[key, 'Dining out']]);
  const del = (id: string) => ruleRoute.DELETE(new NextRequest('http://internal.invalid/api/budget/rules/x', { method: 'DELETE' }), { params: Promise.resolve({ id }) });
  assert.equal((await del('x')).status, 400);
  as(other);
  assert.equal((await del(String(rules[0].id))).status, 404); // someone else's rule
  assert.equal(await prisma.budgetStoreRule.count({ where: { userId: u } }), 1);
  as(u);
  assert.equal((await del(String(rules[0].id))).status, 200);
  assert.equal(await prisma.budgetStoreRule.count({ where: { userId: u } }), 0);
  assert.deepEqual(await sliceOf(u, first.id), [[dining, -500, 'user']]);
  as(null);
  assert.equal((await rulesRoute.GET()).status, 401);
});

test('review: a store names its accounts and what was paid in full; Transfers is only offered to stores that look like one', async () => {
  const u = await user(true);
  await cats.ensureSeed(u);
  const a = await account(u), b = await account(u);
  const own = (txnId: number, amountCents: number) => prisma.bankMatch.create({ data: { userId: u, txnId, kind: 'personal', amountCents, refId: 0 } });
  await own((await txn(u, a.id, -10000, 'ACME WAREHOUSE 1')).id, 3000); // the other 7000 went to an order
  await own((await txn(u, b.id, -500, 'ACME WAREHOUSE 2')).id, 500);
  await own((await txn(u, a.id, -800, 'ZELLE TO ACME')).id, 800);
  const moved = await txn(u, a.id, -900, 'OTHER BANK');
  await own(moved.id, 900);
  const transfers = await cat(u, 'Transfers');
  await assignTxns(u, { txnIds: [moved.id], categoryId: transfers }); // chips only offer categories already in use

  const rv = await loadReview(u);
  const group = (desc: string) => rv.groups.find(g => g.key === storeKey(desc))!;
  const shop = group('ACME WAREHOUSE 1');
  assert.deepEqual([shop.count, shop.outCents, shop.paidCents, [...shop.accounts].sort()], [2, 3500, 10500, [a.name, b.name].sort()]);
  assert.equal(shop.chips.includes(transfers), false);
  assert.equal(group('ZELLE TO ACME').chips.includes(transfers), true);
});

test('review: stores biggest first, a suggestion from earlier choices, chips fit the direction, split rows are left out', async () => {
  const u = await user();
  await cats.ensureSeed(u);
  const a = await account(u);
  const dining = await cat(u, 'Dining out'), groceries = await cat(u, 'Groceries'), pay = await cat(u, 'Pay');
  const sorted = await txn(u, a.id, -1000, 'ACME CAFE 1');
  await assignTxns(u, { txnIds: [sorted.id], categoryId: dining });
  await assignTxns(u, { txnIds: [(await txn(u, a.id, 3000, 'ZETA BONUS')).id], categoryId: pay });   // chips only offer categories already in use
  const big = await txn(u, a.id, -9000, 'ACME GROCER 2'), small = await txn(u, a.id, -1500, 'ACME CAFE 7'), small2 = await txn(u, a.id, -500, 'ACME CAFE 8');
  const deposit = await txn(u, a.id, 4000, 'ACME PAYROLL');
  const split = await txn(u, a.id, -4000, 'ACME HALF');
  // assignTxns cannot leave a slice uncategorised, so the half-assigned split is built directly.
  await prisma.budgetTxn.create({ data: { userId: u, txnId: split.id, categoryId: groceries, amountCents: 1000, source: 'user' } });
  await prisma.budgetTxn.create({ data: { userId: u, txnId: split.id, categoryId: dining, amountCents: 1000, source: 'user' } });
  const rv = await loadReview(u);
  assert.deepEqual(rv.groups.map(g => g.key), [storeKey('ACME GROCER 2'), storeKey('ACME PAYROLL'), storeKey('ACME CAFE 7')]);
  const cafe = rv.groups[2];
  assert.deepEqual([cafe.count, cafe.outCents, cafe.inCents, cafe.txnIds], [2, 2000, 0, [small.id, small2.id]]);
  assert.deepEqual([cafe.accounts, cafe.paidCents], [[a.name], 2000]);
  assert.deepEqual(cafe.suggest, { categoryId: dining, share: 1 });
  assert.equal(cafe.chips[0], dining);
  assert.equal(cafe.chips.includes(pay), false); // money out cannot go to an income category
  assert.equal(rv.groups[1].chips.includes(pay), true);
  assert.equal(rv.totalGroups, 3);
  assert.equal(rv.uncategorisedInCents, 4000);
  assert.equal(rv.uncategorisedOutCents, 9000 + 1500 + 500 + 2000); // the split's leftover counts in the totals, not in a card
  assert.equal((await loadReview(u, 1)).groups.length, 1);
  assert.deepEqual([big.id, deposit.id].every(id => rv.groups.some(g => g.txnIds.includes(id))), true);
});

test('category edits: a non-boolean flag is refused', async () => {
  const u = await user();
  await cats.ensureSeed(u);
  await assert.rejects(cats.updateCategory(u, await cat(u, 'Groceries'), { archived: 'false' as unknown as boolean }), { status: 400 });
});

test('hand-made links: a row survives a re-upload and an undo of its personal link, and comes back when marked again', async () => {
  const u = await user(true, false);
  await cats.ensureSeed(u);
  const OFX = `OFXHEADER:100
DATA:OFXSGML
VERSION:102

<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>USD
<BANKACCTFROM><BANKID>1<ACCTID>99990007777<ACCTTYPE>CHECKING</BANKACCTFROM>
<BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261103<TRNAMT>-30.00<FITID>C1<NAME>ACME FUEL</STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
  const bytes = new TextEncoder().encode(OFX);
  await svc.importOfx(u, bytes);
  const t = await prisma.bankTransaction.findFirstOrThrow({ where: { userId: u } });
  await prisma.bankMatch.deleteMany({ where: { txnId: t.id } });
  await prisma.bankMatch.create({ data: { userId: u, txnId: t.id, kind: 'personal', amountCents: 3000, refId: 0 } });
  const fuel = await cat(u, 'Fuel');
  await assignTxns(u, { txnIds: [t.id], categoryId: fuel });
  await svc.importOfx(u, bytes);
  assert.equal(await prisma.budgetTxn.count({ where: { userId: u, txnId: t.id } }), 1);
  await svc.applyMatchAction(u, t.id, { action: 'reset' });
  assert.equal((await loadSlices(u)).rows.length, 0);
  assert.equal(await prisma.budgetTxn.count({ where: { userId: u, txnId: t.id } }), 1);
  await prisma.bankMatch.create({ data: { userId: u, txnId: t.id, kind: 'personal', amountCents: 3000, refId: 0 } });
  assert.deepEqual(await sliceOf(u, t.id), [[fuel, -3000, 'user']]);
});

test('routes: 401 signed out, 404 without budget access, another user gets 404, a bad limit is 400', async () => {
  const me = await user(), other = await user(), none = await user(false, false);
  const a = await account(other);
  const theirs = await txn(other, a.id, -500);
  as(null);
  assert.equal((await categoriesRoute.GET(new NextRequest('http://internal.invalid/api/budget/categories'))).status, 401);
  assert.equal((await assignRoute.POST(post({}))).status, 401);
  as(none);
  assert.equal((await categoriesRoute.GET(new NextRequest('http://internal.invalid/api/budget/categories'))).status, 404);
  as(me);
  const list = await categoriesRoute.GET(new NextRequest('http://internal.invalid/api/budget/categories'));
  assert.equal(((await list.json()) as { categories: unknown[] }).categories.length, 27);
  const made = await categoriesRoute.POST(post({ groupName: 'Home', name: 'Pets', kind: 'spending' }));
  assert.equal(made.status, 201);
  assert.equal((await categoriesRoute.POST(post({ groupName: 'Home', name: 'pets', kind: 'spending' }))).status, 409);
  const res = await assignRoute.POST(post({ txnIds: [theirs.id], categoryId: await cat(me, 'Fuel') }));
  assert.equal(res.status, 404);
  assert.equal((await assignRoute.POST(post({ txnIds: [theirs.id], categoryId: await cat(other, 'Fuel').catch(() => 1) }))).status, 404);
  assert.equal((await reviewRoute.GET(new NextRequest('http://internal.invalid/api/budget/review?limit=0'))).status, 400);
  assert.equal((await reviewRoute.GET(new NextRequest('http://internal.invalid/api/budget/review?limit=5'))).status, 200);
});
