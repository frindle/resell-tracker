// DB-level test of what /api/analytics/owed and /api/analytics/bloom serve, against a real SQLite file: one user's orders and
// invoices never show up in another user's response, and a failed delivery lookup is reported, not hidden.
// (The 401 for a request with no session is proxy.ts's; it is tested in lib/proxyExtensionRoutes.test.ts.)
// Run with `npm run test:analytics-db` (needs `prisma generate`).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'analytics-routes-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
delete process.env.BLOOM_LEDGER_URL;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma } = await import('./db.ts');
const { loadOwedByGroup } = await import('./owedByGroupDb.ts');
const { loadInvoiceMoneyWithStatus } = await import('./bloomInvoiceService.ts');
const { loadBloomPart } = await import('./analyticsBloom.ts');

let a = 0, b = 0;
const NOW = new Date(2026, 10, 15, 12);
const mkOrder = async (userId: number, group: string, orderNumber: string, salePrice: number) => {
  const buyer = await prisma.buyer.create({ data: { name: group } });
  return prisma.order.create({ data: { userId, buyerId: buyer.id, platform: 'Amazon', orderNumber, orderDate: new Date(2026, 9, 1), cost: 10, salePrice } });
};
const mkInvoice = (userId: number, month: string, grossCents: number) =>
  prisma.bloomInvoice.create({ data: { userId, month, hash: `h-${userId}-${month}`, grossCents, netCents: grossCents, payload: '{}' } });

before(async () => {
  a = (await prisma.user.create({ data: { name: 'route-test-a' } })).id;
  b = (await prisma.user.create({ data: { name: 'route-test-b' } })).id;
  process.env.OWNER_USER_ID = String(a);
  await mkOrder(a, 'Group of A', 'A-1', 100);
  await mkOrder(a, 'Group of A', 'A-2', 50);
  await mkOrder(b, 'Group of B', 'B-1', 999);
  await mkInvoice(a, '2026-09', 10_000);
  await mkInvoice(b, '2026-09', 77_000);
  await mkInvoice(b, '2026-10', 88_000);
});
after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

test('owed: each user sees only their own orders', async () => {
  const ra = await loadOwedByGroup(a, NOW);
  assert.deepEqual(ra.rows.map(r => r.group), ['Group of A']);
  assert.deepEqual(ra.totals.total, { count: 2, amount: 150, noAmount: 0 });
  const rb = await loadOwedByGroup(b, NOW);
  assert.deepEqual(rb.rows.map(r => r.group), ['Group of B']);
  assert.deepEqual(rb.totals.total, { count: 1, amount: 999, noAmount: 0 });
  assert.equal(ra.deliveryUnread, false);
});

test('bloom: each user sees only their own invoices', async () => {
  const pa = await loadBloomPart(() => loadInvoiceMoneyWithStatus(a), NOW);
  assert.equal(pa.bloomInvoiceCount, 1);
  assert.deepEqual(pa.months.map(m => [m.month, m.bloomGross]), [['2026-09', 10_000 / 100]]);
  // B is not the owner, so B gets none of the owner's invoices and none of its own.
  const pb = await loadBloomPart(() => loadInvoiceMoneyWithStatus(b), NOW);
  assert.equal(pb.bloomInvoiceCount, 0);
  assert.deepEqual(pb.months, []);
  // Even if B were the owner, only B's rows come back.
  process.env.OWNER_USER_ID = String(b);
  try {
    const pb2 = await loadBloomPart(() => loadInvoiceMoneyWithStatus(b), NOW);
    assert.deepEqual(pb2.months.map(m => m.month), ['2026-09', '2026-10']);
    assert.equal(pb2.months[0].bloomGross, 770);
  } finally { process.env.OWNER_USER_ID = String(a); }
});

test('owed: a failed delivery lookup is reported and the orders stay counted', async () => {
  // Last test on purpose: it breaks the carrier/link lookup for good by dropping one of the tables it reads.
  await prisma.$executeRawUnsafe('DROP TABLE "OrderBigSkyLink"');
  const r = await loadOwedByGroup(a, NOW);
  assert.equal(r.deliveryUnread, true);
  assert.equal(r.totals.transit.count, 2);
  assert.equal(r.totals.total.count, 2);
});
