// DB-level tests of the BigSky tracking auto-link against a real SQLite file. Run with
// `npm run test:bigsky-track-link-db` (needs `prisma generate`). Made-up data only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'bigsky-track-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma } = await import('./db.ts');
const { linkBigSkyByTracking } = await import('./bigskyTrackingLinkRun.ts');

let userId = 0;
let seq = 0;
before(async () => { userId = (await prisma.user.create({ data: { name: 'bigsky-track-test' } })).id; });
after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

const tn = () => `1ZTEST${String(++seq).padStart(10, '0')}`;

async function commitment(tracking: string[], over: Record<string, unknown> = {}, qty = 2) {
  const n = ++seq;
  return prisma.bigSkyCommitment.create({
    data: {
      userId, commitmentId: `bs-${n}`, dealId: `deal-${n}`, itemName: 'Test Widget', itemUpc: `99900000${String(n).padStart(4, '0')}`,
      dealPrice: 50, commitmentAmount: 4, fulfilled: 2, commitmentsRemaining: 2, status: 'UNFULFILLED',
      fulfillments: JSON.stringify([{ id: `f${n}`, quantity: qty, date: '2026-11-01T00:00:00.000Z', scanId: `s${n}`, trackingNumbers: tracking }]),
      ...over,
    },
  });
}
const order = (trackingNumbers: string, over: Record<string, unknown> = {}) =>
  prisma.order.create({ data: { userId, platform: 'Test', orderDate: new Date('2026-10-30'), cost: 100, trackingNumbers, ...over } });
const links = (orderId: number) => prisma.orderBigSkyLink.findMany({ where: { orderId } });

test('links the one order carrying the scanned tracking, reprices it, and a re-run adds nothing', async () => {
  const t = tn();
  const c = await commitment([t]);
  const o = await order(t);
  const r = await linkBigSkyByTracking(userId);
  assert.equal(r.linked, 1);
  const l = await links(o.id);
  assert.deepEqual(l.map(x => [x.commitmentId, x.quantity]), [[c.id, 2]]);
  assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).salePrice, 100);
  assert.equal((await linkBigSkyByTracking(userId)).linked, 0);
  assert.equal((await links(o.id)).length, 1);
});

test('locked, cancelled and already-linked orders and dismissed commitments are left alone', async () => {
  const tl = tn(), tc = tn(), tk = tn(), td = tn();
  await commitment([tl]); await commitment([tc]); await commitment([td], { autoLinkDismissedAt: new Date() });
  const other = await commitment([tn()]);
  const locked = await order(tl, { locked: true });
  const cancelled = await order(tc, { cancelled: true });
  const dismissed = await order(td);
  const linkedC = await commitment([tk]);
  const linked = await order(tk);
  await prisma.orderBigSkyLink.create({ data: { orderId: linked.id, commitmentId: other.id, quantity: 1 } });
  await linkBigSkyByTracking(userId);
  for (const o of [locked, cancelled, dismissed]) assert.equal((await links(o.id)).length, 0);
  assert.deepEqual((await links(linked.id)).map(x => x.commitmentId), [other.id]);
  assert.equal(await prisma.orderBigSkyLink.count({ where: { commitmentId: linkedC.id } }), 0);
});

test('two orders with the same tracking are flagged and neither is linked', async () => {
  const t = tn();
  const c = await commitment([t]);
  const a = await order(t), b = await order(t);
  const r = await linkBigSkyByTracking(userId);
  assert.ok(r.unplaced >= 2);
  assert.equal(await prisma.orderBigSkyLink.count({ where: { commitmentId: c.id } }), 0);
  assert.equal((await links(a.id)).length + (await links(b.id)).length, 0);
});

test('a link that would pass commitmentAmount is flagged, not clamped', async () => {
  const t = tn();
  const c = await commitment([t], { commitmentAmount: 3 }, 2);
  const holder = await order(tn());
  await prisma.orderBigSkyLink.create({ data: { orderId: holder.id, commitmentId: c.id, quantity: 2 } });
  const o = await order(t);
  const r = await linkBigSkyByTracking(userId);
  assert.ok(r.unplaced >= 1);
  assert.equal((await links(o.id)).length, 0);
});

test('one box scanned for two commitments links both, and a re-run adds nothing', async () => {
  userId = (await prisma.user.create({ data: { name: `bigsky-track-${++seq}` } })).id;
  const t = tn();
  const a = await commitment([t], {}, 1), b = await commitment([t], {}, 2);
  const o = await order(t);
  const r = await linkBigSkyByTracking(userId);
  assert.equal(r.linked, 2);
  assert.equal(r.unplaced, 0);
  assert.deepEqual((await links(o.id)).map(x => [x.commitmentId, x.quantity]).sort(), [[a.id, 1], [b.id, 2]].sort());
  assert.equal((await linkBigSkyByTracking(userId)).linked, 0);
  assert.equal((await links(o.id)).length, 2);
});

test('a second scan of the order\'s other tracking raises the link; past the cap it is flagged', async () => {
  userId = (await prisma.user.create({ data: { name: `bigsky-track-${++seq}` } })).id;
  const t1 = tn(), t2 = tn();
  const ful = (id: string, t: string) => ({ id, quantity: 1, date: '2026-11-01T00:00:00.000Z', scanId: id, trackingNumbers: [t] });
  const c = await commitment([t1], { fulfillments: JSON.stringify([ful('a', t1)]) }, 1);
  const o = await order(`${t1},${t2}`);
  assert.equal((await linkBigSkyByTracking(userId)).linked, 1);
  assert.deepEqual((await links(o.id)).map(x => x.quantity), [1]);
  await prisma.bigSkyCommitment.update({ where: { id: c.id }, data: { fulfillments: JSON.stringify([ful('a', t1), ful('b', t2)]) } });
  assert.equal((await linkBigSkyByTracking(userId)).linked, 1);
  assert.deepEqual((await links(o.id)).map(x => x.quantity), [2]);
  assert.equal((await linkBigSkyByTracking(userId)).linked, 0);
  // Over the cap: another order's units fill the commitment, so the raise is refused and counted.
  const t3 = tn(), t4 = tn();
  const c2 = await commitment([t3], { commitmentAmount: 1, fulfillments: JSON.stringify([ful('c', t3)]) }, 1);
  const o2 = await order(`${t3},${t4}`);
  await linkBigSkyByTracking(userId);
  await prisma.bigSkyCommitment.update({ where: { id: c2.id }, data: { fulfillments: JSON.stringify([ful('c', t3), ful('d', t4)]) } });
  const r = await linkBigSkyByTracking(userId);
  assert.equal(r.linked, 0);
  assert.equal(r.unplaced, 1);
  assert.deepEqual((await links(o2.id)).map(x => x.quantity), [1]);
});

const ful2 = (id: string, t: string, quantity = 1) => ({ id, quantity, date: '2026-11-01T00:00:00.000Z', scanId: id, trackingNumbers: [t] });

test('a later scan filling a second commitment links it though the order already holds a link from an earlier run', async () => {
  userId = (await prisma.user.create({ data: { name: `bigsky-track-${++seq}` } })).id;
  const t1 = tn(), t2 = tn();
  const c = await commitment([t1], { fulfillments: JSON.stringify([ful2('a', t1)]) }, 1);
  const o = await order(`${t1},${t2}`);
  assert.equal((await linkBigSkyByTracking(userId)).linked, 1);
  const d = await commitment([t2], { fulfillments: JSON.stringify([ful2('b', t2)]) }, 1);
  const r = await linkBigSkyByTracking(userId);
  assert.equal(r.linked, 1);
  assert.deepEqual((await links(o.id)).map(x => [x.commitmentId, x.quantity]).sort(), [[c.id, 1], [d.id, 1]].sort());
  assert.equal((await linkBigSkyByTracking(userId)).linked, 0);
});

test('raising one commitment\'s link works while the order also holds a settled link to another', async () => {
  userId = (await prisma.user.create({ data: { name: `bigsky-track-${++seq}` } })).id;
  const t1 = tn(), t2 = tn();
  const c = await commitment([t1], { fulfillments: JSON.stringify([ful2('a', t1)]) }, 1);
  const d = await commitment([t2], { fulfillments: JSON.stringify([ful2('b', t2)]) }, 1);
  const o = await order(`${t1},${t2}`);
  assert.equal((await linkBigSkyByTracking(userId)).linked, 2);
  await prisma.bigSkyCommitment.update({ where: { id: c.id }, data: { fulfillments: JSON.stringify([ful2('a', t1), ful2('c', t2)]) } });
  assert.equal((await linkBigSkyByTracking(userId)).linked, 1);
  assert.deepEqual((await links(o.id)).map(x => [x.commitmentId, x.quantity]).sort(), [[c.id, 2], [d.id, 1]].sort());
});

test('a quantity a person lowered, or a partial cancel lowered, is not raised again', async () => {
  userId = (await prisma.user.create({ data: { name: `bigsky-track-${++seq}` } })).id;
  const t = tn();
  const c = await commitment([t], {}, 2);
  const o = await order(t);
  assert.equal((await linkBigSkyByTracking(userId)).linked, 1);
  const l = (await links(o.id))[0];
  assert.equal(l.autoLinked, true);
  // What the order-links route and the partial cancel write: the smaller quantity, no longer an auto link.
  await prisma.orderBigSkyLink.update({ where: { id: l.id }, data: { quantity: 1, autoLinked: false } });
  assert.equal((await linkBigSkyByTracking(userId)).linked, 0);
  assert.deepEqual((await links(o.id)).map(x => x.quantity), [1]);
  assert.equal(c.id, l.commitmentId);
});

test('a link made before the marker existed is never raised', async () => {
  userId = (await prisma.user.create({ data: { name: `bigsky-track-${++seq}` } })).id;
  const t = tn();
  const c = await commitment([t], {}, 2);
  const o = await order(t);
  await prisma.orderBigSkyLink.create({ data: { orderId: o.id, commitmentId: c.id, quantity: 1 } });
  assert.equal((await linkBigSkyByTracking(userId)).linked, 0);
  assert.deepEqual((await links(o.id)).map(x => x.quantity), [1]);
});

test('dryRun returns the planned links and writes nothing', async () => {
  userId = (await prisma.user.create({ data: { name: `bigsky-track-${++seq}` } })).id;
  const t = tn();
  const c = await commitment([t], {}, 2);
  const o = await order(t);
  const r = await linkBigSkyByTracking(userId, { dryRun: true });
  assert.equal(r.linked, 0);
  assert.deepEqual(r.planned?.map(p => [p.orderId, p.commitmentId, p.quantity]), [[o.id, c.id, 2]]);
  assert.equal((await links(o.id)).length, 0);
  assert.equal((await linkBigSkyByTracking(userId)).linked, 1);
});

test('an order far older than every open commitment is not looked at', async () => {
  userId = (await prisma.user.create({ data: { name: `bigsky-track-${++seq}` } })).id;
  const t = tn();
  await commitment([t], {}, 2);
  const o = await order(t, { orderDate: new Date('2025-01-01') });
  assert.equal((await linkBigSkyByTracking(userId)).linked, 0);
  assert.equal((await links(o.id)).length, 0);
});
