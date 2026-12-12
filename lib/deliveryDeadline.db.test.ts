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
const { fillDeadlineFromLinks, refreshDeadline, backfillDeadlines } = await import('./deliveryDeadlineDb.ts');
const { loadAndMergeUserEditedFields } = await import('./orderFieldSync.ts');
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
const bigsky = (dealExpiration: Date | null, status = 'UNFULFILLED') =>
  prisma.bigSkyCommitment.create({ data: {
    userId: uid, commitmentId: `bs-${++seq}`, dealId: `d${seq}`, itemName: 'Widget', itemUpc: `${seq}`, dealPrice: 5,
    commitmentAmount: 2, fulfilled: 0, commitmentsRemaining: 2, status, dealExpiration,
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

test('a hand-typed deadline (saved from the form, so flagged) survives a link and an unlink through refreshDeadline', async () => {
  const o = await mk({ deliveryDeadline: day('2026-12-10'), userEditedFields: JSON.stringify(['deliveryDeadline']) });
  const c = await bgCommit(day('2026-12-20'));
  await prisma.orderCommitmentLink.create({ data: { orderId: o.id, commitmentId: c.id, quantity: 1 } });
  assert.equal(await refreshDeadline(o.id), false);
  assert.deepEqual((await get(o.id)).deliveryDeadline, day('2026-12-10'));
  await prisma.orderCommitmentLink.deleteMany({ where: { orderId: o.id } });
  assert.equal(await refreshDeadline(o.id), false);
  assert.deepEqual((await get(o.id)).deliveryDeadline, day('2026-12-10'));
});

test('a legacy row with a deadline and no flags (nothing says refresh set it) is unchanged by a link and an unlink', async () => {
  const o = await mk({ deliveryDeadline: day('2026-12-10') });
  assert.equal((await get(o.id)).deadlineFromLinks, false);
  const c = await bgCommit(day('2026-12-20'));
  const link = await prisma.orderCommitmentLink.create({ data: { orderId: o.id, commitmentId: c.id, quantity: 1 } });
  assert.equal(await refreshDeadline(o.id), false);
  assert.deepEqual((await get(o.id)).deliveryDeadline, day('2026-12-10'));
  await prisma.orderCommitmentLink.delete({ where: { id: link.id } });
  assert.equal(await refreshDeadline(o.id), false);
  assert.deepEqual((await get(o.id)).deliveryDeadline, day('2026-12-10'));
});

test('a deadline refresh set is cleared on unlink and moved to an earlier link; a typed one then stays', async () => {
  const o = await mk();
  const late = await bgCommit(day('2026-12-20'));
  await prisma.orderCommitmentLink.create({ data: { orderId: o.id, commitmentId: late.id, quantity: 1 } });
  assert.equal(await refreshDeadline(o.id), true);
  assert.deepEqual(await get(o.id).then(r => [r.deliveryDeadline, r.deadlineFromLinks]), [day('2026-12-20'), true]);
  // A later-added EARLIER link while the old one is still live: refresh moves the deadline to the soonest day.
  const early = await bgCommit(day('2026-12-12'));
  await prisma.orderCommitmentLink.create({ data: { orderId: o.id, commitmentId: early.id, quantity: 1 } });
  assert.equal(await refreshDeadline(o.id), true);
  assert.deepEqual(await get(o.id).then(r => [r.deliveryDeadline, r.deadlineFromLinks]), [day('2026-12-12'), true]);
  assert.equal(await refreshDeadline(o.id), false);
  // The Dec 12 link is unlinked: back to Dec 20.
  await prisma.orderCommitmentLink.deleteMany({ where: { orderId: o.id, commitmentId: early.id } });
  assert.equal(await refreshDeadline(o.id), true);
  assert.deepEqual((await get(o.id)).deliveryDeadline, day('2026-12-20'));
  await prisma.orderCommitmentLink.deleteMany({ where: { orderId: o.id } });
  assert.equal(await refreshDeadline(o.id), true);
  assert.deepEqual(await get(o.id).then(r => [r.deliveryDeadline, r.deadlineFromLinks]), [null, false]);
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

test('a link that is voided or replaced no longer gives its deadline: the order takes the new link\'s, or none', async () => {
  const o = await mk();
  const a = await bgCommit(day('2026-01-05'));
  const link = await prisma.orderCommitmentLink.create({ data: { orderId: o.id, commitmentId: a.id, quantity: 1 } });
  assert.equal(await refreshDeadline(o.id), true);
  assert.deepEqual((await get(o.id)).deliveryDeadline, day('2026-01-05'));
  // BG voids A and the order relinks to B.
  await prisma.buyingGroupCommitment.update({ where: { id: a.id }, data: { status: 'VOIDED' } });
  const b = await bgCommit(day('2026-01-20'));
  await prisma.orderCommitmentLink.create({ data: { orderId: o.id, commitmentId: b.id, quantity: 1 } });
  await refreshDeadline(o.id);
  assert.deepEqual((await get(o.id)).deliveryDeadline, day('2026-01-20'));
  // Unlinking the only live link clears it.
  await prisma.orderCommitmentLink.deleteMany({ where: { orderId: o.id } });
  await refreshDeadline(o.id);
  assert.equal((await get(o.id)).deliveryDeadline, null);
  assert.ok(link.id);
});

test('the matcher\'s void-and-relink path moves the deadline to the new commitment', async () => {
  const o = await mk({ itemDescription: 'Zephyr Lantern Brass', cost: 20 });
  const a = await bgCommit(day('2026-02-05'), { dealTitle: 'Zephyr Lantern Brass' });
  const now = Date.parse('2026-01-19T20:00:00Z');
  const first = await matchOrdersToCommitments(uid, [o.id], new Map(), now, new Map(), false);
  assert.equal(first.linked, 1, JSON.stringify(first.lines));
  assert.deepEqual((await get(o.id)).deliveryDeadline, day('2026-02-05'));
  await prisma.buyingGroupCommitment.update({ where: { id: a.id }, data: { status: 'VOIDED' } });
  await bgCommit(day('2026-02-20'), { dealTitle: 'Zephyr Lantern Brass' });
  await matchOrdersToCommitments(uid, [o.id], new Map(), now, new Map(), false);
  assert.deepEqual((await get(o.id)).deliveryDeadline, day('2026-02-20'));
});

test('a user-edited deadline survives a void, an unlink and a relink', async () => {
  const o = await mk({ deliveryDeadline: day('2026-03-30'), userEditedFields: JSON.stringify(['deliveryDeadline']) });
  const a = await bgCommit(day('2026-03-01'));
  await prisma.orderCommitmentLink.create({ data: { orderId: o.id, commitmentId: a.id, quantity: 1 } });
  assert.equal(await refreshDeadline(o.id), false);
  await prisma.buyingGroupCommitment.update({ where: { id: a.id }, data: { status: 'VOIDED' } });
  await refreshDeadline(o.id);
  await prisma.orderCommitmentLink.deleteMany({ where: { orderId: o.id } });
  await refreshDeadline(o.id);
  assert.deepEqual((await get(o.id)).deliveryDeadline, day('2026-03-30'));
});

test('a cancelled or returned BFMR reservation gives no deadline, in the fill and the refresh', async () => {
  const raw = (d: string) => JSON.stringify({ tracking_deadline: d });
  const o = await mk();
  const dead = await prisma.bfmrReservation.create({ data: { userId: uid, lineKey: `lk-${++seq}`, status: 'cancelled', qty: 1, raw: raw('04/02/2026 23:59:59') } });
  const live = await reservation(raw('04/09/2026 23:59:59'));
  await prisma.orderBfmrLink.create({ data: { orderId: o.id, reservationId: dead.id, quantity: 1 } });
  assert.equal(await fillDeadlineFromLinks(o.id), false);
  assert.equal((await get(o.id)).deliveryDeadline, null);
  await prisma.orderBfmrLink.create({ data: { orderId: o.id, reservationId: live.id, quantity: 1 } });
  assert.equal(await fillDeadlineFromLinks(o.id), true);
  assert.deepEqual((await get(o.id)).deliveryDeadline, day('2026-04-09'));
  // The live reservation goes terminal: the refresh drops its deadline.
  await prisma.bfmrReservation.update({ where: { id: live.id }, data: { status: 'returned' } });
  await refreshDeadline(o.id);
  assert.equal((await get(o.id)).deliveryDeadline, null);
});

test('a PATCH that changes deliveryDeadline records it in userEditedFields, and the backfill then leaves it alone', async () => {
  const o = await mk();
  // What PATCH /api/orders/:id writes: the patched keys merged into userEditedFields.
  const fields = await loadAndMergeUserEditedFields(prisma, o.id, uid, ['deliveryDeadline']);
  await prisma.order.update({ where: { id: o.id }, data: { deliveryDeadline: null, userEditedFields: fields } });
  assert.deepEqual(JSON.parse((await get(o.id)).userEditedFields ?? '[]'), ['deliveryDeadline']);
  const c = await bgCommit(day('2026-05-15'));
  await prisma.orderCommitmentLink.create({ data: { orderId: o.id, commitmentId: c.id, quantity: 1 } });
  await backfillDeadlines(uid);
  await fillDeadlineFromLinks(o.id);
  assert.equal((await get(o.id)).deliveryDeadline, null);
});

test('an expired BG commitment and a cancelled BigSky one give no deadline, in the fill and the refresh', async () => {
  const o = await mk();
  const dead = await bgCommit(day('2026-06-01'), { status: 'EXPIRED' });
  const deadBs = await bigsky(day('2026-06-02'), 'CANCELLED');
  await prisma.orderCommitmentLink.create({ data: { orderId: o.id, commitmentId: dead.id, quantity: 1 } });
  await prisma.orderBigSkyLink.create({ data: { orderId: o.id, commitmentId: deadBs.id, quantity: 1 } });
  assert.equal(await fillDeadlineFromLinks(o.id), false);
  assert.equal((await get(o.id)).deliveryDeadline, null);
  const live = await bgCommit(day('2026-06-10'));
  await prisma.orderCommitmentLink.create({ data: { orderId: o.id, commitmentId: live.id, quantity: 1 } });
  assert.equal(await fillDeadlineFromLinks(o.id), true);
  assert.deepEqual((await get(o.id)).deliveryDeadline, day('2026-06-10'));
  // The live one expires: the refresh drops it.
  await prisma.buyingGroupCommitment.update({ where: { id: live.id }, data: { status: 'EXPIRED' } });
  await refreshDeadline(o.id);
  assert.equal((await get(o.id)).deliveryDeadline, null);
});

test('the backfill skips orders an ignore rule hides', async () => {
  const o = await mk({ ignoredByRule: true });
  const c = await bgCommit(day('2026-07-01'));
  await prisma.orderCommitmentLink.create({ data: { orderId: o.id, commitmentId: c.id, quantity: 1 } });
  await backfillDeadlines(uid);
  assert.equal((await get(o.id)).deliveryDeadline, null);
});

test('refreshDeadline skips a row whose deliveryDeadline is user-edited, even when the flag is set after the read (guarded write)', async () => {
  const o = await mk({ deliveryDeadline: day('2026-08-10'), deadlineFromLinks: true, userEditedFields: JSON.stringify(['deliveryDeadline']) });
  const c = await bgCommit(day('2026-08-20'));
  await prisma.orderCommitmentLink.create({ data: { orderId: o.id, commitmentId: c.id, quantity: 1 } });
  assert.equal(await refreshDeadline(o.id), false);
  assert.deepEqual((await get(o.id)).deliveryDeadline, day('2026-08-10'));
  // Same row with a null userEditedFields still refreshes (the guard must not exclude NULL).
  const p = await mk({ deliveryDeadline: day('2026-08-10'), deadlineFromLinks: true });
  await prisma.orderCommitmentLink.create({ data: { orderId: p.id, commitmentId: c.id, quantity: 1 } });
  assert.equal(await refreshDeadline(p.id), true);
  assert.deepEqual((await get(p.id)).deliveryDeadline, day('2026-08-20'));
});

test('backfill moves a link-set deadline when the commitment expiry changes, and never a user-edited one', async () => {
  const c = await bgCommit(day('2026-09-10'));
  const linked = await mk();
  const typed = await mk({ deliveryDeadline: day('2026-09-10'), deadlineFromLinks: true, userEditedFields: JSON.stringify(['deliveryDeadline']) });
  for (const o of [linked, typed]) await prisma.orderCommitmentLink.create({ data: { orderId: o.id, commitmentId: c.id, quantity: 1 } });
  await backfillDeadlines(uid);
  assert.deepEqual((await get(linked.id)).deliveryDeadline, day('2026-09-10'));
  await prisma.buyingGroupCommitment.update({ where: { id: c.id }, data: { expiryDay: day('2026-09-25') } });
  await backfillDeadlines(uid);
  assert.deepEqual((await get(linked.id)).deliveryDeadline, day('2026-09-25'));
  assert.deepEqual((await get(typed.id)).deliveryDeadline, day('2026-09-10'));
});
