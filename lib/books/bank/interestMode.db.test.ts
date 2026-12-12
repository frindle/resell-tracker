// DB tests for automatic interest classification against a real SQLite file (migrations applied). Invented data only.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'interest-mode-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma } = await import('../../db.ts');
const svc = await import('./service.ts');

after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

async function world(name: string, o: { acctName?: string; ledgerName?: string | null; interestMode?: string | null; card?: boolean } = {}) {
  const userId = (await prisma.user.create({ data: { name } })).id;
  let ledgerAccountId: number | null = null, creditCardId: number | null = null;
  if (o.ledgerName !== null && !o.card) ledgerAccountId = (await prisma.ledgerAccount.create({ data: { userId, code: '1000', name: o.ledgerName ?? 'Test Checking', type: 'asset' } })).id;
  if (o.card) creditCardId = (await prisma.creditCard.create({ data: { userId, name: 'Test Card', last4: '4242' } })).id;
  const acct = await prisma.bankAccount.create({ data: { userId, provider: 'ofx', providerAccountId: `ofx:${name}`, name: o.acctName ?? 'Checking', last4: '1111', ledgerAccountId, creditCardId, interestMode: o.interestMode ?? null } });
  let n = 0;
  const row = (amountCents: number, postedDate: string, description = 'Interest Earned') =>
    prisma.bankTransaction.create({ data: { userId, bankAccountId: acct.id, providerTxnId: `${name}-${n++}`, source: 'ofx', postedDate, amountCents, description } });
  const links = async (id: number) => (await prisma.bankMatch.findMany({ where: { txnId: id } })).map(l => `${l.kind}:${l.matchedBy}`);
  const status = async (id: number) => (await prisma.bankTransaction.findUniqueOrThrow({ where: { id } })).matchStatus;
  return { userId, acct, row, links, status };
}

test('business: a credit posts as interest income, a card debit becomes an interest cost entry', async () => {
  const w = await world('biz', { interestMode: 'business' });
  const r = await w.row(96, '2026-11-30');
  await svc.runMatching(w.userId);
  assert.deepEqual(await w.links(r.id), ['interest:auto:interest']);
  assert.equal(await w.status(r.id), 'matched');
  const c = await world('bizcard', { card: true, interestMode: 'business' });
  const d = await c.row(-900, '2026-11-30', 'INTEREST CHARGE');
  await svc.runMatching(c.userId);
  assert.deepEqual(await c.links(d.id), ['cost:auto:interest']);
  const cost = await prisma.costEntry.findFirstOrThrow({ where: { userId: c.userId } });
  assert.equal(cost.category, 'interest');
  assert.equal(cost.amountCents, 900);
});

test('personal: a credit and a card debit are marked Personal', async () => {
  const w = await world('pers', { interestMode: 'personal' });
  const r = await w.row(96, '2026-11-30');
  await svc.runMatching(w.userId);
  assert.deepEqual(await w.links(r.id), ['personal:auto:interest']);
  const c = await world('perscard', { card: true, interestMode: 'personal' });
  const d = await c.row(-900, '2026-11-30', 'Interest Charged');
  await svc.runMatching(c.userId);
  assert.deepEqual(await c.links(d.id), ['personal:auto:interest']);
});

test('ask: rows stay open, and a merchant containing "interest" is left alone', async () => {
  const w = await world('ask', { interestMode: 'ask' });
  const r = await w.row(96, '2026-11-30');
  const c = await world('askcard', { card: true, interestMode: 'ask' });
  const d = await c.row(-900, '2026-11-30', 'INTEREST CHARGE');
  const b = await world('look', { interestMode: 'business' });
  const m = await b.row(500, '2026-11-30', 'Interest Capital LLC');
  for (const u of [w.userId, c.userId, b.userId]) await svc.runMatching(u);
  for (const [x, id] of [[w, r.id], [c, d.id], [b, m.id]] as const) { assert.deepEqual(await x.links(id), []); assert.notEqual(await x.status(id), 'matched'); }
});

test('an already-classified row is untouched, and a second run changes nothing', async () => {
  const w = await world('idem', { interestMode: 'business' });
  const done = await w.row(50, '2026-10-31');
  await prisma.bankMatch.create({ data: { userId: w.userId, txnId: done.id, kind: 'personal', refId: 0, amountCents: 50, matchedBy: 'user' } });
  await prisma.bankTransaction.update({ where: { id: done.id }, data: { matchStatus: 'matched' } });
  const open = await w.row(96, '2026-11-30');
  await svc.runMatching(w.userId);
  const once = await prisma.bankMatch.findMany({ where: { userId: w.userId }, orderBy: { id: 'asc' } });
  await svc.runMatching(w.userId);
  const twice = await prisma.bankMatch.findMany({ where: { userId: w.userId }, orderBy: { id: 'asc' } });
  assert.deepEqual(twice, once);
  assert.deepEqual(await w.links(done.id), ['personal:user']);
  assert.deepEqual(await w.links(open.id), ['interest:auto:interest']);
});

test('the default follows history, then the mapping', async () => {
  const p = await world('hist'); // mapped, no setting: earlier interest was Personal, so this one is too
  const old = await p.row(40, '2026-10-31');
  await prisma.bankMatch.create({ data: { userId: p.userId, txnId: old.id, kind: 'personal', refId: 0, amountCents: 40, matchedBy: 'user' } });
  await prisma.bankTransaction.update({ where: { id: old.id }, data: { matchStatus: 'matched' } });
  const next = await p.row(96, '2026-11-30');
  const m = await world('map'); // mapped, no history: business
  const r = await m.row(96, '2026-11-30');
  const u = await world('unmapped', { ledgerName: null }); // not in the books: ask
  const q = await u.row(96, '2026-11-30');
  for (const x of [p, m, u]) await svc.runMatching(x.userId);
  assert.deepEqual(await p.links(next.id), ['personal:auto:interest']);
  assert.deepEqual(await m.links(r.id), ['interest:auto:interest']);
  assert.deepEqual(await u.links(q.id), []);
});

test('a row the user reset is not classified again', async () => {
  const w = await world('undo', { interestMode: 'business' });
  const r = await w.row(96, '2026-11-30');
  await svc.runMatching(w.userId);
  await svc.applyMatchAction(w.userId, r.id, { action: 'reset' });
  await svc.runMatching(w.userId);
  assert.deepEqual(await w.links(r.id), []);
});
