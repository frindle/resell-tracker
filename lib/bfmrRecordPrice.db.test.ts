// DB-level test of lib/bfmrRecordPrice.ts and its callers (payment email record, link recalc) against a real SQLite file.
// Invented data only. Run with `npm run test:books-db`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'bfmr-record-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma } = await import('./db.ts');
const { applyBfmrRecordPrices } = await import('./bfmrRecordPrice.ts');
const { recordRemittance } = await import('./groupRemittance.ts');

after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

let n = 0;
async function world(name: string) {
  await prisma.groupPayment.deleteMany({}); await prisma.order.deleteMany({});
  const userId = (await prisma.user.create({ data: { name } })).id;
  const bfmr = (await prisma.buyer.create({ data: { name: 'BFMR' } })).id;
  const bg = (await prisma.buyer.create({ data: { name: 'BuyingGroup' } })).id;
  const paid = (price: number, extra: Record<string, unknown> = {}) => prisma.order.create({ data: {
    userId, platform: 'Acme', orderNumber: `T-${name}-${++n}`, orderDate: new Date('2026-10-01T20:00:00Z'), cost: 1,
    buyerId: bfmr, salePrice: price, bgExpectedPayout: price, bgPaidAmount: price, salePriceSynced: true, locked: true,
    bfmrStatus: 'paid', trackingNumbers: `1ZTEST${name}${n}`, ...extra,
  } });
  const pay = (ref: string, orders: [number, number][]) => prisma.groupPayment.create({ data: {
    userId, group: 'bfmr', externalRef: ref, amountCents: orders.reduce((s, [, c]) => s + c, 0), paidDate: '2026-10-19',
    orders: { create: orders.map(([orderId, amountCents]) => ({ orderId, amountCents })) },
  } });
  return { userId, bfmr, bg, paid, pay };
}
const get = (id: number) => prisma.order.findUniqueOrThrow({ where: { id }, select: { salePrice: true, bgPaidAmount: true, bgExpectedPayout: true, locked: true } });

test('a locked paid order goes up to the email amount; the rest stay', async () => {
  const w = await world('a');
  const raised = await w.paid(1000);
  const reservation = await w.paid(500);
  const overCap = await w.paid(200);
  const lower = await w.paid(300);
  const partPaid = await w.paid(400, { salePriceSynced: false });
  const otherGroup = await w.paid(600, { buyerId: w.bg });
  const cancelled = await w.paid(700, { cancelled: true });
  await w.pay('PAY1', [[raised.id, 100730], [overCap.id, 21100], [lower.id, 29900], [partPaid.id, 40300], [otherGroup.id, 60400], [cancelled.id, 70500]]);
  await w.pay('bfmr-2026-10-19', [[reservation.id, 50300]]);

  assert.equal(await applyBfmrRecordPrices({ userId: w.userId }), 1);
  assert.deepEqual(await get(raised.id), { salePrice: 1007.3, bgPaidAmount: 1007.3, bgExpectedPayout: 1000, locked: true });
  for (const [o, p] of [[reservation, 500], [overCap, 200], [lower, 300], [partPaid, 400], [otherGroup, 600], [cancelled, 700]] as const) {
    const g = await get(o.id);
    assert.deepEqual([g.salePrice, g.bgPaidAmount], [p, p], `order priced ${p} is unchanged`);
  }
  assert.equal(await applyBfmrRecordPrices({ userId: w.userId }), 0, 'a second run changes nothing');
});

test('two emails for one order are summed', async () => {
  const w = await world('b');
  const o = await w.paid(1000);
  await w.pay('PAYA', [[o.id, 60000]]);
  await w.pay('PAYB', [[o.id, 40500]]);
  assert.equal(await applyBfmrRecordPrices({ orderIds: [o.id] }), 1);
  assert.equal((await get(o.id)).salePrice, 1005);
});

test('scoped to the orders named, and to the user', async () => {
  const w = await world('c');
  const a = await w.paid(100), b = await w.paid(100);
  await w.pay('PAY1', [[a.id, 10100], [b.id, 10100]]);
  assert.equal(await applyBfmrRecordPrices({ orderIds: [a.id] }), 1);
  assert.equal((await get(b.id)).salePrice, 100);
  assert.equal(await applyBfmrRecordPrices({ userId: w.userId + 1000 }), 0);
  assert.equal(await applyBfmrRecordPrices({ orderIds: [] }), 0);
});

test('a scope of tens of thousands of ids still works (queries go in chunks)', async () => {
  const w = await world('k');
  const a = await w.paid(100), b = await w.paid(200);
  await w.pay('PAYK', [[a.id, 10100], [b.id, 20200]]);
  const many = [a.id, ...Array.from({ length: 40000 }, (_, i) => 50_000_000 + i), b.id, a.id];
  assert.equal(await applyBfmrRecordPrices({ orderIds: many }), 2);
  assert.equal((await get(a.id)).salePrice, 101);
  assert.equal((await get(b.id)).salePrice, 202);
  const { chunks } = await import('./bfmrRecordPrice.ts');
  assert.deepEqual(chunks([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(chunks([], 2), []);
});

test('recording a BFMR payment email raises its orders', async () => {
  const w = await world('d');
  const a = await w.paid(1164), b = await w.paid(264);
  const ta = (await prisma.order.findUniqueOrThrow({ where: { id: a.id } })).trackingNumbers!;
  const tb = (await prisma.order.findUniqueOrThrow({ where: { id: b.id } })).trackingNumbers!;
  const r = await recordRemittance(w.userId, { group: 'bfmr', ref: 'PAYD', totalCents: 117254 + 26400, paidDay: '2026-10-19',
    lines: [{ tracking: ta, amountCents: 117254 }, { tracking: tb, amountCents: 26400 }] });
  assert.equal(r.exact, true);
  assert.deepEqual([(await get(a.id)).salePrice, (await get(a.id)).bgPaidAmount], [1172.54, 1172.54]);
  assert.equal((await get(b.id)).salePrice, 264);
});

test('a payment email from another group does not touch prices', async () => {
  const w = await world('e');
  const a = await w.paid(100, { buyerId: w.bg });
  const ta = (await prisma.order.findUniqueOrThrow({ where: { id: a.id } })).trackingNumbers!;
  await recordRemittance(w.userId, { group: 'bg', ref: 'BG1', totalCents: 10100, paidDay: '2026-10-19', lines: [{ tracking: ta, amountCents: 10100 }] });
  assert.equal((await get(a.id)).salePrice, 100);
});

test('a split order with a leg unpaid keeps its sale price', async () => {
  const w = await world('g');
  // the import marks it synced from the paid leg; the paid amount is that leg only
  const o = await w.paid(1030, { bgPaidAmount: 1000 });
  await w.pay('PAYG', [[o.id, 100730]]);
  assert.equal(await applyBfmrRecordPrices({ userId: w.userId }), 0);
  assert.deepEqual([(await get(o.id)).salePrice, (await get(o.id)).bgPaidAmount], [1030, 1000]);
});

test('a return nets the price and the email does not undo it', async () => {
  const w = await world('h');
  const o = await w.paid(1040);
  const row = await prisma.order.findUniqueOrThrow({ where: { id: o.id } });
  const link = async (rid: string, v: number) => {
    const r = await prisma.bfmrReservation.create({ data: { userId: w.userId, reserveId: rid, bfmrOrderId: row.orderNumber, trackingNumber: row.trackingNumbers, status: 'paid', qty: 1, totalPayout: v } });
    return prisma.orderBfmrLink.create({ data: { orderId: o.id, reservationId: r.id, trackingNumber: row.trackingNumbers, quantity: 1, value: v } });
  };
  await link('R-h-1', 1000); const acc = await link('R-h-2', 40);
  await w.pay('PAYH', [[o.id, 104000]]);
  const ret = await prisma.orderReturn.create({ data: { orderId: o.id, bfmrLinkId: acc.id, itemName: 'accessory', quantity: 1, status: 'received' } });
  const { recalcAfterReturnChange } = await import('./orderReturns.ts');
  await recalcAfterReturnChange(o.id);
  assert.deepEqual([(await get(o.id)).salePrice, (await get(o.id)).bgPaidAmount], [1000, 1000]);
  assert.equal(await applyBfmrRecordPrices({ userId: w.userId }), 0);
  // a cancelled return is no return
  await prisma.orderReturn.update({ where: { id: ret.id }, data: { status: 'cancelled' } });
  await prisma.order.update({ where: { id: o.id }, data: { salePrice: 1000, bgPaidAmount: 1000 } });
  assert.equal(await applyBfmrRecordPrices({ userId: w.userId }), 1);
  assert.equal((await get(o.id)).salePrice, 1040);
});

test('rebuilding the sale price from its links keeps the email amount', async () => {
  const w = await world('f');
  const o = await w.paid(1000);
  const row = await prisma.order.findUniqueOrThrow({ where: { id: o.id } });
  const r = await prisma.bfmrReservation.create({ data: { userId: w.userId, reserveId: 'R-f-1', bfmrOrderId: row.orderNumber, trackingNumber: row.trackingNumbers, status: 'paid', qty: 1, totalPayout: 1000 } });
  await prisma.orderBfmrLink.create({ data: { orderId: o.id, reservationId: r.id, trackingNumber: row.trackingNumbers, quantity: 1, value: 1000 } });
  const { recalcBfmrSalePrice } = await import('./bfmrSalePrice.ts');
  assert.equal(await recalcBfmrSalePrice(o.id), 1000, 'no email yet: the links decide');
  await w.pay('PAYF', [[o.id, 100730]]);
  assert.equal(await recalcBfmrSalePrice(o.id), 1007.3);
  assert.deepEqual([(await get(o.id)).salePrice, (await get(o.id)).bgPaidAmount], [1007.3, 1007.3]);
});
