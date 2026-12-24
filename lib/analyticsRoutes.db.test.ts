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
const { loadInvoiceMoneyWithStatus, recentMonths } = await import('./bloomInvoiceService.ts');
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

test('owed: cards all submitted to CardCenter count as received, a partly submitted order does not', async () => {
  const c = (await prisma.user.create({ data: { name: 'route-test-c' } })).id;
  const done = await mkOrder(c, 'CardCenter', 'C-1', 40);
  const half = await mkOrder(c, 'CardCenter', 'C-2', 70);
  const sent = { merchant: 'Shop', value: 50, cardNumber: 'x', ccSubmittedAt: NOW, ccGiftCardId: '1' };
  await prisma.giftCard.createMany({ data: [
    { orderId: done.id, ...sent }, { orderId: half.id, ...sent, ccGiftCardId: '2' }, { orderId: half.id, merchant: 'Shop', value: 50, cardNumber: 'x' },
  ] });
  const { totals } = await loadOwedByGroup(c, NOW);
  assert.deepEqual(totals.received, { count: 1, amount: 40, noAmount: 0 });
  assert.deepEqual(totals.transit, { count: 1, amount: 70, noAmount: 0 });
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

test('bloom: a good live read is saved, and a saved figure is served at once when the process has none', async () => {
  const [prev, cur] = recentMonths();
  const money = (month: string, net: number) => ({ month, grossCents: net, otherIncomeCents: 0, feesCents: 0, costsCents: 0, netCents: net, toDate: true });
  // What an earlier process saved for this month, an hour ago.
  await prisma.setting.create({ data: { userId: a, key: `bloom.toDate.${cur}`, value: JSON.stringify({ good: money(cur, 4200), goodAt: Date.now() - 3_600_000 }) } });
  const body = { month: prev, invoice_id: 'BL-1', issue_date: `${prev}-01`, currency: 'USD', final: false, hash: 'h-1', gross_cents: 2000,
    other_income_cents: 0, fees_cents: 0, lines: [], costs: [], costs_unknown: [], net_cents: 2000, usage: {}, machine_count: 1 };
  const realFetch = globalThis.fetch;
  // The ledger answers last month and fails this month.
  globalThis.fetch = (async (url: string) => new URL(url).searchParams.get('month') === prev
    ? new Response(JSON.stringify(body)) : new Response('busy', { status: 503 })) as typeof fetch;
  process.env.BLOOM_LEDGER_URL = 'http://ledger.test';
  try {
    const r = await loadInvoiceMoneyWithStatus(a);
    assert.equal(r.money.find(m => m.month === cur)?.netCents, 4200);   // served from the saved row, not waited on
    assert.ok(r.money.some(m => m.month === prev));
    const saved = await prisma.setting.findUnique({ where: { userId_key: { userId: a, key: `bloom.toDate.${prev}` } } });
    assert.equal(JSON.parse(saved!.value).good.month, prev);
    // A failed read never overwrites the saved figure.
    const curRow = await prisma.setting.findUnique({ where: { userId_key: { userId: a, key: `bloom.toDate.${cur}` } } });
    assert.equal(JSON.parse(curRow!.value).good.netCents, 4200);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.BLOOM_LEDGER_URL;
  }
});

test('owed: a failed delivery lookup is reported and the orders stay counted', async () => {
  // Last test on purpose: it breaks the carrier/link lookup for good by dropping one of the tables it reads.
  await prisma.$executeRawUnsafe('DROP TABLE "OrderBigSkyLink"');
  const r = await loadOwedByGroup(a, NOW);
  assert.equal(r.deliveryUnread, true);
  assert.equal(r.totals.transit.count, 2);
  assert.equal(r.totals.total.count, 2);
});
