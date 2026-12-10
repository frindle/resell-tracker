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

// BFMR's my-tracker item for an order: paid on `day`, amount_paid in the raw JSON (null leaves it out), linked for `linkQty`.
// Each item in its own package unless `box` names one; `weight` is what it was worth as received (payout_price, 1 received).
async function paidRes(w: Awaited<ReturnType<typeof world>>, orderId: number, o: { amountPaid: number | null; totalPayout?: number; qty?: number; linkQty?: number; day?: string; box?: string; weight?: number; bfmrOrderId?: string }) {
  const row = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
  const day = o.day ?? '2026-10-19';
  const raw = JSON.stringify({ date_paid: `${day} 10:00:00`, ...(o.amountPaid != null ? { amount_paid: String(o.amountPaid) } : {}),
    ...(o.weight != null ? { payout_price: String(o.weight), qty_received: '1' } : {}) });
  const r = await prisma.bfmrReservation.create({ data: {
    userId: w.userId, reserveId: `R-${orderId}-${++n}`, bfmrOrderId: o.bfmrOrderId ?? row.orderNumber, trackingNumber: o.box ?? `${row.trackingNumbers}-${n}`,
    status: 'paid', qty: o.qty ?? 1, totalPayout: o.totalPayout ?? row.salePrice, datePaid: new Date(`${day}T17:00:00Z`), raw,
  } });
  await prisma.orderBfmrLink.create({ data: { orderId, reservationId: r.id, trackingNumber: r.trackingNumber, quantity: o.linkQty ?? o.qty ?? 1, value: o.totalPayout ?? row.salePrice } });
  return r.id;
}
const NOW_DAY = new Date().toISOString().slice(0, 10);
const OLD_DAY = new Date(Date.now() - 210 * 86400000).toISOString().slice(0, 10); // past the sync's 200-day window

test('with no email, the amount_paid on the reservations raises the order; the deposit then equals its orders', async () => {
  const w = await world('r');
  // Six orders paid as one batch; BFMR paid three of them a little more than the tracker shows.
  const prices = [882, 1176, 578, 264, 2346, 1164], paidCents = [88200, 117600, 58226, 26400, 236320, 117254];
  const os: { id: number }[] = [];
  for (const p of prices) os.push(await w.paid(p));
  for (let i = 0; i < os.length; i++) await paidRes(w, os[i].id, { amountPaid: paidCents[i] / 100, day: NOW_DAY });
  await w.pay(`bfmr-${NOW_DAY}`, os.map((o, i) => [o.id, paidCents[i]] as [number, number]));
  assert.equal(await applyBfmrRecordPrices({ userId: w.userId }), 3);
  let total = 0;
  for (const [i, o] of os.entries()) {
    const g = await get(o.id);
    assert.deepEqual([g.salePrice, g.bgPaidAmount, g.locked], [paidCents[i] / 100, paidCents[i] / 100, true]);
    total += Math.round(g.salePrice! * 100);
  }
  assert.equal(total, paidCents.reduce((a, c) => a + c, 0), 'sale prices add up to the deposit');
  assert.equal(await applyBfmrRecordPrices({ userId: w.userId }), 0, 'a second run changes nothing');
});

test('reservations: order-id scope, the cap, total_payout guesses, partial links and the email all hold', async () => {
  const w = await world('s');
  const scoped = await w.paid(1000), other = await w.paid(1000);
  const overCap = await w.paid(1000), payoutOnly = await w.paid(1000), partLinked = await w.paid(1000), withEmail = await w.paid(1000);
  const old = await w.paid(1000);
  await paidRes(w, scoped.id, { amountPaid: 1007.3, day: NOW_DAY });
  await paidRes(w, other.id, { amountPaid: 1007.3, day: NOW_DAY });
  await paidRes(w, overCap.id, { amountPaid: 1050.01, day: NOW_DAY });
  await paidRes(w, payoutOnly.id, { amountPaid: null, totalPayout: 1007.3, day: NOW_DAY });
  await paidRes(w, partLinked.id, { amountPaid: 1007.3, qty: 2, linkQty: 1, day: NOW_DAY });
  await paidRes(w, withEmail.id, { amountPaid: 1009, day: NOW_DAY });
  await paidRes(w, old.id, { amountPaid: 1007.3, day: '2020-01-02' });
  await w.pay('PAYS', [[withEmail.id, 100500]]);

  assert.equal(await applyBfmrRecordPrices({ orderIds: [scoped.id] }), 1);
  assert.equal((await get(scoped.id)).salePrice, 1007.3);
  assert.equal((await get(other.id)).salePrice, 1000, 'outside the scope');
  assert.equal(await applyBfmrRecordPrices({ userId: w.userId }), 2, 'other and withEmail');
  assert.equal((await get(other.id)).salePrice, 1007.3);
  assert.equal((await get(withEmail.id)).salePrice, 1005, 'the email wins over amount_paid');
  for (const o of [overCap, payoutOnly, partLinked, old]) assert.equal((await get(o.id)).salePrice, 1000);
  assert.equal(await applyBfmrRecordPrices({ userId: w.userId + 1000 }), 0, 'another user');
});

test('one package paying three orders: an order saved alone gets its share of the package, and the three add up to it', async () => {
  const w = await world('t');
  // BFMR paid one package 4118.00 and repeats that amount on each of its three items; the tracker has them at 4088.00.
  const prices = [578, 2346, 1164], to = [582.24, 2363.21, 1172.55];
  const os: { id: number }[] = [];
  for (const p of prices) os.push(await w.paid(p));
  for (const [i, o] of os.entries()) await paidRes(w, o.id, { amountPaid: 4118, totalPayout: prices[i], weight: prices[i], box: '1ZBOX-T', day: NOW_DAY });
  const { recalcBfmrSalePrice } = await import('./bfmrSalePrice.ts');
  assert.equal(await recalcBfmrSalePrice(os[2].id), 1172.55, 'saved alone: its share, not the whole package');
  assert.equal(await applyBfmrRecordPrices({ orderIds: [os[0].id] }), 1);
  assert.equal(await applyBfmrRecordPrices({ userId: w.userId }), 1, 'only the third is left');
  const got = await Promise.all(os.map(o => get(o.id)));
  assert.deepEqual(got.map(g => g.salePrice), to);
  assert.equal(got.reduce((a, g) => a + Math.round(g.salePrice! * 100), 0), 411800);
  assert.equal(await recalcBfmrSalePrice(os[1].id), 2363.21, 'saving again keeps the price');
});

test('one package splitting up for one order and down for another raises neither', async () => {
  const w = await world('u');
  const a = await w.paid(590), b = await w.paid(410);
  await paidRes(w, a.id, { amountPaid: 1000, weight: 600, box: '1ZBOX-U', day: NOW_DAY });
  await paidRes(w, b.id, { amountPaid: 1000, weight: 400, box: '1ZBOX-U', day: NOW_DAY });
  assert.equal(await applyBfmrRecordPrices({ userId: w.userId }), 0);
  assert.equal(await applyBfmrRecordPrices({ orderIds: [a.id] }), 0);
  assert.deepEqual([(await get(a.id)).salePrice, (await get(b.id)).salePrice], [590, 410]);
});

test('an order saved alone reads its reservations however old; a sync reads the last 200 days', async () => {
  const w = await world('v');
  const old = await w.paid(1000);
  await paidRes(w, old.id, { amountPaid: 1007.3, day: '2020-01-02' });
  assert.equal(await applyBfmrRecordPrices({ userId: w.userId }), 0);
  assert.equal(await applyBfmrRecordPrices({ orderIds: [old.id] }), 1);
  assert.equal((await get(old.id)).salePrice, 1007.3);
});

test('a reservation the sale price leaves out (another BFMR order) does not raise the order', async () => {
  const w = await world('x');
  const x = await w.paid(597);
  await paidRes(w, x.id, { amountPaid: 597 });
  // belongs to another BFMR order, linked only to x: recalcBfmrSalePrice drops it, so it is not x's money
  await paidRes(w, x.id, { amountPaid: 25, totalPayout: 25, bfmrOrderId: 'OTHER-ORDER-1' });
  assert.equal(await applyBfmrRecordPrices({ userId: w.userId }), 0);
  assert.equal(await applyBfmrRecordPrices({ orderIds: [x.id] }), 0);
  assert.equal((await get(x.id)).salePrice, 597);
  // the guard: a price that is not what its priced links give is not raised either
  const y = await w.paid(1000);
  await paidRes(w, y.id, { amountPaid: 1007.3, totalPayout: 990 });
  assert.equal(await applyBfmrRecordPrices({ userId: w.userId }), 0);
  assert.equal((await get(y.id)).salePrice, 1000);
});

test('an email after a package was raised from the reservations puts each order at its email amount, adding up to the payment', async () => {
  const w = await world('y');
  const prices = [578, 2346, 1164];
  const os: { id: number }[] = [];
  for (const p of prices) os.push(await w.paid(p));
  for (const [i, o] of os.entries()) await paidRes(w, o.id, { amountPaid: 4118, totalPayout: prices[i], weight: prices[i], box: '1ZBOX-Y', day: NOW_DAY });
  assert.equal(await applyBfmrRecordPrices({ userId: w.userId }), 3);
  assert.deepEqual((await Promise.all(os.map(o => get(o.id)))).map(g => g.salePrice), [582.24, 2363.21, 1172.55]);
  await w.pay('PAY-Y', [[os[0].id, 58226], [os[1].id, 236320], [os[2].id, 117254]]);
  assert.equal(await applyBfmrRecordPrices({ userId: w.userId }), 3);
  const got = await Promise.all(os.map(o => get(o.id)));
  assert.deepEqual(got.map(g => [g.salePrice, g.bgPaidAmount]), [[582.26, 582.26], [2363.2, 2363.2], [1172.54, 1172.54]]);
  assert.equal(got.reduce((a, g) => a + Math.round(g.salePrice! * 100), 0), 411800);
  assert.equal(await applyBfmrRecordPrices({ userId: w.userId }), 0, 'a second run changes nothing');
});

test('an email that does not cover the package: the orders without one split what is left, so the package adds up to its payment', async () => {
  const w = await world('z');
  const prices = [578, 2346, 1164];
  const os: { id: number }[] = [];
  for (const p of prices) os.push(await w.paid(p));
  for (const [i, o] of os.entries()) await paidRes(w, o.id, { amountPaid: 4118, totalPayout: prices[i], weight: prices[i], box: '1ZBOX-Z', day: NOW_DAY });
  assert.equal(await applyBfmrRecordPrices({ userId: w.userId }), 3);
  await w.pay('PAY-Z', [[os[0].id, 58226], [os[1].id, 236320]]); // the third order is not named
  assert.equal(await applyBfmrRecordPrices({ orderIds: [os[2].id] }), 1, 'saved alone it reads the same emails as a sync');
  assert.equal(await applyBfmrRecordPrices({ userId: w.userId }), 2);
  const got = (await Promise.all(os.map(o => get(o.id)))).map(g => g.salePrice);
  assert.deepEqual(got, [582.26, 2363.2, 1172.54]);
  assert.equal(got.reduce((a, g) => a + Math.round(g! * 100), 0), 411800);
  assert.equal(await applyBfmrRecordPrices({ userId: w.userId }), 0, 'a second run changes nothing');
});

test('an email that adds up to the package but pays one order less keeps that order at its price (the short payment stays visible)', async () => {
  const w = await world('s');
  const a = await w.paid(50), b = await w.paid(50);
  await paidRes(w, a.id, { amountPaid: 98, totalPayout: 50, weight: 50, box: '1ZBOX-S', day: NOW_DAY });
  await paidRes(w, b.id, { amountPaid: 98, totalPayout: 50, weight: 50, box: '1ZBOX-S', day: NOW_DAY });
  await w.pay('PAY-S', [[a.id, 4800], [b.id, 5000]]);
  assert.equal(await applyBfmrRecordPrices({ userId: w.userId }), 0);
  assert.equal(await applyBfmrRecordPrices({ orderIds: [a.id] }), 0);
  assert.deepEqual([(await get(a.id)).salePrice, (await get(b.id)).salePrice], [50, 50]);
});

test('an order with a second package: the first package email is not compared with its total; its reservations decide', async () => {
  const w = await world('p');
  const a = await w.paid(1000), b = await w.paid(100);
  await paidRes(w, a.id, { amountPaid: 700, totalPayout: 600, weight: 600, box: '1ZBOX-P1', day: NOW_DAY });
  await paidRes(w, b.id, { amountPaid: 700, totalPayout: 100, weight: 100, box: '1ZBOX-P1', day: NOW_DAY });
  await paidRes(w, a.id, { amountPaid: 420, totalPayout: 400, weight: 400, box: '1ZBOX-P2', day: NOW_DAY }); // BFMR paid 20.00 over; no email
  await w.pay('PAY-P', [[a.id, 63000], [b.id, 7000]]); // P1's emails: a 630.00, b 70.00 (sum 700.00)
  // read as a's total, 630.00 would not raise a; per package, a is paid 600.00 + 420.00 and goes to 1020.00 whichever way it is run
  assert.equal(await applyBfmrRecordPrices({ orderIds: [a.id] }), 1);
  assert.equal(await applyBfmrRecordPrices({ userId: w.userId }), 0);
  const [ga, gb] = [await get(a.id), await get(b.id)];
  assert.deepEqual([ga.salePrice, ga.bgPaidAmount, gb.salePrice, gb.bgPaidAmount], [1020, 1020, 100, 100]);
});

// One BFMR payment of 4118.00 split over three orders (shares 582.24 / 2363.21 / 1172.55), as in the tests above.
async function threeOrders(name: string, box: string) {
  const w = await world(name);
  const prices = [578, 2346, 1164];
  const os: { id: number }[] = [];
  for (const p of prices) os.push(await w.paid(p));
  for (const [i, o] of os.entries()) await paidRes(w, o.id, { amountPaid: 4118, totalPayout: prices[i], weight: prices[i], box, day: NOW_DAY });
  const tracking = async (id: number) => (await prisma.order.findUniqueOrThrow({ where: { id } })).trackingNumbers!;
  const sync = () => applyBfmrRecordPrices({ userId: w.userId });
  // The email names A and B only; recorded through recordRemittance, which runs only the email's orders.
  const emailRr = async (ref = 'PAY-RR') => recordRemittance(w.userId, { group: 'bfmr', ref, totalCents: 58226 + 236320, paidDay: '2026-10-19',
    lines: [{ tracking: await tracking(os[0].id), amountCents: 58226 }, { tracking: await tracking(os[1].id), amountCents: 236320 }] });
  const cents = async () => (await Promise.all(os.map(o => get(o.id)))).map(g => Math.round(g.salePrice! * 100));
  return { w, os, sync, emailRr, cents };
}

test('a package order raised earlier does not hold the others once an email lifts it above its share', async () => {
  const a = await threeOrders('h1', '1ZBOX-H1');
  await a.sync();
  await a.emailRr();
  await a.sync();
  assert.deepEqual(await a.cents(), [58226, 236320, 117254], 'sync, email by recordRemittance, sync');
  const b = await threeOrders('h2', '1ZBOX-H2');
  await b.emailRr();
  await b.sync();
  assert.deepEqual(await b.cents(), [58226, 236320, 117254], 'email before any raise, then sync');
});

test('an email below the order price puts a price raised earlier back to the pre-raise price', async () => {
  const t = await threeOrders('l', '1ZBOX-L');
  await t.sync();
  assert.deepEqual(await t.cents(), [58224, 236321, 117255]);
  await t.w.pay('PAY-L', [[t.os[0].id, 57700]]);
  await t.sync();
  const g = await get(t.os[0].id);
  assert.deepEqual([g.salePrice, g.bgPaidAmount], [578, 578], 'no valid new price: back to what it was before the raise');
  assert.equal(await t.sync(), 0, 'a second run changes nothing');
});

test('an unlinked item of a package does not pass its share to the order without an email', async () => {
  const w = await world('m');
  const a = await w.paid(600), b = await w.paid(400);
  await paidRes(w, a.id, { amountPaid: 1010, weight: 600, box: '1ZBOX-M', day: NOW_DAY });
  await paidRes(w, b.id, { amountPaid: 1010, weight: 400, box: '1ZBOX-M', day: NOW_DAY });
  // a third item of the same package, weighing 10.00, with no link to any order
  await prisma.bfmrReservation.create({ data: { userId: w.userId, reserveId: 'R-m-unlinked', bfmrOrderId: 'M-OTHER', trackingNumber: '1ZBOX-M', status: 'paid', qty: 1, totalPayout: 10,
    datePaid: new Date(`${NOW_DAY}T17:00:00Z`), raw: JSON.stringify({ date_paid: `${NOW_DAY} 10:00:00`, amount_paid: '1010', payout_price: '10', qty_received: '1' }) } });
  await w.pay('PAY-M', [[a.id, 60000]]);
  await applyBfmrRecordPrices({ userId: w.userId });
  assert.deepEqual([(await get(a.id)).salePrice, (await get(b.id)).salePrice], [600, 400]);
});

test('the result does not depend on the order of sync and email', async () => {
  const want = [58226, 236320, 117254];
  const flows: [string, (t: Awaited<ReturnType<typeof threeOrders>>) => Promise<void>, number[]][] = [
    ['sync only', async t => { await t.sync(); }, [58224, 236321, 117255]],
    ['sync, sync', async t => { await t.sync(); await t.sync(); }, [58224, 236321, 117255]],
    ['sync, email, sync', async t => { await t.sync(); await t.w.pay('P1', [[t.os[0].id, 58226], [t.os[1].id, 236320]]); await t.sync(); }, want],
    ['email, sync', async t => { await t.w.pay('P1', [[t.os[0].id, 58226], [t.os[1].id, 236320]]); await t.sync(); }, want],
    ['sync, recordRemittance, sync', async t => { await t.sync(); await t.emailRr(); await t.sync(); }, want],
    ['recordRemittance, sync, sync', async t => { await t.emailRr(); await t.sync(); await t.sync(); }, want],
    ['sync, recordRemittance, recordRemittance again', async t => { await t.sync(); await t.emailRr(); await t.emailRr(); }, want],
  ];
  // An email below A's price: A goes back to 578.00 and B and C split the package total minus that, so the three add up to 4118.00.
  const shortFlows: [string, (t: Awaited<ReturnType<typeof threeOrders>>) => Promise<void>][] = [
    ['short email: sync, email, sync', async t => { await t.sync(); await t.w.pay('PS', [[t.os[0].id, 57700]]); await t.sync(); }],
    ['short email: email, sync', async t => { await t.w.pay('PS', [[t.os[0].id, 57700]]); await t.sync(); }],
    ['short email: sync, email, sync, sync', async t => { await t.sync(); await t.w.pay('PS', [[t.os[0].id, 57700]]); await t.sync(); await t.sync(); }],
  ];
  for (const [i, [label, run]] of shortFlows.entries()) {
    const t = await threeOrders(`q${i}`, `1ZBOX-Q${i}`);
    await run(t);
    await t.sync();
    const got = await t.cents();
    assert.equal(got[0], 57800, `${label}: A is back at its pre-raise price`);
    assert.equal(got.reduce((a, c) => a + c, 0), 411800, `${label}: A+B+C is exactly 4118.00`);
  }
  for (const [i, [label, run, expected]] of flows.entries()) {
    const t = await threeOrders(`o${i}`, `1ZBOX-O${i}`);
    await run(t);
    await t.sync();
    const got = await t.cents();
    assert.deepEqual(got, expected, label);
    assert.equal(got.reduce((a, c) => a + c, 0), 411800, `${label}: the total stays 4118.00`);
  }
});

// ---- order scope must give what the full sync gives ----

type W = Awaited<ReturnType<typeof world>>;
const snap = async (ids: number[]) => new Map(await Promise.all(ids.map(async id => [id, await get(id)] as const)));
async function restore(before: Map<number, Awaited<ReturnType<typeof get>>>) {
  for (const [id, g] of before) await prisma.order.update({ where: { id }, data: { salePrice: g.salePrice, bgPaidAmount: g.bgPaidAmount } });
}
/** The price of each order after a full sync, and after a run scoped to that order alone (each from the same start). */
async function bothScopes(w: W, ids: number[]) {
  const before = await snap(ids);
  await applyBfmrRecordPrices({ userId: w.userId });
  const full = new Map([...await snap(ids)].map(([id, g]) => [id, g.salePrice] as const));
  const scoped = new Map<number, number | null>();
  for (const id of ids) {
    await restore(before);
    await applyBfmrRecordPrices({ orderIds: [id] });
    scoped.set(id, (await get(id)).salePrice);
  }
  await restore(before);
  return { full, scoped };
}

test('saving one order gives the price the sync gives, even with a sibling order in two packages', async () => {
  const w = await world('s1');
  const a = await w.paid(600), b = await w.paid(900);
  // Package P holds A (600) and B's first 400 and was paid 1020; B's other 500 is package Q, paid 510.
  await paidRes(w, a.id, { amountPaid: 1020, totalPayout: 600, weight: 600, day: NOW_DAY, box: '1ZBOX-S1-P' });
  await paidRes(w, b.id, { amountPaid: 1020, totalPayout: 400, weight: 400, day: NOW_DAY, box: '1ZBOX-S1-P' });
  await paidRes(w, b.id, { amountPaid: 510, totalPayout: 500, weight: 500, day: NOW_DAY, box: '1ZBOX-S1-Q' });
  const { full, scoped } = await bothScopes(w, [a.id, b.id]);
  assert.deepEqual([full.get(a.id), full.get(b.id)], [612, 918], 'the sync raises both');
  assert.deepEqual([scoped.get(a.id), scoped.get(b.id)], [612, 918], 'an order saved alone ends at the same price');
});

// A small seeded generator, so a failing layout can be replayed from its number.
function rng(seed: number) { let s = seed >>> 0 || 1; return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32; }

test('over generated layouts (multi-package siblings, shared boxes, missing amounts) an order saved alone equals the sync', async () => {
  for (let seed = 1; seed <= 40; seed++) {
    const r = rng(seed), pick = (n: number) => Math.floor(r() * n);
    const w = await world(`g${seed}`);
    const nOrders = 2 + pick(4), nBoxes = 1 + pick(4);
    // Each order has 1-3 reservations, each in one of the boxes; a box's payment is its items' total plus 0-3 percent.
    const items: { order: number; box: number; payout: number }[] = [];
    for (let o = 0; o < nOrders; o++) for (let k = 0, m = 1 + pick(3); k < m; k++) items.push({ order: o, box: pick(nBoxes), payout: 50 + pick(500) });
    const orders = [] as { id: number }[];
    for (let o = 0; o < nOrders; o++) orders.push(await w.paid(items.filter(i => i.order === o).reduce((a, i) => a + i.payout, 0)));
    // A package paid more than 200 days ago sits next to recent ones, so a sync's window cuts through orders.
    const boxOld = Array.from({ length: nBoxes }, () => pick(3) === 0);
    const boxPaid = Array.from({ length: nBoxes }, (_, b) => {
      const total = items.filter(i => i.box === b).reduce((a, i) => a + i.payout, 0);
      return Math.round(total * (100 + pick(4))) / 100;
    });
    for (const i of items) {
      // The same package may be written in another case or with spaces round it: it is one package.
      const v = pick(4), base = `1ZBOX-G${seed}-${i.box}`, box = v === 0 ? base.toLowerCase() : v === 1 ? ` ${base} ` : base;
      await paidRes(w, orders[i.order].id, { amountPaid: pick(8) === 0 ? null : boxPaid[i.box], totalPayout: i.payout, weight: i.payout, day: boxOld[i.box] ? OLD_DAY : NOW_DAY, box });
    }
    // Some orders have a payment email too (alone it reaches an order whose packages are all outside the window).
    const emailed = new Set<number>();
    for (let o = 0; o < nOrders; o++) if (pick(3) === 0) {
      const price = items.filter(i => i.order === o).reduce((a, i) => a + i.payout, 0);
      await w.pay(`PAYG${seed}-${o}`, [[orders[o].id, Math.round(price * (100 + pick(4)))]]);
      emailed.add(o);
    }
    // Some orders also have a row the payment-day recorder built (never an email): it must not widen what the sync touches.
    const recorded = new Set<number>();
    for (let o = 0; o < nOrders; o++) if (pick(3) === 0) {
      await w.pay(`bfmr-${new Date(Date.now() - (230 + o) * 86400000).toISOString().slice(0, 10)}`, [[orders[o].id, 100]]);
      recorded.add(o);
    }
    const ids = orders.map(o => o.id);
    const startPrice = new Map(await Promise.all(ids.map(async id => [id, (await get(id)).salePrice] as const)));
    const { full, scoped } = await bothScopes(w, ids);
    // The sync touches orders with a reservation paid inside its window or with an email; for those it must give the order scope's result.
    const touched = ids.filter((_, o) => emailed.has(o) || items.some(i => i.order === o && !boxOld[i.box]));
    assert.deepEqual(touched.map(id => [id, scoped.get(id)]), touched.map(id => [id, full.get(id)]), `layout ${seed}: order scope equals the sync`);
    // An order the sync does not reach (no email, every package outside the window) keeps its price, recorder row or not.
    // (an order is reached through its package too: a sibling in a package with a recent item pulls the whole connected set in)
    const comp = orders.map((_, o) => o);
    const root = (o: number): number => (comp[o] === o ? o : (comp[o] = root(comp[o])));
    const boxFirst = new Map<number, number>();
    for (const i of items) { if (boxFirst.has(i.box)) comp[root(i.order)] = root(boxFirst.get(i.box)!); else boxFirst.set(i.box, i.order); }
    const reached = new Set(orders.map((_, o) => o).filter(o => [...emailed].some(e => root(e) === root(o)) || items.some(i => root(i.order) === root(o) && !boxOld[i.box])).map(o => ids[o]));
    const untouched = ids.filter(id => !reached.has(id));
    assert.deepEqual(untouched.map(id => [id, full.get(id)]), untouched.map(id => [id, startPrice.get(id)]), `layout ${seed}: the sync leaves the orders it does not reach`);
  }
});

test('one order paid in two packages on different days, the older past the sync window: save and sync agree', async () => {
  const w = await world('old1');
  const o = await w.paid(1000);
  await paidRes(w, o.id, { amountPaid: 612, totalPayout: 600, weight: 600, day: OLD_DAY, box: '1ZBOX-OLD1-A' });
  await paidRes(w, o.id, { amountPaid: 408, totalPayout: 400, weight: 400, day: NOW_DAY, box: '1ZBOX-OLD1-B' });
  assert.equal(await applyBfmrRecordPrices({ orderIds: [o.id] }), 1);
  assert.equal((await get(o.id)).salePrice, 1020, 'save raises it');
  assert.equal(await applyBfmrRecordPrices({ userId: w.userId }), 0);
  assert.equal((await get(o.id)).salePrice, 1020, 'the sync keeps it');
  assert.equal(await applyBfmrRecordPrices({ orderIds: [o.id] }), 0);
  assert.equal((await get(o.id)).salePrice, 1020, 'saving again keeps it');
});

test('an email raises an order whose reservations have no amount_paid, one reservation or two', async () => {
  const w = await world('e1');
  const one = await w.paid(1000), two = await w.paid(1000), mixed = await w.paid(1000);
  await paidRes(w, one.id, { amountPaid: null, totalPayout: 1000, box: '1ZBOX-E1-1' });
  await paidRes(w, two.id, { amountPaid: null, totalPayout: 500, box: '1ZBOX-E1-2' });
  await paidRes(w, two.id, { amountPaid: null, totalPayout: 500, box: '1ZBOX-E1-2' });
  // One reservation with an amount_paid and one without: the other has no amount, so it is no second payment.
  // Main (email only, no reservations read) raised an emailed order whatever its reservations said, so this must raise too.
  await paidRes(w, mixed.id, { amountPaid: 500, totalPayout: 500, box: '1ZBOX-E1-3' });
  await paidRes(w, mixed.id, { amountPaid: null, totalPayout: 500, box: '1ZBOX-E1-4' });
  await w.pay('PAYE1', [[one.id, 100730], [two.id, 100730], [mixed.id, 100730]]);
  assert.equal(await applyBfmrRecordPrices({ userId: w.userId }), 3);
  for (const o of [one, two, mixed]) assert.equal((await get(o.id)).salePrice, 1007.3);
  assert.equal(await applyBfmrRecordPrices({ orderIds: [one.id, two.id, mixed.id] }), 0, 'a second run changes nothing');
});

test('an emailed order whose packages are all past the sync window: sync, save and sync give one price', async () => {
  const w = await world('old2');
  const o = await w.paid(1000);
  await paidRes(w, o.id, { amountPaid: 600, totalPayout: 600, weight: 600, day: OLD_DAY, box: '1ZBOX-OLD2-A' });
  await paidRes(w, o.id, { amountPaid: 400, totalPayout: 400, weight: 400, day: OLD_DAY, box: '1ZBOX-OLD2-B' });
  await w.pay('PAYOLD2', [[o.id, 101000]]);
  // Two payments, 600 + 400: the email (1010) is not compared with one package, so the reservations decide (1000).
  const seen: (number | null)[] = [];
  for (const run of [{ userId: w.userId }, { orderIds: [o.id] }, { userId: w.userId }, { orderIds: [o.id] }, { userId: w.userId }]) {
    await applyBfmrRecordPrices(run);
    seen.push((await get(o.id)).salePrice);
  }
  assert.deepEqual(seen, [1000, 1000, 1000, 1000, 1000]);
});

test('one package tracked as 1ZCASE and 1zcase is one package: save, sync and save agree', async () => {
  // A (600) and B (400) share one package paid 1020.10; B's item is written 1zcase, and its stored paid date is past the window
  // (its raw date_paid is not), so A's run can only reach it by the package.
  const layout = async (name: string, boxB: string) => {
    const w = await world(name);
    const a = await w.paid(600), b = await w.paid(400);
    await paidRes(w, a.id, { amountPaid: 1020.1, totalPayout: 600, weight: 600, day: NOW_DAY, box: '1ZCASE' });
    await paidRes(w, b.id, { amountPaid: 1020.1, totalPayout: 400, weight: 400, day: NOW_DAY, box: boxB });
    await prisma.bfmrReservation.updateMany({ where: { userId: w.userId, trackingNumber: boxB }, data: { datePaid: new Date(`${OLD_DAY}T17:00:00Z`) } });
    return { w, a, b };
  };
  const same = await layout('case0', '1ZCASE');
  const expected = (await bothScopes(same.w, [same.a.id, same.b.id])).scoped;
  for (const boxB of ['1zcase', ' 1ZCase ']) {
    const { w, a } = await layout(`case${boxB.length}`, boxB);
    const seen: (number | null)[] = [];
    for (const run of [{ orderIds: [a.id] }, { userId: w.userId }, { orderIds: [a.id] }]) {
      await applyBfmrRecordPrices(run);
      seen.push((await get(a.id)).salePrice);
    }
    assert.deepEqual(seen, [expected.get(same.a.id), expected.get(same.a.id), expected.get(same.a.id)], `box written as '${boxB}'`);
  }
});

// ---- the stored payment days are not the sale-price run's business ----

test('a stored BFMR payment day older than the window is not rebuilt from part of its reservations', async () => {
  const { recordBfmrPaymentGroups } = await import('./bfmrPaymentGroups.ts');
  const w = await world('day1');
  const o = await w.paid(1000), x = await w.paid(500);
  await paidRes(w, o.id, { amountPaid: 612, totalPayout: 600, weight: 600, day: OLD_DAY, box: '1ZBOX-DAY1-A' });
  await paidRes(w, o.id, { amountPaid: 408, totalPayout: 400, weight: 400, day: NOW_DAY, box: '1ZBOX-DAY1-B' });
  await paidRes(w, x.id, { amountPaid: 500, totalPayout: 500, weight: 500, day: OLD_DAY, box: '1ZBOX-DAY1-C' });
  await w.pay(`bfmr-${OLD_DAY}`, [[o.id, 61200], [x.id, 50000]]);
  const stored = async () => (await prisma.groupPayment.findMany({ where: { userId: w.userId, externalRef: `bfmr-${OLD_DAY}` }, include: { orders: true } }))
    .map(p => ({ amountCents: p.amountCents, orders: p.orders.map(r => [r.orderId, r.amountCents]).sort() }));
  const before = await stored();
  assert.equal(before[0].amountCents, 111200);
  await applyBfmrRecordPrices({ userId: w.userId });
  await recordBfmrPaymentGroups(w.userId);
  assert.deepEqual(await stored(), before, 'after a full sync');
  await applyBfmrRecordPrices({ orderIds: [o.id] });
  await recordBfmrPaymentGroups(w.userId);
  assert.deepEqual(await stored(), before, 'after an order save');
});

test('a payment day inside the window is recorded from its reservations', async () => {
  const { recordBfmrPaymentGroups } = await import('./bfmrPaymentGroups.ts');
  const w = await world('day2');
  const a = await w.paid(1000), b = await w.paid(500);
  await paidRes(w, a.id, { amountPaid: 1010, totalPayout: 1000, weight: 1000, day: NOW_DAY, box: '1ZBOX-DAY2-A' });
  await paidRes(w, b.id, { amountPaid: 505, totalPayout: 500, weight: 500, day: NOW_DAY, box: '1ZBOX-DAY2-B' });
  await recordBfmrPaymentGroups(w.userId);
  const p = await prisma.groupPayment.findFirstOrThrow({ where: { userId: w.userId, externalRef: `bfmr-${NOW_DAY}` }, include: { orders: true } });
  assert.equal(p.amountCents, 151500);
  assert.deepEqual(p.orders.map(r => [r.orderId, r.amountCents]).sort(), [[a.id, 101000], [b.id, 50500]].sort());
});

// ---- a payment day the recorder built from reservations is not an email ----

/** Runs fn and returns every BfmrReservation row the reads inside it returned, by id (the rows the run loaded). */
async function loadedReservations(fn: () => Promise<unknown>): Promise<{ ids: Set<number>; queries: number }> {
  const model = prisma.bfmrReservation as unknown as { findMany: (a: unknown) => Promise<{ id: number }[]> };
  const orig = model.findMany;
  const ids = new Set<number>(); let queries = 0;
  model.findMany = async (a: unknown) => { queries++; const rows = await orig.call(model, a); if ((a as { select?: { raw?: boolean } }).select?.raw) rows.forEach(r => ids.add(r.id)); return rows; };
  try { await fn(); } finally { model.findMany = orig; }
  return { ids, queries };
}

test('a stored bfmr-DAY row built by the recorder does not make the sync reprice an old order', async () => {
  const w = await world('rec1');
  const o = await w.paid(1000);
  await paidRes(w, o.id, { amountPaid: 1007.3, totalPayout: 1000, weight: 1000, day: OLD_DAY, box: '1ZBOX-REC1-A' });
  await w.pay(`bfmr-${OLD_DAY}`, [[o.id, 100730]]);
  assert.equal(await applyBfmrRecordPrices({ userId: w.userId }), 0);
  assert.equal((await get(o.id)).salePrice, 1000, 'the full sync leaves it alone');
  assert.equal(await applyBfmrRecordPrices({ userId: w.userId }), 0);
  assert.equal((await get(o.id)).salePrice, 1000, 'and again');
});

test('a recorder-built row for an order outside the window: the sync never loads or touches that order', async () => {
  const w = await world('rec2');
  const old = await w.paid(1000), recent = await w.paid(500);
  const oldRes = await paidRes(w, old.id, { amountPaid: 1007.3, totalPayout: 1000, weight: 1000, day: OLD_DAY, box: '1ZBOX-REC2-A' });
  await paidRes(w, recent.id, { amountPaid: 505, totalPayout: 500, weight: 500, day: NOW_DAY, box: '1ZBOX-REC2-B' });
  await w.pay(`bfmr-${OLD_DAY}`, [[old.id, 100730]]);
  const { ids } = await loadedReservations(() => applyBfmrRecordPrices({ userId: w.userId }));
  assert.equal(ids.has(oldRes), false, 'the old order\'s reservation is not loaded');
  assert.equal((await get(old.id)).salePrice, 1000);
  assert.equal((await get(recent.id)).salePrice, 505, 'the order inside the window is still raised');
});

test('a shared package across two orders is stored and offered exactly as main splits it', async () => {
  const { recordBfmrPaymentGroups } = await import('./bfmrPaymentGroups.ts');
  const w = await world('split1');
  const a = await w.paid(100), b = await w.paid(150);
  // Main weighs per item (weight, else total_payout, else quantity): 100 (weight) against 150 (total_payout) gives 160.00 / 240.00.
  // Weighing the package on one basis would give 100.00 / 300.00.
  await paidRes(w, a.id, { amountPaid: 400, totalPayout: 50, weight: 100, day: NOW_DAY, box: '1ZBOX-SPLIT1' });
  await paidRes(w, b.id, { amountPaid: 400, totalPayout: 150, day: NOW_DAY, box: '1ZBOX-SPLIT1' });
  await recordBfmrPaymentGroups(w.userId);
  const p = await prisma.groupPayment.findFirstOrThrow({ where: { userId: w.userId, externalRef: `bfmr-${NOW_DAY}` }, include: { orders: true } });
  assert.deepEqual(p.orders.map(r => [r.orderId, r.amountCents]).sort(), [[a.id, 16000], [b.id, 24000]].sort());
});

// Mixed-weight shared package: only some items carry payout_price, so the exact (sale-price) weighing falls to total_payout for the
// whole package, while main's per-item weighing mixes payout_price and total_payout. Pins that the sale-price path stays exact.
test('a mixed-weight shared package is priced on one basis (exact), not as main splits it', async () => {
  const { loadBfmrPaidRes } = await import('./bfmrPaidRes.ts');
  const { bfmrBatches } = await import('./groupPaymentDay.ts');
  const w = await world('mix1');
  const a = await w.paid(800), b = await w.paid(1050);
  await paidRes(w, a.id, { amountPaid: 1900, totalPayout: 800, weight: 1000, day: NOW_DAY, box: '1ZBOX-MIX1' });
  await paidRes(w, b.id, { amountPaid: 1900, totalPayout: 1050, day: NOW_DAY, box: '1ZBOX-MIX1' });
  const rs = await loadBfmrPaidRes(w.userId);
  const exact = bfmrBatches(rs, true).paidByOrder, main = bfmrBatches(rs).paidByOrder;
  assert.deepEqual([exact.get(a.id), exact.get(b.id)], [82162, 107838]);
  assert.deepEqual([main.get(a.id), main.get(b.id)], [92682, 97318], "main's split of the same package");
  assert.equal(await applyBfmrRecordPrices({ userId: w.userId }), 2);
  assert.deepEqual([(await get(a.id)).salePrice, (await get(b.id)).salePrice], [821.62, 1078.38]);
  assert.equal(await applyBfmrRecordPrices({ userId: w.userId }), 0, 'a second run changes nothing');
});

test('a mixed-weight shared package with an email and an unlinked item: the orders without one split what is left on the exact basis', async () => {
  const w = await world('mix2');
  const a = await w.paid(800), b = await w.paid(1050), c = await w.paid(600);
  await paidRes(w, a.id, { amountPaid: 3000, totalPayout: 800, weight: 1000, day: NOW_DAY, box: '1ZBOX-MIX2' });
  await paidRes(w, b.id, { amountPaid: 3000, totalPayout: 1050, day: NOW_DAY, box: '1ZBOX-MIX2' });
  await paidRes(w, c.id, { amountPaid: 3000, totalPayout: 600, day: NOW_DAY, box: '1ZBOX-MIX2' });
  // a fourth item of the package, linked to no order: its share is not an order's, and what it weighs depends on the basis
  await prisma.bfmrReservation.create({ data: { userId: w.userId, reserveId: 'R-mix2-unlinked', bfmrOrderId: 'MIX2-OTHER', trackingNumber: '1ZBOX-MIX2', status: 'paid', qty: 1, totalPayout: 500,
    datePaid: new Date(`${NOW_DAY}T17:00:00Z`), raw: JSON.stringify({ date_paid: `${NOW_DAY} 10:00:00`, amount_paid: '3000' }) } });
  await w.pay('PAY-MIX2', [[c.id, 61500]]);
  assert.equal(await applyBfmrRecordPrices({ userId: w.userId }), 3);
  const got = (await Promise.all([a, b, c].map(o => get(o.id)))).map(g => g.salePrice);
  assert.deepEqual(got, [811.45, 1065.05, 615]);
  assert.equal(await applyBfmrRecordPrices({ userId: w.userId }), 0, 'a second run changes nothing');
});
