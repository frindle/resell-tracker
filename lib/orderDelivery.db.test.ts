// DB-level test: a merchant delivered email for an order with no tracking number (a cancelled order) is kept as
// delivery evidence keyed on the order, feeds the Delivered state, and never un-cancels the order.
// Run with `npm run test:order-delivery-db` (needs `prisma generate`).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'order-delivery-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma } = await import('./db.ts');
const { recordImportSignals } = await import('./merchantDeliveryDb.ts');
const { loadDeliveryVsReceived } = await import('./deliveryVsReceivedDb.ts');
const { deliveryDisplay } = await import('./deliveryVsReceived.ts');

const NOW = new Date('2026-11-21T12:00:00Z');
let uid = 0, seq = 0;
before(async () => { uid = (await prisma.user.create({ data: { name: 'order-delivery-test' } })).id; });
after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

const mk = (extra: Record<string, unknown> = {}) =>
  prisma.order.create({ data: { userId: uid, platform: 'Walmart', orderNumber: `20000000000${String(++seq).padStart(4, '0')}`, orderDate: new Date('2026-11-10T00:00:00Z'), cost: 10, ...extra } });
// The import knows which order the row landed on (matched by digits) and passes its id.
const signal = (o: { id: number; platform: string; orderNumber: string | null }, noTrackingOnOrder: boolean, orderNumber = String(o.orderNumber)) => recordImportSignals(uid, [{
  platform: o.platform, orderNumber, orderId: o.id, orderDate: '2026-11-10T00:00:00Z', trackingNumbers: [],
  deliveredEmailAt: '2026-11-20T18:00:00Z', noTrackingOnOrder,
}], NOW);
const evidenceRows = (o: { id: number }) => prisma.carrierDelivery.count({ where: { userId: uid, trackingNumber: `ORDER:${o.id}`, deliveredAt: { not: null } } });

test('a delivered email for a cancelled order with no tracking number records delivery and leaves it cancelled', async () => {
  const o = await mk({ cancelled: true });
  await signal(o, true);
  const v = (await loadDeliveryVsReceived(uid, [o])).get(o.id);
  assert.equal(v?.delivered.state, 'delivered');
  assert.equal(deliveryDisplay(v)?.deliveredOk, true);
  const after = await prisma.order.findUniqueOrThrow({ where: { id: o.id } });
  assert.equal(after.cancelled, true);
  assert.equal(after.trackingNumbers, null);
});

test('without the no-tracking flag (an order that has numbers) nothing is written on the order', async () => {
  const o = await mk();
  await signal(o, false);
  assert.equal(await evidenceRows(o), 0);
  const v = (await loadDeliveryVsReceived(uid, [o])).get(o.id);
  assert.notEqual(v?.delivered.state, 'delivered');
});

test('a cancelled order and a live one with the same number: only the order the email landed on shows delivered', async () => {
  const live = await mk();
  const cancelled = await mk({ cancelled: true, orderNumber: live.orderNumber });
  await signal(live, true);
  const got = await loadDeliveryVsReceived(uid, [live, cancelled]);
  assert.equal(got.get(live.id)?.delivered.state, 'delivered');
  assert.notEqual(got.get(cancelled.id)?.delivered.state, 'delivered');
  assert.equal(await evidenceRows(cancelled), 0);
});

test('an order number written with dashes still lands on the order the import matched by digits', async () => {
  const o = await mk({ orderNumber: '200000000000777' });
  await signal(o, true, '2000000-00000777');
  assert.equal(await evidenceRows(o), 1);
  assert.equal((await loadDeliveryVsReceived(uid, [o])).get(o.id)?.delivered.state, 'delivered');
});
