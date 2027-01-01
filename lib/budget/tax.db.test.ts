// The tax estimate against a real SQLite file: the form is checked and kept per user, and business profit is this year's entries only.
// Run with `npm run test:budget-db`. All data is made up.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'budget-tax-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma, upsertSetting } = await import('../db.ts');
const { taxView } = await import('./taxService.ts');
const { EMPTY_TAX } = await import('./tax.ts');
const { GET, PUT } = await import('../../app/api/budget/tax/route.ts');
after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

let n = 0;
const user = async () => { const id = (await prisma.user.create({ data: { name: `user${n++}` } })).id; await upsertSetting(id, 'budget.enabled', 'true'); return id; };
const as = (id: number) => { (globalThis as { __testCookies?: Record<string, string> }).__testCookies = { resell_uid: String(id) }; };
const put = (body: unknown) => PUT(new Request('http://internal.invalid/api/budget/tax', { method: 'PUT', body: JSON.stringify(body) }) as never);
const form = { ...EMPTY_TAX, pay: [{ name: 'Acme', date: '2027-03-31', wagesCents: 2_500_000, withheldCents: 300_000, stateWithheldCents: 0 }], sales: [{ name: 'Broker', shortCents: -5_000, longCents: 9_000, asOf: '2027-03-01' }] };

test('profit counts this year\'s entries only, and there is no estimate before the year starts or before the form is saved', async () => {
  const u = await user();
  const acct = (code: string, name: string, type: string, systemKey: string | null) => prisma.ledgerAccount.create({ data: { userId: u, code, name, type, business: 'resell', systemKey } });
  const sales = await acct('4000', 'Sales', 'income', 'sales_resell'), bank = await acct('1000', 'Checking', 'asset', null);
  for (const [date, cents] of [['2026-12-31', 70_000], ['2027-01-20', 40_000]] as const) {
    await prisma.journalEntry.create({ data: { userId: u, date, memo: 'sale', source: 'manual', sourceKey: date, contentHash: date, lines: { create: [{ accountId: bank.id, amountCents: cents }, { accountId: sales.id, amountCents: -cents }] } } });
  }
  const at = new Date('2027-04-10T20:00:00Z');
  const first = await taxView(u, at);
  assert.deepEqual([first.saved, first.estimate, first.business.resellCents], [false, null, 40_000]);
  as(u);
  assert.equal((await put(form)).status, 200);
  assert.equal((await taxView(u, new Date('2026-12-31T20:00:00Z'))).estimate, null);
  const v = await taxView(u, at);
  assert.equal(v.estimate!.year.businessCents, 146_000);
  assert.deepEqual([v.saved, v.input], [true, form]);
});

test('each user has their own form; a wrong value is refused and changes nothing', async () => {
  const a = await user(), b = await user();
  as(a);
  assert.equal((await put(form)).status, 200);
  const bad = [null, [], { ...form, status: 'x' }, { ...form, statePct: 21 }, { ...form, interestCents: 1.5 }, { ...form, paidCents: -1 }, { ...form, qualifiedCents: 1 }, { ...form, pay: 'x' },
    { ...form, pay: [{ ...form.pay[0], date: '2026-12-31' }] }, { ...form, pay: [{ ...form.pay[0], name: ' ' }] }, { ...form, sales: [null] }, { ...form, lastYearTaxCents: 'x' }];
  for (const x of bad) assert.equal((await put(x)).status, 400, JSON.stringify(x));
  assert.deepEqual((await (await GET()).json()).input, form);
  as(b);
  assert.equal((await (await GET()).json()).saved, false);
});
