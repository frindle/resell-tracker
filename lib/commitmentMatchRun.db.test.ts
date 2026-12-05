// DB-level test of the commitment match run against a real SQLite file. Run with
// `npm run test:commitment-match-db` (needs `prisma generate`). Made-up data only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'commit-match-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma } = await import('./db.ts');
const { matchOrdersToCommitments } = await import('./commitmentMatchRun.ts');

let userId = 0;
before(async () => { userId = (await prisma.user.create({ data: { name: 'commit-match-test' } })).id; });
after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

test('linking a BigSky commitment drops the order\'s voided BG link and keeps the BigSky payout', async () => {
  const voided = await prisma.buyingGroupCommitment.create({
    data: { userId, commitmentId: 'CM-1', dealId: 'DL-1', dealTitle: 'Acme Kettle Steel', count: 1, fulfilled: 0, price: 10, total: 10, status: 'VOIDED' },
  });
  const c = await prisma.bigSkyCommitment.create({
    data: {
      userId, commitmentId: 'bs-1', dealId: 'deal-1', itemName: 'Acme Kettle Steel', itemUpc: '999000000001',
      dealPrice: 50, commitmentAmount: 4, fulfilled: 0, commitmentsRemaining: 4, status: 'UNFULFILLED',
      dealCreated: new Date('2026-10-01'),
    },
  });
  const o = await prisma.order.create({
    data: { userId, platform: 'Test', orderDate: new Date('2026-11-10'), cost: 50, itemDescription: 'Acme Kettle Steel', bgExpectedPayout: 10, salePrice: 10 },
  });
  await prisma.orderCommitmentLink.create({ data: { orderId: o.id, commitmentId: voided.id, quantity: 1 } });
  const r = await matchOrdersToCommitments(userId, [o.id], new Map([[o.id, 1]]), Date.parse('2026-11-19T20:00:00Z'), new Map(), false);
  assert.equal(r.linked, 1);
  assert.equal(await prisma.orderCommitmentLink.count({ where: { orderId: o.id } }), 0);
  assert.equal(await prisma.orderBigSkyLink.count({ where: { orderId: o.id, commitmentId: c.id } }), 1);
  const after = await prisma.order.findUniqueOrThrow({ where: { id: o.id } });
  assert.equal(after.salePrice, 50);
  assert.equal(after.bgExpectedPayout, 50);
});
