// DB-level tests: interest credits auto-link and post by the bank account's business. Made-up data only.
// Run with `npm run test:books-db`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'interest-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
process.env.EXTENSION_DATA_KEY = 'ab'.repeat(32);
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma, upsertSetting } = await import('../../db.ts');
const svc = await import('./service.ts');
const books = await import('../service.ts');

after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

const NOW = new Date('2027-03-20T20:00:00Z');
let u = 0;
async function setup(business = 'shared', mapped = true) {
  u = (await prisma.user.create({ data: { name: `interest ${Math.random()}` } })).id;
  for (const [k, v] of [['accounting.enabled', 'true'], ['accounting.goLive', '2027-01-01'], ['accounting.bankPosting', 'true']]) await upsertSetting(u, k, v);
  const la = await prisma.ledgerAccount.create({ data: { userId: u, code: '1010', name: 'Savings', type: 'asset', business } });
  const acct = await prisma.bankAccount.create({ data: { userId: u, provider: 'ofx', providerAccountId: `ofx:${u}`, name: 'Savings', ledgerAccountId: mapped ? la.id : null } });
  const row = (id: string, amountCents: number, description = 'INTEREST PAID', postedDate = '2027-02-01') =>
    prisma.bankTransaction.create({ data: { userId: u, bankAccountId: acct.id, providerTxnId: id, source: 'ofx', postedDate, amountCents, description } });
  return { la, acct, row };
}
const live = () => prisma.journalEntry.findMany({ where: { userId: u, sourceKey: { startsWith: 'bank:' }, reversedAt: null, source: 'bank' }, include: { lines: { include: { account: true } } } });
const links = (txnId: number) => prisma.bankMatch.findMany({ where: { txnId } });

test('an interest credit auto-links, posts to the account of each business, and a change of business replaces the entry', async () => {
  const { row, acct } = await setup('resell');
  const r = await row('i1', 1234);
  await svc.runMatching(u);
  assert.deepEqual((await links(r.id)).map(l => [l.kind, l.amountCents, l.matchedBy]), [['interest', 1234, 'auto:interest']]);
  await books.runReconcile(u, NOW);
  let e = await live();
  assert.equal(e.length, 1);
  assert.deepEqual(e[0].lines.map(l => l.account.systemKey).filter(Boolean), ['interest_resell']);
  for (const [biz, key] of [['darkbloom', 'interest_darkbloom'], ['shared', 'interest_income'], ['resell', 'interest_resell']]) {
    await svc.setAccountBusiness(u, acct.id, biz);
    e = await live();
    assert.equal(e.length, 1, 'old entry replaced, not duplicated');
    assert.deepEqual(e[0].lines.map(l => l.account.systemKey).filter(Boolean), [key]);
    assert.equal(e[0].lines.find(l => l.account.systemKey === key)?.amountCents, -1234);
  }
  const all = await prisma.journalEntry.count({ where: { userId: u, sourceKey: `bank:${r.id}`, reversedAt: null, reversesId: null } });
  assert.equal(all, 1);
  const r2 = await books.runReconcile(u, NOW);
  assert.deepEqual([r2.bank.posted, r2.bank.reversed], [0, 0]);
});

test('undo sticks: the row is not auto-linked again', async () => {
  const { row } = await setup();
  const r = await row('u1', 500);
  await svc.runMatching(u);
  assert.equal((await links(r.id)).length, 1);
  await svc.applyMatchAction(u, r.id, { action: 'reset' });
  assert.equal((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: r.id } })).noRule, true);
  await svc.runMatching(u);
  assert.equal((await links(r.id)).length, 0);
});

test('skipped: unmapped account, debit, pending, and an account where the user linked interest text as Personal', async () => {
  const un = await setup('shared', false);
  const a = await un.row('x1', 500);
  await svc.runMatching(u);
  assert.equal((await links(a.id)).length, 0);

  const m = await setup();
  const debit = await m.row('x2', -500);
  const pending = await prisma.bankTransaction.create({ data: { userId: u, bankAccountId: m.acct.id, providerTxnId: 'x3', source: 'ofx', postedDate: '2027-02-02', amountCents: 500, description: 'INTEREST PAID', pending: true } });
  await svc.runMatching(u);
  assert.equal((await links(debit.id)).length, 0);
  assert.equal((await links(pending.id)).length, 0);

  const p = await setup();
  const first = await p.row('p1', 700, 'Interest earned');
  await svc.applyMatchAction(u, first.id, { action: 'personal' });
  const next = await p.row('p2', 800, 'INTEREST PAID', '2027-03-01');
  await svc.runMatching(u);
  assert.equal((await links(next.id)).length, 0);
});

test('setAccountBusiness refuses an unmapped account and an unknown business', async () => {
  const un = await setup('shared', false);
  await assert.rejects(svc.setAccountBusiness(u, un.acct.id, 'resell'), /map this account/);
  const m = await setup();
  await assert.rejects(svc.setAccountBusiness(u, m.acct.id, 'nope'), /business must be/);
});
