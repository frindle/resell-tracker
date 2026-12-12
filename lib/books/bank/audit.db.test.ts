// DB-level test for the bank-link audit: the loader reads real rows, a dismissal holds until the data changes, and a read never
// writes a link. Real SQLite file (migrations applied to a temp DB). Made-up data only. Run with `npm run test:books-db`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'audit-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma, upsertSetting } = await import('../../db.ts');
const load = await import('./auditLoad.ts');
const { todayLA } = await import('../service.ts');
const { shiftDay } = await import('../../laDay.ts');
const ago = (n: number) => shiftDay(todayLA(), -n);

after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

async function setup() {
  const userId = (await prisma.user.create({ data: { name: 'audit' } })).id;
  await upsertSetting(userId, 'accounting.enabled', 'true');
  await upsertSetting(userId, 'accounting.goLive', '2000-01-01');
  const card1 = await prisma.creditCard.create({ data: { userId, name: 'Card one', last4: '1111' } });
  const card2 = await prisma.creditCard.create({ data: { userId, name: 'Card two', last4: '2222' } });
  const a1 = await prisma.bankAccount.create({ data: { userId, provider: 'ofx', providerAccountId: 'ofx:a1', name: 'Card one acct', creditCardId: card1.id } });
  const a2 = await prisma.bankAccount.create({ data: { userId, provider: 'ofx', providerAccountId: 'ofx:a2', name: 'Card two acct', creditCardId: card2.id } });
  const row = (bankAccountId: number, id: string, amountCents: number, postedDate: string, matchStatus = 'unmatched') =>
    prisma.bankTransaction.create({ data: { userId, bankAccountId, providerTxnId: id, source: 'ofx', postedDate, amountCents, description: 'ACME STORE 0001', matchStatus } });
  const order = (orderNumber: string, cost: number, cardId: number) =>
    prisma.order.create({ data: { userId, platform: 'Acme', orderNumber, orderDate: new Date(`${ago(40)}T20:00:00Z`), cost, subtotalAmount: cost, taxAmount: 0, cardId } });
  return { userId, card1, card2, a1, a2, row, order };
}

test('the audit reads rows, finds an unexplained charge and a cross-card link, and writes no link', async () => {
  const { userId, card1, a1, a2, row, order } = await setup();
  const o = await order('MADE-1', 100, card1.id);
  const crossed = await row(a2.id, 'x1', -10000, ago(38), 'matched');
  await prisma.bankMatch.create({ data: { userId, txnId: crossed.id, kind: 'order_charge', refId: o.id, amountCents: 10000 } });
  const odd = await row(a1.id, 'x2', -12345, ago(20));
  const before = await prisma.bankMatch.count();
  const { findings } = await load.openFindings(userId);
  assert.equal(await prisma.bankMatch.count(), before, 'a read never writes a link');
  assert.deepEqual(findings.filter(f => f.kind === 'cross_card').map(f => f.txnIds), [[crossed.id]]);
  const un = findings.filter(f => f.kind === 'unexplained');
  assert.deepEqual(un.map(f => f.txnIds), [[odd.id]]);
  const c = await load.auditCountsFor(userId);
  assert.equal(c.unexplained, 1);
});

test('a dismissal hides the finding until its row changes', async () => {
  const { userId, a1, row, order, card1 } = await setup();
  await order('MADE-2', 100, card1.id);
  const odd = await row(a1.id, 'y1', -12345, ago(20));
  const key = (await load.openFindings(userId)).findings.find(f => f.kind === 'unexplained')!.key;
  assert.equal(await load.dismissFinding(userId, key), true);
  assert.equal((await load.openFindings(userId)).findings.filter(f => f.kind === 'unexplained').length, 0);
  assert.equal(await load.dismissFinding(userId, 'unexplained:unexplained:t999999:o:r:a'), false);
  // A suggested row is no longer unexplained (it has a candidate), so change the amount instead.
  await prisma.bankTransaction.update({ where: { id: odd.id }, data: { amountCents: -12346 } });
  assert.equal((await load.openFindings(userId)).findings.filter(f => f.kind === 'unexplained').length, 1);
});
