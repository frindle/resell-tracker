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
  // The account's history says Personal, so the interest-mode step (auto:interest) may also mark this one Personal; it is never interest income.
  assert.deepEqual((await links(next.id)).filter(l => l.kind === 'interest'), []);
});

test('setAccountBusiness refuses an unmapped account and an unknown business', async () => {
  const un = await setup('shared', false);
  await assert.rejects(svc.setAccountBusiness(u, un.acct.id, 'resell'), /map this account/);
  const m = await setup();
  await assert.rejects(svc.setAccountBusiness(u, m.acct.id, 'nope'), /business must be/);
});

// ---- Regressions and mutant killers ----
const extraAcct = async (name: string, o: { type?: string; last4?: string; creditCardId?: number; mapped?: boolean } = {}) => {
  const la = o.mapped === false ? null : await prisma.ledgerAccount.create({ data: { userId: u, code: `9${Math.floor(Math.random() * 1e6)}`, name, type: o.type ?? 'asset', business: 'shared' } });
  const acct = await prisma.bankAccount.create({ data: { userId: u, provider: 'ofx', providerAccountId: `ofx:${u}:${name}`, name, last4: o.last4 ?? null, creditCardId: o.creditCardId ?? null, ledgerAccountId: la?.id ?? null } });
  const row = (id: string, amountCents: number, description: string, postedDate = '2027-02-01') =>
    prisma.bankTransaction.create({ data: { userId: u, bankAccountId: acct.id, providerTxnId: id, source: 'ofx', postedDate, amountCents, description } });
  return { la, acct, row };
};
const kinds = async (txnId: number) => (await links(txnId)).map(l => l.kind);

test('regression 1: a credit on a card or a loan is never booked as interest income', async () => {
  await setup();
  const card = await prisma.creditCard.create({ data: { userId: u, name: 'Test Card', last4: '4242' } });
  const byLink = await extraAcct('Card by link', { type: 'liability', creditCardId: card.id });
  const byLast4 = await extraAcct('Card by last4', { type: 'liability', last4: '4242' });
  const assetCard = await extraAcct('Card on asset ledger', { type: 'asset', creditCardId: card.id });
  const loan = await extraAcct('Loan', { type: 'liability' });
  const rows = [
    await byLink.row('c1', 1500, 'INTEREST CHARGE REVERSAL'),
    await byLast4.row('c2', 1500, 'INTEREST CHARGE REVERSAL'),
    await assetCard.row('c3', 1500, 'INTEREST CHARGE REVERSAL'),
    await loan.row('l1', 40000, 'PAYMENT - PRINCIPAL AND INTEREST'),
  ];
  await svc.runMatching(u);
  for (const r of rows) assert.ok(!(await kinds(r.id)).includes('interest'), `row ${r.id}`);
  await books.runReconcile(u, NOW);
  assert.equal((await live()).filter(e => e.lines.some(l => l.account.systemKey?.startsWith('interest'))).length, 0);
});

test('regression 2: interest does not take a row a transfer suggestion owns (interest income stays $25, not $50)', async () => {
  const { row } = await setup('shared');
  const checking = await extraAcct('Checking');
  const earned = await row('s1', 2500, 'INTEREST PAID', '2027-02-01');
  const out = await row('s2', -2500, 'ONLINE TRANSFER', '2027-02-05');
  const into = await checking.row('k1', 2500, 'INTEREST TRANSFER', '2027-02-05');
  await svc.runMatching(u);
  assert.deepEqual(await kinds(earned.id), ['interest']);
  assert.ok(!(await kinds(into.id)).includes('interest'));
  assert.ok(!(await kinds(out.id)).includes('interest'));
  const intoRow = await prisma.bankTransaction.findUniqueOrThrow({ where: { id: into.id } });
  assert.ok(intoRow.matchStatus === 'matched' ? (await kinds(into.id)).includes('transfer') : JSON.parse(intoRow.suggestion ?? '{}').kind === 'transfer', 'the transfer suggestion or link survives');
  await books.runReconcile(u, NOW);
  const income = (await live()).flatMap(e => e.lines).filter(l => l.account.systemKey?.startsWith('interest')).reduce((s, l) => s - l.amountCents, 0);
  assert.equal(income, 2500);
});

test('regression 3: business is refused on a non-asset account (the picker is hidden there too), accepted on an asset one', async () => {
  await setup();
  const loan = await extraAcct('Loan', { type: 'liability' });
  await assert.rejects(svc.setAccountBusiness(u, loan.acct.id, 'resell'), /asset/);
  assert.equal((await prisma.ledgerAccount.findUniqueOrThrow({ where: { id: loan.la!.id } })).business, 'shared');
  const ok = await extraAcct('Savings 2');
  await svc.setAccountBusiness(u, ok.acct.id, 'resell');
  assert.equal((await prisma.ledgerAccount.findUniqueOrThrow({ where: { id: ok.la!.id } })).business, 'resell');
});

test('regression 4: a refused business writes nothing, a good one is written together with the other fields', async () => {
  await setup();
  const a = await extraAcct('Old name');
  const loan = await extraAcct('Loan', { type: 'liability' });
  await assert.rejects(svc.updateAccountAndBusiness(u, a.acct.id, { name: 'New name', ledgerAccountId: loan.la!.id }, 'resell'), /asset/);
  await assert.rejects(svc.updateAccountAndBusiness(u, a.acct.id, { name: 'New name' }, 'nope'), /business must be/);
  let cur = await prisma.bankAccount.findUniqueOrThrow({ where: { id: a.acct.id } });
  assert.deepEqual([cur.name, cur.ledgerAccountId], ['Old name', a.la!.id]);
  await svc.updateAccountAndBusiness(u, a.acct.id, { name: 'New name' }, 'darkbloom');
  cur = await prisma.bankAccount.findUniqueOrThrow({ where: { id: a.acct.id } });
  assert.equal(cur.name, 'New name');
  assert.equal((await prisma.ledgerAccount.findUniqueOrThrow({ where: { id: a.la!.id } })).business, 'darkbloom');
});

test('mutant: a credit the user linked as interest does not make the account "declined"', async () => {
  const { row } = await setup();
  const first = await row('m1', 700, 'Interest earned');
  await svc.applyMatchAction(u, first.id, { action: 'interest' });
  assert.equal((await links(first.id))[0].matchedBy, 'user');
  const next = await row('m2', 800, 'INTEREST PAID', '2027-03-01');
  await svc.runMatching(u);
  assert.deepEqual((await links(next.id)).map(l => [l.kind, l.matchedBy]), [['interest', 'auto:interest']]);
});

test('mutant: a row a user rule already linked is not re-linked as interest', async () => {
  const { row, acct } = await setup();
  await prisma.matchRule.create({ data: { userId: u, bankAccountId: acct.id, pattern: 'INTEREST BONUS', action: 'personal' } });
  const r = await row('r1', 300, 'INTEREST BONUS');
  await svc.runMatching(u);
  assert.deepEqual((await links(r.id)).map(l => [l.kind, l.matchedBy.startsWith('rule:')]), [['personal', true]]);
});

test('transfer and double-credit probes stay open; real interest still links; dividends stay open; ambiguous text stays open', async () => {
  const { row } = await setup('shared');
  const checking = await extraAcct('Checking');
  // Probe 1: a large credit from a hidden or unconnected account, no transfer suggestion in the run.
  const big = await row('p1', 500000, 'ONLINE TRANSFER FROM HIGH INTEREST SAVINGS');
  // Probe 2: savings interest, and the checking side of an interest-named move imported before the savings debit.
  const earned = await row('p2', 2500, 'INTEREST PAID');
  const checkingSide = await checking.row('p3', 2500, 'ONLINE TRANSFER FROM INTEREST SAVINGS');
  const checkingAmbiguous = await checking.row('p4', 2500, 'HIGH INTEREST SAVINGS');
  const div = await row('p5', 4100, 'BROKERAGE DIVIDEND');
  await svc.runMatching(u);
  assert.deepEqual(await kinds(earned.id), ['interest']);
  for (const r of [big, checkingSide, checkingAmbiguous, div]) assert.ok(!(await kinds(r.id)).includes('interest'), `row ${r.id}`);
  await books.runReconcile(u, NOW);
  const income = (await live()).flatMap(e => e.lines).filter(l => l.account.systemKey?.startsWith('interest')).reduce((s, l) => s - l.amountCents, 0);
  assert.equal(income, 2500);
});
