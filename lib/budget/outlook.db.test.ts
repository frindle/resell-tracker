// Budget outlook (bills, forecast, net worth, goals, accounts) against a real SQLite file.
// Run with `npm run test:budget-db`. All data is made up.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'budget-outlook-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
process.env.EXTENSION_DATA_KEY = 'cd'.repeat(32); // made-up 64-hex key
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma, upsertSetting } = await import('../db.ts');
const { BudgetError } = await import('./api.ts');
const { getBills, decideBill, addManualBill, deleteManualBill } = await import('./billsService.ts');
const { getForecast } = await import('./forecastService.ts');
const { getNetWorth } = await import('./networthService.ts');
const { listGoals, createGoal, updateGoal, deleteGoal } = await import('./goalsService.ts');
const { listAccounts, patchAccount } = await import('./accountsService.ts');
const { getPrefs } = await import('./prefs.ts');
const { assignTxns } = await import('./assign.ts');
const { getMonthPayload } = await import('./monthService.ts');
const accountsRoute = await import('../../app/api/budget/accounts/route.ts');

after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

const TODAY = '2026-12-20';
let n = 0;
const user = async () => {
  const id = (await prisma.user.create({ data: { name: `user${n++}` } })).id;
  await upsertSetting(id, 'budget.enabled', 'true');
  return id;
};
const account = (userId: number, kind = 'bank', extra: object = {}) => prisma.bankAccount.create({ data: { userId, provider: 'ofx', providerAccountId: `p${n++}`, name: `Test Account ${n}`, kind, ...extra } });
const as = (id: number | null) => { (globalThis as { __testCookies?: Record<string, string> }).__testCookies = id == null ? {} : { resell_uid: String(id) }; };
const status = (p: Promise<unknown>) => p.then(() => 0, (e: unknown) => (e instanceof BudgetError ? e.status : -1));

test('bills: manual bill, edit through confirm, delete, foreign key 404', async () => {
  const u = await user(), other = await user();
  const b = await addManualBill(u, { label: 'Test Gym', amountCents: -4000, cadence: 'monthly', nextDate: '2026-12-25' });
  assert.match(b.key, /^m:/);
  let list = await getBills(u, TODAY);
  assert.deepEqual(list.bills.map(x => [x.key, x.amountCents, x.status]), [[b.key, -4000, 'manual']]);
  await decideBill(u, b.key, { action: 'confirm', amountCents: -4500 });
  list = await getBills(u, TODAY);
  assert.equal(list.bills[0].amountCents, -4500);
  assert.equal(await status(deleteManualBill(other, b.key)), 404);
  assert.equal(await status(decideBill(u, b.key, { action: 'dismiss' })), 400);
  await deleteManualBill(u, b.key);
  assert.equal((await getBills(u, TODAY)).bills.length, 0);
  assert.equal(await status(deleteManualBill(u, b.key)), 404);
});

test('bills: a year of typed amounts is saved, used by month, cleared, and checked', async () => {
  const u = await user(), other = await user();
  const months = Array(12).fill(null); months[6] = 31000;
  const b = await addManualBill(u, { label: 'Power', amountCents: -12000, cadence: 'monthly', nextDate: '2027-07-02', months });
  const mine = async () => (await getBills(u, '2027-06-20')).bills.find(x => x.key === b.key)!;
  assert.deepEqual([(await mine()).amountCents, (await mine()).months?.[0]], [-31000, -12000]);
  for (const bad of [[1], Array(12).fill(0), Array(12).fill('5')]) assert.equal(await status(decideBill(u, b.key, { action: 'confirm', months: bad as never })), 400);
  await decideBill(u, b.key, { action: 'confirm', months: Array(12).fill(null) });
  assert.deepEqual([(await mine()).amountCents, (await mine()).months], [-12000, undefined]);
  await deleteManualBill(u, b.key);
});

test('forecast: starts from bank balances and lists a manual bill on its day', async () => {
  const u = await user();
  await account(u, 'bank', { balanceCents: 100000, balanceDate: TODAY });
  await account(u, 'credit', { balanceCents: -20000, balanceDate: TODAY });
  await addManualBill(u, { label: 'Test Rent', amountCents: -60000, cadence: 'monthly', nextDate: '2026-12-28' });
  const f = await getForecast(u, 30, TODAY);
  assert.equal(f.startCents, 100000);
  assert.equal(f.cardsOwedCents, 20000);
  assert.deepEqual(f.billsDue.map(b => [b.date, b.amountCents]).slice(0, 1), [['2026-12-28', -60000]]);
  assert.equal(f.days.length, 30);
  assert.ok(f.notes.length >= 2);
});

test('forecast: repeating pay is left out, and says so, until it is confirmed', async () => {
  const u = await user();
  const a = await account(u, 'bank', { balanceCents: 100000, balanceDate: TODAY });
  for (const postedDate of ['2026-10-30', '2026-11-13', '2026-11-27', '2026-12-11'])
    await prisma.bankTransaction.create({ data: { userId: u, bankAccountId: a.id, providerTxnId: `t${n++}`, postedDate, amountCents: 200000, description: 'ACME PAYROLL', source: 'ofx' } });
  const note = /Pay you have not confirmed/;
  let f = await getForecast(u, 30, TODAY);
  assert.ok(f.notes.some(x => note.test(x)));
  assert.equal(f.billsDue.length, 0);
  await decideBill(u, (await getBills(u, TODAY)).bills[0].key, { action: 'confirm' });
  f = await getForecast(u, 30, TODAY);
  assert.ok(!f.notes.some(x => note.test(x)));
  assert.equal(f.billsDue[0].amountCents, 200000);
});

test('forecast: a user with no accounts gets an empty, valid answer', async () => {
  const f = await getForecast(await user(), 60, TODAY);
  assert.equal(f.startCents, 0);
  assert.equal(f.firstBelowZero, null);
});

test('net worth: balances, an installment loan, empty data', async () => {
  assert.deepEqual((await getNetWorth(await user(), TODAY)).points, []);
  const u = await user();
  const a = await account(u, 'bank', { balanceCents: 50000, balanceDate: TODAY });
  await prisma.statementBalance.create({ data: { bankAccountId: a.id, date: '2026-12-01', balanceCents: 40000, source: 'ofx' } });
  await prisma.statementBalance.create({ data: { bankAccountId: a.id, date: TODAY, balanceCents: 50000, source: 'ofx' } });
  await prisma.loan.create({ data: { userId: u, kind: 'installment', name: 'Test Loan', principalCents: 120000, aprPercent: 0, termMonths: 12, startDate: new Date('2026-06-01T12:00:00Z'), firstPaymentDate: new Date('2026-07-01T12:00:00Z') } });
  const nw = await getNetWorth(u, TODAY);
  assert.equal(nw.accounts[0].balanceCents, 50000);
  assert.equal(nw.loans.length, 1);
  const owed = nw.loans[0].balanceCents ?? 0;
  assert.ok(owed > 0 && owed <= 120000);
  assert.equal(nw.points[nw.points.length - 1].day, TODAY);
  assert.equal(nw.points[nw.points.length - 1].netCents, 50000 - owed);
});

test('goals: account-tracked and manual progress, validation, 404 for a stranger', async () => {
  const u = await user(), other = await user();
  const a = await account(u, 'bank', { balanceCents: 25000, balanceDate: TODAY });
  const tracked = await createGoal(u, { name: 'Test Fund', targetCents: 100000, bankAccountId: a.id });
  assert.equal(tracked.currentCents, 25000);
  const manual = await createGoal(u, { name: 'Test Trip', targetCents: 50000, manualCents: 5000 });
  assert.equal(manual.currentCents, 5000);
  assert.equal((await listGoals(u, TODAY)).length, 2);
  assert.equal(await status(createGoal(u, { name: 'Bad', targetCents: 0 })), 400);
  assert.equal(await status(createGoal(other, { name: 'Theirs', targetCents: 100, bankAccountId: a.id })), 400);
  assert.equal(await status(updateGoal(other, manual.id, { name: 'x' })), 404);
  assert.equal(await status(deleteGoal(other, manual.id)), 404);
  assert.equal((await updateGoal(u, manual.id, { manualCents: 9000 })).currentCents, 9000);
  await deleteGoal(u, manual.id);
  assert.equal((await listGoals(u, TODAY)).length, 1);
});

test('accounts: skip and flip are saved in prefs, a stranger gets 404, signed out gets 401', async () => {
  const u = await user(), other = await user();
  const a = await account(u, 'credit', { balanceCents: 3000, balanceDate: TODAY });
  assert.equal((await listAccounts(u))[0].suspectSign, true);
  const row = await patchAccount(u, a.id, { flip: true, skip: true });
  assert.deepEqual([row.flip, row.skip, row.suspectSign], [true, true, false]);
  assert.deepEqual((await getPrefs(u)).flipAccounts, [a.id]);
  assert.equal(await status(patchAccount(other, a.id, { skip: true })), 404);
  assert.equal(await status(patchAccount(u, a.id, { skip: 'yes' as unknown as boolean })), 400);
  assert.equal((await patchAccount(u, a.id, { skip: false })).skip, false);
  as(null);
  assert.equal((await accountsRoute.GET()).status, 401);
  as(u);
  const ok = await accountsRoute.GET();
  assert.equal(ok.status, 200);
  assert.equal(((await ok.json()) as { accounts: unknown[] }).accounts.length, 1);
});

test('forecast: business charges on a card are not yours to pay, newest charges first', async () => {
  const u = await user();
  await upsertSetting(u, 'accounting.enabled', 'true');
  const card = await account(u, 'credit', { balanceCents: -20000, balanceDate: TODAY });
  // Newest first: 50 personal, 120 for resale, 100 personal (30 of it still owed), 40 for resale (already paid off).
  for (const [i, [postedDate, cents, kind]] of ([['2026-12-20', 5000, 'personal'], ['2026-12-18', 12000, 'order_charge'], ['2026-12-10', 10000, 'personal'], ['2026-12-01', 4000, 'order_charge']] as const).entries()) {
    const t = await prisma.bankTransaction.create({ data: { userId: u, bankAccountId: card.id, providerTxnId: `card${i}`, postedDate, amountCents: -cents, description: 'SHOP', source: 'ofx', matchStatus: 'matched' } });
    await prisma.bankMatch.create({ data: { userId: u, txnId: t.id, kind, refId: 0, amountCents: cents } });
  }
  const f = await getForecast(u, 30, TODAY);
  assert.deepEqual([f.cardsOwedCents, f.cardsBusinessCents], [8000, 12000]);
  // Part of the newest one is hidden from the budget, but the card still wants all of it.
  const cat = (name: string, kind: string) => prisma.budgetCategory.create({ data: { userId: u, groupName: 'Test', name, kind } });
  const pets = await cat('Pets', 'spending'), hidden = await cat('Hidden part', 'excluded'), newest = await prisma.bankTransaction.findFirstOrThrow({ where: { userId: u, postedDate: '2026-12-20' } });
  await assignTxns(u, { txnIds: [newest.id], categoryId: null, parts: [{ categoryId: hidden.id, amountCents: 2000 }, { categoryId: pets.id, amountCents: null }] });
  assert.equal((await getForecast(u, 30, TODAY)).cardsOwedCents, 8000);
  assert.equal((await getMonthPayload(u, '2026-12')).categories.find(c => c.id === pets.id)!.spentCents, 3000, 'only the rest counts');
});
