// DB-level test of the Amazon Your Payments auto-link, against a real SQLite file (migrations applied). Invented data only.
// Run with `npm run test:books-db`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'amzpay-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma } = await import('../../db.ts');
const svc = await import('./service.ts');

after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

test('split charges link to their order; ambiguous, late and manual rows are left alone; re-runs change nothing', async () => {
  const userId = (await prisma.user.create({ data: { name: 'amzpay' } })).id;
  const acct = await prisma.bankAccount.create({ data: { userId, provider: 'ofx', providerAccountId: 'ofx:a1', name: 'Card', last4: '1111' } });
  const mk = (n: string) => prisma.order.create({ data: { userId, platform: 'Amazon', orderNumber: n, orderDate: new Date('2026-11-18T20:00:00Z'), cost: 100 } });
  const o1 = await mk('111-0000000-0000001'), o2 = await mk('111-0000000-0000002'), o3 = await mk('111-0000000-0000003');
  const row = (id: string, cents: number, posted: string, description = 'AMAZON MKTPLACE PMTS') =>
    prisma.bankTransaction.create({ data: { userId, bankAccountId: acct.id, providerTxnId: id, source: 'ofx', postedDate: posted, amountCents: cents, description } });
  const a = await row('a', -4000, '2026-11-21'), b = await row('b', -2550, '2026-11-22');
  const twin1 = await row('t1', -1000, '2026-11-22');   // two orders, same amount, one bank row: ambiguous
  const late = await row('late', -777, '2026-11-26');   // 6 days after the charge
  const manual = await row('man', -500, '2026-11-22');  // already linked by hand to another order
  await prisma.bankMatch.create({ data: { userId, txnId: manual.id, kind: 'order_charge', refId: o3.id, amountCents: 500, matchedBy: 'user' } });
  await prisma.bankTransaction.update({ where: { id: manual.id }, data: { matchStatus: 'matched' } });
  const again = await row('again', -500, '2026-11-23');  // same card and amount as o3's charge, whose row is the manual one
  const other = await row('wm', -1234, '2026-11-22', 'WALMART.COM 8009256278');  // another merchant, same card, amount and days
  const c =(orderNumber: string, chargedAt: string, amountCents: number, cardLast4 = '1111') => ({ userId, orderNumber, chargedAt, amountCents, cardLast4, status: 'charged' });
  await prisma.amazonCharge.createMany({ data: [
    c('111-0000000-0000001', '2026-11-20', 4000), c('111-0000000-0000001', '2026-11-21', 2550),
    c('111-0000000-0000001', '2026-11-21', 1000), c('111-0000000-0000002', '2026-11-21', 1000),
    c('111-0000000-0000002', '2026-11-20', 777), c('111-0000000-0000003', '2026-11-21', 500),
    c('111-0000000-0000002', '2026-11-21', 1234),
  ] });

  await svc.runMatching(userId);
  const links = await prisma.bankMatch.findMany({ where: { userId }, orderBy: { txnId: 'asc' } });
  const byTxn = new Map(links.map(l => [l.txnId, l]));
  assert.deepEqual([byTxn.get(a.id)?.kind, byTxn.get(a.id)?.refId, byTxn.get(a.id)?.matchedBy], ['order_charge', o1.id, 'auto:amazon_payment']);
  assert.equal(byTxn.get(a.id)?.amountCents, 4000);
  assert.deepEqual([byTxn.get(b.id)?.kind, byTxn.get(b.id)?.refId], ['order_charge', o1.id]);
  assert.equal(byTxn.has(twin1.id), false);
  assert.equal(byTxn.has(late.id), false);
  assert.deepEqual([byTxn.get(manual.id)?.refId, byTxn.get(manual.id)?.matchedBy], [o3.id, 'user']);
  assert.equal(byTxn.has(again.id), false);  // o3's one charge is used up by the manual link
  assert.equal(byTxn.has(other.id), false);
  assert.equal(links.length, 3);
  void o2;

  const before = links.length;
  await svc.runMatching(userId);
  assert.equal(await prisma.bankMatch.count({ where: { userId } }), before);
});

test('a same-amount digital (D01) charge on the same card keeps a tracked order charge from auto-linking', async () => {
  const userId = (await prisma.user.create({ data: { name: 'amzpay-d01' } })).id;
  const acct = await prisma.bankAccount.create({ data: { userId, provider: 'ofx', providerAccountId: 'ofx:d1', name: 'Card', last4: '1111' } });
  await prisma.order.create({ data: { userId, platform: 'Amazon', orderNumber: '111-0000000-0000009', orderDate: new Date('2026-11-18T20:00:00Z'), cost: 25 } });
  const row = await prisma.bankTransaction.create({ data: { userId, bankAccountId: acct.id, providerTxnId: 'd1', source: 'ofx', postedDate: '2026-11-21', amountCents: -2500, description: 'AMAZON MKTPLACE PMTS' } });
  const c = (orderNumber: string) => ({ userId, orderNumber, chargedAt: '2026-11-20', amountCents: 2500, cardLast4: '1111', status: 'charged' });
  await prisma.amazonCharge.create({ data: c('111-0000000-0000009') });
  await svc.runMatching(userId);
  assert.equal(await prisma.bankMatch.count({ where: { userId, txnId: row.id } }), 1); // alone: linked
  await prisma.bankMatch.deleteMany({ where: { userId } });
  await prisma.bankTransaction.update({ where: { id: row.id }, data: { matchStatus: 'unmatched' } });
  await prisma.amazonCharge.create({ data: c('D01-0000000-0000001') }); // digital order, not a tracked order
  await svc.runMatching(userId);
  assert.equal(await prisma.bankMatch.count({ where: { userId, txnId: row.id, matchedBy: 'auto:amazon_payment' } }), 0); // two charges fit: ambiguous
});
