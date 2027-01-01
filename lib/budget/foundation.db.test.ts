// Budget foundation against a real SQLite file: the migration, which rows count, books-off sync, and "the books do not change".
// Run with `npm run test:budget-db`. All data is made up; fetch is injected, nothing touches the network.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'budget-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
process.env.EXTENSION_DATA_KEY = 'cd'.repeat(32); // made-up 64-hex key
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma, upsertSetting, getSetting } = await import('../db.ts');
const { loadSlices } = await import('./load.ts');
const { resetBudget } = await import('./reset.ts');
const { setPrefs, getPrefs } = await import('./prefs.ts');
const { budgetAccess } = await import('./access.ts');
const { budgetAfterSync } = await import('./afterSync.ts');
const { withBudget, BudgetError } = await import('./api.ts');
const { connectSimpleFin, syncAllBankUsers } = await import('../books/bank/service.ts');
const { dumpDb } = await import('../books/testsupport/dumpDb.ts');

after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

let n = 0;
const user = async (books = false, budget = false) => {
  const id = (await prisma.user.create({ data: { name: `user${n++}` } })).id;
  if (books) await upsertSetting(id, 'accounting.enabled', 'true');
  if (budget) await upsertSetting(id, 'budget.enabled', 'true');
  return id;
};
const account = (userId: number, kind = 'bank', extra: object = {}) => prisma.bankAccount.create({ data: { userId, provider: 'ofx', providerAccountId: `p${n++}`, name: `Test Account ${n}`, kind, ...extra } });
const txn = (userId: number, bankAccountId: number, amountCents: number, extra: object = {}) =>
  prisma.bankTransaction.create({ data: { userId, bankAccountId, providerTxnId: `t${n++}`, postedDate: '2026-11-10', amountCents, description: 'ACME CAFE 1234', source: 'ofx', ...extra } });
const category = (userId: number, name: string, kind = 'spending') => prisma.budgetCategory.create({ data: { userId, groupName: 'Test', name, kind } });
const as = (id: number | null) => { (globalThis as { __testCookies?: Record<string, string> }).__testCookies = id == null ? {} : { resell_uid: String(id) }; };

test('migration: unique names per user, restrict on a used category, cascade from the bank row', async () => {
  const u = await user();
  const a = await account(u);
  const t = await txn(u, a.id, -500);
  const c = await category(u, 'Groceries');
  await assert.rejects(category(u, 'Groceries'));
  await prisma.budgetLimit.create({ data: { userId: u, categoryId: c.id, limitCents: 1000 } });
  await assert.rejects(prisma.budgetLimit.create({ data: { userId: u, categoryId: c.id, limitCents: 2000 } })); // month '' is one standing limit
  await prisma.budgetTxn.create({ data: { userId: u, txnId: t.id, categoryId: c.id, source: 'user' } });
  await assert.rejects(prisma.budgetCategory.delete({ where: { id: c.id } }));
  await prisma.bankTransaction.delete({ where: { id: t.id } });
  assert.equal(await prisma.budgetTxn.count({ where: { userId: u } }), 0);
  await prisma.budgetCategory.delete({ where: { id: c.id } });
  assert.equal(await prisma.budgetLimit.count({ where: { userId: u } }), 0);
});

test('books on: only the personal part of a row counts, a split row included', async () => {
  const u = await user(true);
  const a = await account(u);
  const split = await txn(u, a.id, -10000);
  const whole = await txn(u, a.id, -2500);
  const business = await txn(u, a.id, -700);
  await txn(u, a.id, -900, { pending: true });
  await txn(u, a.id, -300, { matchStatus: 'ignored' });
  await txn(u, a.id, -100); // undecided
  const link = (txnId: number, kind: string, amountCents: number, refId = 0) => prisma.bankMatch.create({ data: { userId: u, txnId, kind, amountCents, refId } });
  await link(split.id, 'personal', 4000);
  await link(split.id, 'order', 6000, 1);
  await link(whole.id, 'personal', 2500);
  await link(business.id, 'darkbloom_cost', 700);
  const c = await category(u, 'Groceries');
  await prisma.budgetTxn.create({ data: { userId: u, txnId: split.id, categoryId: c.id, source: 'user' } });
  const r = await loadSlices(u);
  assert.equal(r.meta.mode, 'links');
  assert.deepEqual(r.rows.map(x => [x.txnId, x.amountCents, x.countedCents]), [[split.id, -10000, -4000], [whole.id, -2500, -2500]]);
  assert.deepEqual(r.slices.map(s => [s.txnId, s.categoryId, s.cents]), [[split.id, c.id, -4000], [whole.id, null, -2500]]);
  assert.deepEqual([r.meta.pendingCount, r.meta.pendingCents, r.meta.unreviewedCount, r.meta.firstDate], [1, -900, 3, '2026-11-10'], 'a charge with a category is not waiting for one');
  assert.equal((await loadSlices(u, { from: '2026-12-01' })).rows.length, 0);
});

test('books off: every row counts except pending, ignored, investment, hidden and skipped accounts', async () => {
  const u = await user(false, true);
  const bank = await account(u);
  const card = await account(u, 'credit');
  const invest = await account(u, 'investment');
  const hidden = await account(u, 'bank', { hidden: true });
  const skipped = await account(u);
  await txn(u, bank.id, -1000);
  await txn(u, card.id, -2000);
  await txn(u, bank.id, 5000);
  await txn(u, bank.id, 0);
  await txn(u, bank.id, -300, { pending: true });
  await txn(u, bank.id, -400, { matchStatus: 'ignored' });
  await txn(u, invest.id, -500);
  await txn(u, hidden.id, -600);
  await txn(u, skipped.id, -700);
  await setPrefs(u, { skipAccounts: [skipped.id] });
  const r = await loadSlices(u);
  assert.equal(r.meta.mode, 'all');
  assert.deepEqual(r.rows.map(x => x.countedCents).sort((x, y) => x - y), [-2000, -1000, 5000]);
  assert.equal(r.meta.unreviewedCount, null);
  assert.equal(r.meta.pendingCount, 1);
});

test('prefs: defaults, key-wise alert merge, bad values refused', async () => {
  const u = await user(false, true);
  assert.deepEqual((await getPrefs(u)).alerts, { over: true, near: false, unusual: false, priceRise: true, billShort: true });
  const p = await setPrefs(u, { alerts: { near: true } });
  assert.deepEqual([p.alerts.near, p.alerts.over, p.autoSort], [true, true, true]);
  await assert.rejects(setPrefs(u, { alerts: { over: 'yes' as unknown as boolean } }), { status: 400 });
  await assert.rejects(setPrefs(u, { skipAccounts: ['x'] as unknown as number[] }), { status: 400 });
});

test('routes: 401 signed out, 404 without access, BudgetError status, unknown errors leak nothing', async () => {
  const none = await user();
  const ok = await user(false, true);
  const body = async () => Response.json({ ok: true });
  as(null);
  assert.equal((await withBudget(body)).status, 401);
  as(none);
  assert.equal((await withBudget(body)).status, 404);
  assert.equal((await withBudget(body, { allowOff: true })).status, 200);
  assert.equal(await budgetAccess(none), false);
  const books = await user(true);
  assert.equal(await budgetAccess(books), true, 'never touched: follows books');
  await upsertSetting(books, 'budget.enabled', 'false');
  assert.equal(await budgetAccess(books), false, 'switched off on its own');
  as(ok);
  assert.equal((await withBudget(body)).status, 200);
  const e = await withBudget(async () => { throw new BudgetError(409, 'name already used'); });
  assert.deepEqual([e.status, await e.json()], [409, { error: 'name already used' }]);
  const secret = 'private text from a failing query';
  const f = await withBudget(async () => { throw new Error(secret); });
  assert.deepEqual([f.status, await f.json()], [500, { error: 'something went wrong' }]);
});

test('books on: budget work changes no table of the books', async () => {
  const u = await user(true);
  const a = await account(u);
  const t = await txn(u, a.id, -4000);
  await prisma.bankMatch.create({ data: { userId: u, txnId: t.id, kind: 'personal', amountCents: 4000 } });
  await prisma.statementBalance.create({ data: { bankAccountId: a.id, date: '2026-11-10', balanceCents: 90000, source: 'simplefin' } });
  const skip = ['BudgetCategory', 'BudgetLimit', 'BudgetTxn', 'BudgetStoreRule', 'BudgetBill', 'BudgetGoal', 'AuditLog', 'Setting', 'AlertCheck']; // AlertCheck: when each alert last ran
  const before = await dumpDb(prisma, skip);
  const c = await category(u, 'Fuel');
  await prisma.budgetTxn.create({ data: { userId: u, txnId: t.id, categoryId: c.id, source: 'user' } });
  await prisma.budgetLimit.create({ data: { userId: u, categoryId: c.id, limitCents: 20000 } });
  await prisma.budgetStoreRule.create({ data: { userId: u, key: 'acme cafe', categoryId: c.id, source: 'user' } });
  await setPrefs(u, { autoSort: false });
  await loadSlices(u);
  await budgetAfterSync(u, new Date('2026-11-12T20:00:00Z'));
  await resetBudget(u);
  assert.deepEqual(await dumpDb(prisma, skip), before);
});

test('resetBudget: this user only, budget.enabled kept, bank rows untouched', async () => {
  const u = await user(false, true), v = await user(false, true);
  const a = await account(u);
  const t = await txn(u, a.id, -1000);
  for (const w of [u, v]) {
    const c = await category(w, 'Groceries');
    await prisma.budgetLimit.create({ data: { userId: w, categoryId: c.id, limitCents: 100 } });
    await prisma.budgetStoreRule.create({ data: { userId: w, key: 'acme', categoryId: c.id, source: 'user' } });
    await prisma.budgetBill.create({ data: { userId: w, key: 'm:0a1b2c3d', status: 'manual' } });
    await prisma.budgetGoal.create({ data: { userId: w, name: 'Trip', targetCents: 100 } });
    await upsertSetting(w, 'budget.seeded', 'true');
  }
  await prisma.budgetTxn.create({ data: { userId: u, txnId: t.id, categoryId: (await prisma.budgetCategory.findFirstOrThrow({ where: { userId: u } })).id, source: 'user' } });
  await resetBudget(u);
  const left = (w: number) => Promise.all([prisma.budgetCategory.count({ where: { userId: w } }), prisma.budgetLimit.count({ where: { userId: w } }), prisma.budgetTxn.count({ where: { userId: w } }), prisma.budgetStoreRule.count({ where: { userId: w } }), prisma.budgetBill.count({ where: { userId: w } }), prisma.budgetGoal.count({ where: { userId: w } })]);
  assert.deepEqual(await left(u), [0, 0, 0, 0, 0, 0]);
  assert.deepEqual(await left(v), [1, 1, 0, 1, 1, 1]);
  assert.equal(await getSetting(u, 'budget.seeded'), null);
  assert.equal((await getSetting(u, 'budget.enabled'))?.value, 'true');
  assert.equal((await getSetting(v, 'budget.seeded'))?.value, 'true');
  assert.equal(await prisma.bankTransaction.count({ where: { userId: u } }), 1);
  assert.equal(await prisma.auditLog.count({ where: { userId: u, action: 'budget_reset' } }), 1);
});

test('books-off sync: the scheduled run picks up a budget user, skips one with neither, writes no books rows', async () => {
  const claim = Buffer.from('https://bridge.simplefin.org/simplefin/claim/test').toString('base64');
  const access = `https://${'u'}:${'p'}@bridge.simplefin.org/simplefin`; // built at run time, no credential-shaped literal
  const E = (d: string) => Math.floor(Date.parse(`${d}T12:00:00Z`) / 1000);
  const body = JSON.stringify({ errlist: [], connections: [], accounts: [{ id: 'A1', name: 'Everyday Checking', currency: 'USD', balance: '100.00', 'balance-date': E('2026-11-10'), transactions: [
    { id: 'T1', posted: E('2026-11-09'), amount: '-42.10', description: 'ACME CAFE' }, { id: 'T2', posted: E('2026-11-09'), amount: '100.00', description: 'ACME PAY' },
  ] }] });
  const resp = (status: number, text: string) => ({ status, ok: status < 300, text: async () => text });
  let gets = 0;
  const fetch = async (_url: string, init?: { method?: string }) => { if (init?.method === 'POST') return resp(200, access); gets++; return resp(200, body); };
  const withBudgetOn = await user(false, true), neither = await user();
  await connectSimpleFin(withBudgetOn, claim, { fetch });
  await connectSimpleFin(neither, claim, { fetch });
  const booksOnly = await user(true);
  await upsertSetting(booksOnly, 'budget.enabled', 'false');
  await connectSimpleFin(booksOnly, claim, { fetch });
  const now = new Date('2026-11-12T20:00:00Z');
  await syncAllBankUsers(now, { fetch });
  const syncedAt = (userId: number) => prisma.bankConnection.findFirstOrThrow({ where: { userId } }).then(c => c.lastSyncAt);
  assert.deepEqual(await syncedAt(withBudgetOn), now);
  assert.deepEqual(await syncedAt(booksOnly), now, 'budget switched off, books still get their feed');
  assert.equal(await syncedAt(neither), null);
  assert.equal(await prisma.bankTransaction.count({ where: { userId: neither } }), 0);
  assert.equal(await prisma.bankTransaction.count({ where: { userId: withBudgetOn } }), 2);
  assert.equal(await prisma.journalEntry.count({ where: { userId: withBudgetOn } }), 0);
  assert.equal(await prisma.costEntry.count({ where: { userId: withBudgetOn } }), 0);
  assert.equal(await prisma.bankMatch.count({ where: { userId: withBudgetOn, kind: { not: 'ignore' } } }), 0);
  assert.equal((await loadSlices(withBudgetOn)).rows.length, 2);
  const after1 = gets;
  await syncAllBankUsers(now, { fetch }); // same slot: nothing more
  assert.equal(gets, after1);
});
