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
const signal = (o: { platform: string; orderNumber: string | null }, noTrackingOnOrder: boolean) => recordImportSignals(uid, [{
  platform: o.platform, orderNumber: String(o.orderNumber), orderDate: '2026-11-10T00:00:00Z', trackingNumbers: [],
  deliveredEmailAt: '2026-11-20T18:00:00Z', noTrackingOnOrder,
}], NOW);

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
  assert.equal(await prisma.carrierDelivery.count({ where: { userId: uid, trackingNumber: { startsWith: 'ORDER:' }, deliveredAt: { not: null } } }), 1);
  const v = (await loadDeliveryVsReceived(uid, [o])).get(o.id);
  assert.notEqual(v?.delivered.state, 'delivered');
});
