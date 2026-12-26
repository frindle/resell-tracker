// DB tests for a Costco warehouse receipt read off the site: stored once, named on its open charge, linked when its order is
// added, and the daily read queued only while a charge has no receipt. Invented data only. Run with `npm run test:books-db`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'costco-receipt-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma } = await import('../../db.ts');
const svc = await import('./service.ts');
const { recordCostcoReceipt } = await import('../../costcoReceiptCapture.ts');
const { materializeCostcoReceipts } = await import('../../costcoReceiptsQueue.ts');

after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

// Made up: warehouse 0999, 2027-03-04 14:05, two "Uber Eats" packs and a grocery line.
const RCPT = '21099901203452703041405';
const TEXT = [RCPT, '2 @ 79.99', 'E\t1234567\tUBER EATS 2/$50\t159.98\tN', '7654321\tCOFFEE\t20.00\tY', 'SUBTOTAL\t179.98', 'TAX\t0.00', '**** TOTAL\t179.98'].join('\n');
const NOW = new Date('2027-03-06T20:00:00Z');

test('receipt read -> named on the charge -> links when the order is added; the read is queued only while it is missing', async () => {
  const userId = (await prisma.user.create({ data: { name: 'costco' } })).id;
  const card = await prisma.creditCard.create({ data: { userId, name: 'Test Card', last4: '4242' } });
  const acct = await prisma.bankAccount.create({ data: { userId, provider: 'ofx', providerAccountId: 'ofx:costco', name: 'Card', last4: '4242', creditCardId: card.id } });
  const order = (orderNumber: string, day: string, cost: number) => prisma.order.create({ data: {
    userId, platform: 'Costco', orderNumber, orderDate: new Date(`${day}T20:00:00Z`), cost, subtotalAmount: cost, taxAmount: 0, cardId: card.id } });
  const old = await order('OLD-1', '2027-01-04', 50);
  await prisma.giftCard.create({ data: { orderId: old.id, merchant: 'Uber Eats', value: 50, cardNumber: 'TEST-1' } });
  const queued = () => prisma.extensionCommand.count({ where: { type: 'RUN_PLAN' } });

  assert.equal(await materializeCostcoReceipts(userId, NOW), false); // no open warehouse charge
  const row = await prisma.bankTransaction.create({ data: { userId, bankAccountId: acct.id, providerTxnId: 'c-1', source: 'ofx', postedDate: '2027-03-05', amountCents: -17998, description: 'COSTCO WHSE #0999' } });
  assert.equal(await materializeCostcoReceipts(userId, new Date('2027-04-06T20:00:00Z')), false); // too old to be on the first page
  assert.equal(await materializeCostcoReceipts(userId, NOW), true);
  assert.equal(await materializeCostcoReceipts(userId, NOW), false); // still pending
  assert.equal(await queued(), 1);

  assert.equal(await recordCostcoReceipt(userId, 'Warehouse receipts\nTOTAL 179.98'), 'unreadable');
  assert.equal(await recordCostcoReceipt(userId, TEXT), 'stored');
  assert.equal(await recordCostcoReceipt(userId, TEXT), 'known');
  assert.equal(await prisma.costcoReceipt.count(), 1);
  const t = await prisma.bankTransaction.findUniqueOrThrow({ where: { id: row.id } });
  assert.equal(t.matchStatus, 'suggested');
  assert.deepEqual(JSON.parse(t.suggestion!), { kind: 'costco_receipt', day: '2027-03-04', gifts: [{ name: 'UBER EATS 2/$50', cents: 15998 }] });
  // The receipt has gift cards, so it can't be accepted as Personal by mistake.
  await assert.rejects(svc.applyMatchAction(userId, row.id, { action: 'accept' }));

  await prisma.extensionCommand.updateMany({ data: { status: 'done', createdAt: new Date('2027-03-01T00:00:00Z') } });
  assert.equal(await materializeCostcoReceipts(userId, NOW), false); // its receipt is stored

  const o = await order(RCPT, '2027-03-04', 159.98);
  await svc.runMatching(userId);
  const links = await prisma.bankMatch.findMany({ where: { txnId: row.id }, orderBy: { amountCents: 'desc' } });
  assert.deepEqual(links.map(l => [l.kind, l.refId, l.amountCents]), [['order_charge', o.id, 15998], ['personal', 0, 2000]]);
});
