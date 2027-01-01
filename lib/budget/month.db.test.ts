// Budget month page, limits, suggestions, drill-down and trends against a real SQLite file. All data is made up.
// Run with `npm run test:budget-db`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'budget-month-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
process.env.EXTENSION_DATA_KEY = 'cd'.repeat(32); // made-up 64-hex key
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma, upsertSetting } = await import('../db.ts');
const { NextRequest } = await import('next/server.js');
const { getMonthPayload, listTxns, getLimits, putLimit, suggestAndApply } = await import('./monthService.ts');
const { prevMonth } = await import('./dates.ts');
const { laDay, monthOf } = await import('../books/dates.ts');
const monthRoute = await import('../../app/api/budget/month/route.ts');
const txnsRoute = await import('../../app/api/budget/txns/route.ts');
const limitsRoute = await import('../../app/api/budget/limits/route.ts');
const suggestRoute = await import('../../app/api/budget/limits/suggest/route.ts');
const trendsRoute = await import('../../app/api/budget/trends/route.ts');
const yearRoute = await import('../../app/api/budget/year/route.ts');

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

test('month payload: totals, limit, drill-down rows and the identity left = income - spend', async () => {
  const u = await user();
  const a = await account(u);
  const food = await category(u, 'Zz Food');
  const pay = await category(u, 'Zz Pay', 'income');
  await assign(u, (await txn(u, a.id, '2026-11-03', -4000)).id, food.id);
  await txn(u, a.id, '2026-11-04', -1200, 'CORNER STORE 9');
  await assign(u, (await txn(u, a.id, '2026-11-05', 100000, 'PAYROLL 77')).id, pay.id);
  await txn(u, a.id, '2026-11-06', -900, 'LATER').then(t => prisma.bankTransaction.update({ where: { id: t.id }, data: { pending: true } }));
  await putLimit(u, food.id, '', 20000);

  const m = await getMonthPayload(u, '2026-11', '2026-12-28');
  const f = m.categories.find(c => c.id === food.id)!;
  assert.deepEqual([f.spentCents, f.limitCents, f.leftCents, f.status], [4000, 20000, 16000, 'ok']);
  assert.deepEqual([m.mode, m.hasData, m.firstDataMonth, m.unreviewed, m.reselling], ['all', true, '2026-11', null, null]);
  assert.deepEqual([m.income.totalCents, m.spendCents, m.leftCents, m.unsortedCount], [100000, 5200, 94800, 1]);
  assert.deepEqual(m.pending, { count: 1, cents: -900 });

  as(u);
  const viaRoute = await (await monthRoute.GET(req('/api/budget/month?month=2026-11'))).json();
  assert.equal(viaRoute.spendCents, 5200);
  assert.equal((await monthRoute.GET(req('/api/budget/month?month=nope'))).status, 400);

  const all = await listTxns(u, { month: '2026-11' });
  assert.deepEqual(all.map(r => r.amountCents), [100000, -1200, -4000]);
  assert.ok(all.every(r => r.key)); // the page needs the store key to remember a choice
  assert.equal(all[2].accountName, a.name);
  assert.deepEqual((await listTxns(u, { month: '2026-11', categoryId: food.id })).map(r => r.parts[0].categoryName), ['Zz Food']);
  assert.deepEqual((await listTxns(u, { month: '2026-11', uncategorised: true })).map(r => r.amountCents), [-1200]);
  assert.equal((await listTxns(u, { month: '2026-11', key: 'corner' })).length, 1);
  assert.equal((await listTxns(u, { key: 'corner' })).length, 1);
  assert.deepEqual(await listTxns(u, { month: '2026-10' }), []);
  assert.equal((await (await txnsRoute.GET(req(`/api/budget/txns?month=2026-11&categoryId=${food.id}`))).json()).rows.length, 1);
  assert.equal((await txnsRoute.GET(req('/api/budget/txns'))).status, 400);
  // The Transactions tab asks for a stretch of days; both ends count.
  const between = async (from: string, to: string) => (await (await txnsRoute.GET(req(`/api/budget/txns?from=${from}&to=${to}`))).json()).rows.map((r: { date: string }) => r.date);
  const dates = all.map(r => r.date);
  assert.deepEqual(await between('2026-10-05', '2027-01-31'), dates);
  assert.deepEqual(await between(dates[1], dates[0]), dates.slice(0, 2));
  assert.equal((await txnsRoute.GET(req('/api/budget/txns?from=2026-11-01'))).status, 400);
});

test('limits: standing, one-month override, delete, audit rows, bad input', async () => {
  const u = await user();
  const c = await category(u, 'Zz Fuel');
  await putLimit(u, c.id, '', 20000);
  await putLimit(u, c.id, '2026-12', 30000);
  assert.deepEqual(await getLimits(u, '2026-12'), [{ categoryId: c.id, standingCents: 20000, overrideCents: 30000 }]);
  assert.deepEqual(await getLimits(u, '2026-11'), [{ categoryId: c.id, standingCents: 20000, overrideCents: null }]);
  await putLimit(u, c.id, '2026-12', null);
  assert.deepEqual(await getLimits(u, '2026-12'), [{ categoryId: c.id, standingCents: 20000, overrideCents: null }]);
  const audit = await prisma.auditLog.findMany({ where: { userId: u, action: 'budget_limit', entity: 'BudgetLimit' }, orderBy: { id: 'asc' } });
  assert.equal(audit.length, 3);
  assert.deepEqual(JSON.parse(audit[2].before!), { month: '2026-12', limitCents: 30000 });

  as(u);
  assert.equal((await limitsRoute.PUT(req('/api/budget/limits', 'PUT', { categoryId: c.id, month: '', limitCents: 25000 }))).status, 200);
  assert.equal((await getLimits(u, '2026-12'))[0].standingCents, 25000);
  for (const bad of [{ categoryId: c.id, month: 'x', limitCents: 1 }, { categoryId: c.id, month: '', limitCents: -1 }, { categoryId: c.id, month: '', limitCents: 1.5 }, { month: '', limitCents: 1 }, { categoryId: c.id, month: '', limitCents: 2 ** 31 }]) {
    assert.equal((await limitsRoute.PUT(req('/api/budget/limits', 'PUT', bad))).status, 400);
  }
  assert.equal((await limitsRoute.GET(req('/api/budget/limits?month=2026-12'))).status, 200);
});

test('a limit from a month on: earlier months keep theirs, it can end, and undo leaves nothing behind', async () => {
  const u = await user();
  const c = await category(u, 'Zz Water');
  as(u);
  const put = async (month: string, limitCents: number | null) => assert.equal((await limitsRoute.PUT(req('/api/budget/limits', 'PUT', { categoryId: c.id, month, limitCents }))).status, 200);
  const usual = async (month: string) => (await getLimits(u, month))[0]?.standingCents ?? null;
  await put('2026-12+', 20000);
  await put('2027-02+', 30000);
  assert.deepEqual([await usual('2026-11'), await usual('2026-12'), await usual('2027-01'), await usual('2027-02'), await usual('2028-01')], [null, 20000, 20000, 30000, 30000]);
  await put('2027-02+', null);
  assert.deepEqual([await usual('2027-01'), await usual('2027-02')], [20000, null]);
  await put('2027-02+', 20000); // what undo sends: the amount that held before
  await put('2026-12+', null);
  assert.equal(await prisma.budgetLimit.count({ where: { userId: u } }), 0);
  assert.equal((await limitsRoute.PUT(req('/api/budget/limits', 'PUT', { categoryId: c.id, month: '2026-13+', limitCents: 1 }))).status, 400);
});

test('several limits are saved together or not at all', async () => {
  const u = await user();
  const [from, to] = [await category(u, 'Zz From'), await category(u, 'Zz To')];
  const theirs = await category(await user(), 'Zz Other');
  await putLimit(u, from.id, '', 20000);
  as(u);
  const put = async (changes: unknown) => (await limitsRoute.PUT(req('/api/budget/limits', 'PUT', { changes }))).status;
  assert.equal(await put([{ categoryId: from.id, month: '2026-12', limitCents: 15000 }, { categoryId: to.id, month: '2026-12', limitCents: 5000 }]), 200);
  const saved = [{ categoryId: from.id, standingCents: 20000, overrideCents: 15000 }, { categoryId: to.id, standingCents: null, overrideCents: 5000 }];
  const now = async () => (await getLimits(u, '2026-12')).sort((a, b) => a.categoryId - b.categoryId);
  assert.deepEqual(await now(), saved);
  assert.equal(await prisma.auditLog.count({ where: { userId: u, action: 'budget_limit' } }), 3);

  const one = { categoryId: from.id, month: '2026-12', limitCents: 1 };
  assert.equal(await put([one, { categoryId: theirs.id, month: '2026-12', limitCents: 1 }]), 404);
  for (const bad of [[], 'x', [null], [one, one], [one, { categoryId: to.id, month: 'x', limitCents: 1 }], Array.from({ length: 51 }, (_, k) => ({ ...one, categoryId: k + 1 }))]) assert.equal(await put(bad), 400);
  assert.deepEqual(await now(), saved);
  assert.equal(await prisma.budgetLimit.count({ where: { categoryId: theirs.id } }), 0);
  assert.equal(await prisma.auditLog.count({ where: { userId: u, action: 'budget_limit' } }), 3);
});

test('year route: limits show up, bad years are refused', async () => {
  const u = await user();
  const c = await category(u, 'Zz Year');
  await putLimit(u, c.id, '', 20000);
  as(u);
  const year = Number(laDay(new Date()).slice(0, 4));
  const next = await (await yearRoute.GET(req(`/api/budget/year?year=${year + 1}`))).json();
  assert.deepEqual([next.year, next.months.length], [year + 1, 12]);
  assert.equal(next.rows.find((r: { categoryId: number }) => r.categoryId === c.id).totalCents, 240000);
  for (const bad of ['', '26', 'x', '1999', '20266']) assert.equal((await yearRoute.GET(req(`/api/budget/year?year=${bad}`))).status, 400);
});

test('suggest limits: dry list, then apply fills only categories with no limit', async () => {
  const u = await user();
  const a = await account(u);
  const free = await category(u, 'Zz Free');
  const set = await category(u, 'Zz Set');
  const cur = monthOf(laDay(new Date()));
  const months = [prevMonth(prevMonth(prevMonth(cur))), prevMonth(prevMonth(cur)), prevMonth(cur)];
  const spend = [30000, 50000, 42000];
  for (const [k, m] of months.entries()) {
    await assign(u, (await txn(u, a.id, `${m}-03`, -spend[k])).id, free.id);
    await assign(u, (await txn(u, a.id, `${m}-04`, -spend[k], 'OTHER SHOP 5')).id, set.id);
  }
  await putLimit(u, set.id, '', 1000);

  as(u);
  const dry = await (await suggestRoute.POST(req('/api/budget/limits/suggest', 'POST', {}))).json();
  assert.equal(dry.applied, 0);
  assert.deepEqual(dry.suggestions.map((s: { name: string; currentCents: number | null; suggestedCents: number }) => [s.name, s.currentCents, s.suggestedCents]).sort(), [['Zz Free', null, 42000], ['Zz Set', 1000, 42000]]);
  assert.deepEqual(await getLimits(u, cur), [{ categoryId: set.id, standingCents: 1000, overrideCents: null }]);

  const done = await suggestAndApply(u, true);
  assert.equal(done.applied, 1);
  assert.deepEqual((await getLimits(u, cur)).map(l => [l.categoryId, l.standingCents]).sort(), [[free.id, 42000], [set.id, 1000]].sort());
  assert.equal((await suggestAndApply(u, true)).applied, 0);
});

test('trends route: window check and a payload', async () => {
  const u = await user();
  as(u);
  assert.equal((await trendsRoute.GET(req('/api/budget/trends?months=1'))).status, 400);
  assert.equal((await trendsRoute.GET(req('/api/budget/trends?months=25'))).status, 400);
  const ok = await trendsRoute.GET(req('/api/budget/trends'));
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).monthsOfData, 0);
});

test('signed out gets 401, no access gets 404, and another user\'s category or rows are never reachable', async () => {
  const mine = await user();
  const none = (await prisma.user.create({ data: { name: `user${n++}` } })).id;
  const theirs = await user();
  const a = await account(theirs);
  const secret = await category(theirs, 'Zz Theirs');
  await assign(theirs, (await txn(theirs, a.id, '2026-11-03', -777)).id, secret.id);
  const calls = [
    () => monthRoute.GET(req('/api/budget/month')),
    () => txnsRoute.GET(req('/api/budget/txns?month=2026-11')),
    () => limitsRoute.GET(req('/api/budget/limits?month=2026-11')),
    () => limitsRoute.PUT(req('/api/budget/limits', 'PUT', { categoryId: 1, month: '', limitCents: 1 })),
    () => suggestRoute.POST(req('/api/budget/limits/suggest', 'POST', {})),
    () => trendsRoute.GET(req('/api/budget/trends')),
    () => yearRoute.GET(req('/api/budget/year?year=2026')),
  ];
  as(null);
  for (const c of calls) assert.equal((await c()).status, 401);
  as(none);
  for (const c of calls) assert.equal((await c()).status, 404);

  as(mine);
  assert.equal((await limitsRoute.PUT(req('/api/budget/limits', 'PUT', { categoryId: secret.id, month: '', limitCents: 1 }))).status, 404);
  assert.equal(await prisma.budgetLimit.count({ where: { categoryId: secret.id } }), 0);
  assert.equal((await (await yearRoute.GET(req('/api/budget/year?year=2026'))).json()).rows.some((r: { categoryId: number }) => r.categoryId === secret.id), false);
  assert.deepEqual((await (await txnsRoute.GET(req('/api/budget/txns?month=2026-11'))).json()).rows, []);
  assert.equal((await txnsRoute.GET(req(`/api/budget/txns?month=2026-11&categoryId=${secret.id}`))).status, 404);
  assert.deepEqual(await getLimits(mine, '2026-11'), []);
  assert.equal((await getMonthPayload(mine, '2026-11', '2026-12-28')).categories.some(c => c.id === secret.id), false);
});
