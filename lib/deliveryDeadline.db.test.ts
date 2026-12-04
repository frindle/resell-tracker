// DB-level test of the ship-by deadline fill against a real SQLite file: the auto-matcher's link path, the manual
// helper, the earliest-wins rule, the never-overwrite rule and the backfill. Run with `npm run test:deadline-db`.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'deadline-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma } = await import('./db.ts');
const { matchOrdersToCommitments } = await import('./commitmentMatchRun.ts');
const { fillDeadlineFromLinks, backfillDeadlines } = await import('./deliveryDeadlineDb.ts');
const { stillOwesShipmentWhere } = await import('./deliveryDeadline.ts');

const day = (s: string) => new Date(`${s}T00:00:00Z`);
let uid = 0, seq = 0;
const mk = (extra: Record<string, unknown> = {}) =>
  prisma.order.create({ data: { userId: uid, platform: 'Amazon', orderNumber: `T-${++seq}`, orderDate: day('2026-11-10'), cost: 10, ...extra } });
const get = (id: number) => prisma.order.findUniqueOrThrow({ where: { id } });
const bgCommit = (expiryDay: Date | null, extra: Record<string, unknown> = {}) =>
  prisma.buyingGroupCommitment.create({ data: {
    userId: uid, commitmentId: `CM-${++seq}`, dealId: `DL-${seq}`, dealTitle: 'Acme Kettle Steel', count: 3, fulfilled: 0,
    price: 20, total: 60, status: 'ACTIVE', expiryDay, createdDt: day('2026-11-01'), ...extra,
  } });
const bigsky = (dealExpiration: Date | null) =>
  prisma.bigSkyCommitment.create({ data: {
    userId: uid, commitmentId: `bs-${++seq}`, dealId: `d${seq}`, itemName: 'Widget', itemUpc: `${seq}`, dealPrice: 5,
    commitmentAmount: 2, fulfilled: 0, commitmentsRemaining: 2, status: 'UNFULFILLED', dealExpiration,
  } });
const reservation = (raw: string | null) =>
  prisma.bfmrReservation.create({ data: { userId: uid, lineKey: `lk-${++seq}`, status: 'reserved', qty: 1, raw } });

before(async () => { uid = (await prisma.user.create({ data: { name: 'deadline-test' } })).id; });
after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

test('the auto-matcher fills the blank deadline from the BG commitment it links', async () => {
  const o = await mk({ itemDescription: 'Acme Kettle Steel', cost: 20 });
  const c = await bgCommit(day('2026-12-13'));
  const r = await matchOrdersToCommitments(uid, [o.id], new Map(), Date.parse('2026-11-19T20:00:00Z'), new Map(), false);
  assert.equal(r.linked, 1, JSON.stringify(r.lines));
  assert.equal(await prisma.orderCommitmentLink.count({ where: { orderId: o.id, commitmentId: c.id } }), 1);
  assert.deepEqual((await get(o.id)).deliveryDeadline, day('2026-12-13'));
});

test('a hand-set deadline is never overwritten', async () => {
  const o = await mk({ deliveryDeadline: day('2026-12-30') });
  const c = await bgCommit(day('2026-12-01'));
  await prisma.orderCommitmentLink.create({ data: { orderId: o.id, commitmentId: c.id, quantity: 1 } });
  assert.equal(await fillDeadlineFromLinks(o.id), false);
  assert.deepEqual((await get(o.id)).deliveryDeadline, day('2026-12-30'));
});

test('several links across groups: the earliest deadline is stored; BFMR reads tracking_deadline', async () => {
  const o = await mk();
  const c = await bgCommit(day('2026-12-13'));
  const b = await bigsky(day('2026-12-20'));
  const r = await reservation(JSON.stringify({ tracking_deadline: '12/09/2026 23:59:59', order_deadline: 1765600000 }));
  await prisma.orderCommitmentLink.create({ data: { orderId: o.id, commitmentId: c.id, quantity: 1 } });
  await prisma.orderBigSkyLink.create({ data: { orderId: o.id, commitmentId: b.id, quantity: 1 } });
  await prisma.orderBfmrLink.create({ data: { orderId: o.id, reservationId: r.id, quantity: 1 } });
  assert.equal(await fillDeadlineFromLinks(o.id), true);
  assert.deepEqual((await get(o.id)).deliveryDeadline, day('2026-12-09'));
});

test('backfill fills open linked orders only, and a second run changes nothing', async () => {
  const c = await bgCommit(day('2026-12-15'));
  const open = await mk();
  const shipped = await mk({ trackingNumbers: '1Z0000000000000000' });
  const cancelled = await mk({ cancelled: true });
  const unlinked = await mk();
  for (const o of [open, shipped, cancelled]) await prisma.orderCommitmentLink.create({ data: { orderId: o.id, commitmentId: c.id, quantity: 1 } });
  assert.equal(await backfillDeadlines(uid), 1);
  assert.deepEqual((await get(open.id)).deliveryDeadline, day('2026-12-15'));
  for (const o of [shipped, cancelled, unlinked]) assert.equal((await get(o.id)).deliveryDeadline, null);
  assert.equal(await backfillDeadlines(uid), 0);
});

test('backfill and the reminder / digest filter skip orders that are lost, credited, processed, part-paid or BFMR link-tracked', async () => {
  // A user of their own, so the counts here do not depend on the other tests' rows.
  const u = (await prisma.user.create({ data: { name: 'deadline-done-test' } })).id;
  const c = await prisma.buyingGroupCommitment.create({ data: {
    userId: u, commitmentId: `CM-${++seq}`, dealId: `DL-${seq}`, dealTitle: 'Acme Kettle Steel', count: 3, fulfilled: 0,
    price: 20, total: 60, status: 'ACTIVE', expiryDay: day('2026-12-15'), createdDt: day('2026-11-01'),
  } });
  const mkU = (extra: Record<string, unknown> = {}) =>
    prisma.order.create({ data: { userId: u, platform: 'Amazon', orderNumber: `D-${++seq}`, orderDate: day('2026-11-10'), cost: 10, ...extra } });
  const open = await mkU();
  const done = {
    lost: await mkU({ lost: true }),
    credited: await mkU({ bgCredited: true }),
    processed: await mkU({ bfmrStatus: 'processed' }),
    partPaid: await mkU({ bgPaidAmount: 5, bgExpectedPayout: 20 }),
    synced: await mkU({ salePriceSynced: true }),
  };
  const linkTracked = await mkU();
  const res = await prisma.bfmrReservation.create({ data: { userId: u, lineKey: `lk-${++seq}`, status: 'reserved', qty: 1, raw: null } });
  await prisma.orderBfmrLink.create({ data: { orderId: linkTracked.id, reservationId: res.id, quantity: 1, trackingNumber: '1Z0000000000000001' } });
  const all = [open, ...Object.values(done), linkTracked];
  for (const o of all) await prisma.orderCommitmentLink.create({ data: { orderId: o.id, commitmentId: c.id, quantity: 1 } });

  assert.equal(await backfillDeadlines(u), 1);
  assert.deepEqual((await get(open.id)).deliveryDeadline, day('2026-12-15'));
  for (const o of [...Object.values(done), linkTracked]) assert.equal((await get(o.id)).deliveryDeadline, null);

  // The reminder and digest filter: the same states with a deadline set are not "still owes a shipment".
  await prisma.order.updateMany({ where: { userId: u }, data: { deliveryDeadline: day('2026-11-01') } });
  const waiting = await prisma.order.findMany({ where: { userId: u, deliveryDeadline: { not: null }, ...stillOwesShipmentWhere() }, select: { id: true } });
  assert.deepEqual(waiting.map(o => o.id), [open.id]);
});
