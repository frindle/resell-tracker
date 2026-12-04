// The import's order-page cancel goes through the same steps as the cancel email: read the BFMR lines, cancelOrder, then
// cancelOnBfmr. Real SQLite file, fake data. Run with `npm run test:cancel-reduce-db`.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'bfmr-cancel-run-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma } = await import('./db.ts');
const { cancelOrder } = await import('./orderCancel.ts');
const { planBfmrCancel } = await import('./bfmrCancelPlan.ts');
const { bfmrLinesFor, cancelOnBfmr } = await import('./bfmrCancelRun.ts');

let userId = 0;
before(async () => { userId = (await prisma.user.create({ data: { name: 'bfmr-cancel-run-test' } })).id; });
after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

test('an unlocked BFMR order cancelled from its page: links released, cost zeroed, locked, and the reservation is in the cancel plan', async () => {
  const order = await prisma.order.create({ data: { userId, platform: 'Walmart', orderNumber: '2000-1111', orderDate: new Date('2026-11-01'), cost: 100, cancelled: false } });
  const r = await prisma.bfmrReservation.create({ data: { userId, reserveId: 'RSV-1', lineKey: 'RSV-1||', status: 'reserved', qty: 1, retailPrice: 100, itemName: 'Test Kettle' } });
  await prisma.orderBfmrLink.create({ data: { orderId: order.id, reservationId: r.id, quantity: 1 } });

  // The same sequence the import runs.
  const plan = planBfmrCancel({ id: order.id, orderNumber: order.orderNumber, cost: order.cost }, await bfmrLinesFor(order.id, userId));
  assert.deepEqual(plan.cancel, ['RSV-1']);
  const { released } = await cancelOrder(order.id, userId, { total: 100 });
  assert.deepEqual(released.map(l => l.group), ['BFMR']);
  const res = await cancelOnBfmr(order.id, userId, plan);
  assert.equal(res.cancelled, 0);
  assert.deepEqual(res.left, ['no BFMR API key in Settings']);

  const after = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
  assert.equal(after.cancelled, true);
  assert.equal(after.locked, true);
  assert.equal(after.cost, 0);
  assert.match(after.notes ?? '', /100/);
  assert.equal(await prisma.orderBfmrLink.count({ where: { orderId: order.id } }), 0);
});
