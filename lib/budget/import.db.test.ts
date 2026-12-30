// Origin import against a real SQLite file: nothing from the file is stored but names and keys, a dry run writes nothing, a repeat is a no-op.
// Run with `npm run test:budget-db`. All data is made up; nothing touches the network.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'budget-import-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
process.env.EXTENSION_DATA_KEY = 'cd'.repeat(32); // made-up 64-hex key
delete process.env.SESSION_SECRET;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma, upsertSetting } = await import('../db.ts');
const { NextRequest } = await import('next/server.js');
const { runImport } = await import('./importService.ts');
const { storeKey } = await import('./storeKey.ts');
const { dumpDb } = await import('../books/testsupport/dumpDb.ts');
const route = await import('../../app/api/budget/import/route.ts');

after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

const MARK = 'UNIQUEMARK7';
let n = 0;
const user = async (budget = true) => {
  const id = (await prisma.user.create({ data: { name: `user${n++}` } })).id;
  if (budget) await upsertSetting(id, 'budget.enabled', 'true');
  return id;
};
const account = (userId: number) => prisma.bankAccount.create({ data: { userId, provider: 'ofx', providerAccountId: `p${n++}`, name: `Test Account ${n}`, kind: 'bank' } });
const txn = (userId: number, bankAccountId: number, amountCents: number, description: string, postedDate = '2026-03-10') =>
  prisma.bankTransaction.create({ data: { userId, bankAccountId, providerTxnId: `t${n++}`, postedDate, amountCents, description, source: 'ofx' } });
const as = (id: number | null) => { (globalThis as { __testCookies?: Record<string, string> }).__testCookies = id == null ? {} : { resell_uid: String(id) }; };
const post = (body: unknown) => new NextRequest('http://internal.invalid/api/budget/import', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const row = (date: string, amountCents: number, desc: string, category: string, stmt: string | null = null) => ({ date, amountCents, desc, stmt, category, group: null, account: 'a0' });

async function setup() {
  const u = await user();
  const a = await account(u);
  await prisma.budgetCategory.create({ data: { userId: u, groupName: 'Test', name: 'Test Dining', kind: 'spending' } });
  const t1 = await txn(u, a.id, -450, 'ACME CAFE 1234');
  const t2 = await txn(u, a.id, -1275, 'ACME CAFE 1234', '2026-03-11');
  const t3 = await txn(u, a.id, -2250, 'QUILL BOOKS 88', '2026-03-12');
  const rows = [
    row('2026-03-10', -450, `Acme Cafe ${MARK}`, 'Test Dining', 'ACME CAFE 1234'),
    row('2026-03-11', -1275, `Acme Cafe ${MARK}`, 'Test Dining', 'ACME CAFE 1234'),
    row('2026-03-12', -2250, 'Quill Books', 'Test Gifts', 'QUILL BOOKS 88'),
  ];
  return { u, a, t1, t2, t3, rows };
}

test('dry run writes nothing; apply assigns, then a repeat changes nothing; no file text is stored or logged', async () => {
  const logged: string[] = [];
  const saved = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  for (const k of Object.keys(saved) as (keyof typeof saved)[]) console[k] = (...a: unknown[]) => { logged.push(a.map(String).join(' ')); };
  try {
    const { u, t1, t2, t3, rows } = await setup();
    const before = await dumpDb(prisma);
    const dry = await runImport(u, { rows, dryRun: true });
    assert.deepEqual(await dumpDb(prisma), before);
    assert.equal(dry.applied, null);
    assert.equal(dry.plan.counts.matched, 3);
    assert.deepEqual(dry.plan.newCategories.map(c => c.name), ['Test Gifts']);
    assert.equal(dry.plan.sample.length, 3);

    const done = await runImport(u, { rows, dryRun: false, saveRules: true });
    assert.deepEqual(done.applied, { assigned: 3, created: 1, rules: 2 });
    const got = await prisma.budgetTxn.findMany({ where: { userId: u }, orderBy: { txnId: 'asc' }, include: { category: true } });
    assert.deepEqual(got.map(g => [g.txnId, g.category.name, g.amountCents, g.source]), [[t1.id, 'Test Dining', null, 'origin'], [t2.id, 'Test Dining', null, 'origin'], [t3.id, 'Test Gifts', null, 'origin']]);
    assert.deepEqual((await prisma.budgetStoreRule.findMany({ where: { userId: u } })).map(r => `${r.key}/${r.source}`).sort(), [`${storeKey('ACME CAFE 1234')}/origin`, `${storeKey('QUILL BOOKS 88')}/origin`].sort());
    assert.equal(Object.values(await dumpDb(prisma)).some(t => t.toLowerCase().includes(MARK.toLowerCase())), false);

    const again = await runImport(u, { rows, dryRun: false, saveRules: true });
    assert.deepEqual(again.applied, { assigned: 0, created: 0, rules: 0 });
    assert.deepEqual([again.plan.newRules, again.plan.changedRules, again.plan.newCategories], [[], [], []]);
  } finally { Object.assign(console, saved); }
  assert.equal(logged.some(l => l.includes(MARK) || /acme|quill/i.test(l)), false);
});

test('import without the box ticked sorts the charges but saves no store rule', async () => {
  const { u, rows } = await setup();
  const done = await runImport(u, { rows, dryRun: false });
  assert.deepEqual(done.applied, { assigned: 3, created: 1, rules: 0 });
  assert.equal(await prisma.budgetStoreRule.count({ where: { userId: u } }), 0);
  assert.equal(done.plan.newRules.length, 2); // still named, so the page can offer them
});

test('a row the user decided is never touched', async () => {
  const { u, t1, rows } = await setup();
  const mine = await prisma.budgetCategory.create({ data: { userId: u, groupName: 'Test', name: 'Mine', kind: 'spending' } });
  await prisma.budgetTxn.create({ data: { userId: u, txnId: t1.id, categoryId: mine.id, source: 'user' } });
  const r = await runImport(u, { rows, dryRun: false });
  assert.equal(r.plan.counts.skippedUser, 1);
  assert.equal(r.applied!.assigned, 2);
  const kept = await prisma.budgetTxn.findMany({ where: { userId: u, txnId: t1.id } });
  assert.deepEqual(kept.map(k => [k.categoryId, k.source]), [[mine.id, 'user']]);
});

test('a split writes explicit parts, and a repeat leaves them alone', async () => {
  const u = await user();
  const a = await account(u);
  const t = await txn(u, a.id, -5000, 'ORBIT MARKET 12');
  const rows = [row('2026-03-10', -3000, 'Orbit Market', 'Test Groceries', 'ORBIT MARKET 12'), row('2026-03-10', -2000, 'Orbit Market', 'Test Gifts', 'ORBIT MARKET 12')];
  // only split rows, so nothing votes on the sign: the person picks it, as the page asks them to
  const r = await runImport(u, { rows, flip: false, dryRun: false });
  assert.deepEqual(r.applied, { assigned: 1, created: 2, rules: 0 });
  const parts = await prisma.budgetTxn.findMany({ where: { userId: u, txnId: t.id }, include: { category: true }, orderBy: { amountCents: 'asc' } });
  assert.deepEqual(parts.map(p => [p.category.name, p.amountCents, p.source]), [['Test Gifts', 2000, 'origin'], ['Test Groceries', 3000, 'origin']]);
  assert.equal((await runImport(u, { rows, flip: false, dryRun: false })).applied!.assigned, 0);
});

test('bad input: 413 over 20000 rows, 400 names the row and header but never the cell, a sign tie is refused on apply', async () => {
  const u = await user();
  await assert.rejects(runImport(u, { rows: Array.from({ length: 20001 }, () => row('2026-03-10', -100, 'x', 'y')), dryRun: true }), (e: { status?: number }) => e.status === 413);
  await assert.rejects(runImport(u, { rows: [row('2026-03-10', -100, 'x', 'y'), { ...row('2026-03-10', -100, 'x', 'y'), amountCents: 1.5 }], dryRun: true }),
    (e: { status?: number; message: string }) => e.status === 400 && e.message === 'row 2: amount is not a number');
  await assert.rejects(runImport(u, { rows: [{ ...row('2026-03-10', -100, 'x', 'y'), account: 'Checking 1111' }], dryRun: true }), (e: { status?: number; message: string }) => e.status === 400 && !e.message.includes('1111'));

  const a = await account(u);
  await txn(u, a.id, -700, 'ACME CAFE 1');
  await txn(u, a.id, -900, 'QUILL BOOKS 2');
  const rows = [row('2026-03-10', -700, 'Acme Cafe', 'Test Dining', 'ACME CAFE 1'), row('2026-03-10', 900, 'Quill Books', 'Test Dining', 'QUILL BOOKS 2')];
  const dry = await runImport(u, { rows, dryRun: true });
  assert.deepEqual(dry.plan.vote, { same: 1, opposite: 1 });
  await assert.rejects(runImport(u, { rows, dryRun: false }), (e: { status?: number; message: string }) => e.status === 400 && e.message === 'sign or date format unclear');
  assert.equal(await prisma.budgetTxn.count({ where: { userId: u } }), 0);
});

test('route: 401 signed out, 404 with the budget off, and one user cannot reach another user\'s rows', async () => {
  const { u, rows } = await setup();
  as(null);
  assert.equal((await route.POST(post({ rows, dryRun: true }))).status, 401);
  const off = await user(false);
  as(off);
  assert.equal((await route.POST(post({ rows, dryRun: true }))).status, 404);

  const other = await user();
  as(other);
  const res = await route.POST(post({ rows, flip: false, dryRun: false }));   // no bank rows of their own, so no sign vote
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { applied: { assigned: number } }).applied.assigned, 0);
  assert.equal(await prisma.budgetTxn.count({ where: { userId: u } }), 0);

  as(u);
  assert.equal((await route.POST(post({ rows, dryRun: false }))).status, 200);
  assert.equal(await prisma.budgetTxn.count({ where: { userId: u } }), 3);
  assert.equal(await prisma.budgetTxn.count({ where: { userId: other } }), 0);
  assert.equal((await route.POST(post({ rows: 'nope', dryRun: true }))).status, 400);
});

test('a sign vote of 0 to 0 is refused on apply like any other tie', async () => {
  const u = await user();
  const rows = [row('2026-03-10', 900, 'Quill Books', 'Test Dining', 'QUILL BOOKS 2')];
  await assert.rejects(runImport(u, { rows, dryRun: false }), (e: { status?: number; message: string }) => e.status === 400 && e.message === 'sign or date format unclear');
});
