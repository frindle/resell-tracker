// DB-level tests of the daily Walmart read for orders BigSky counted short (lib/walmartDeliveryRecheckDb.ts). Run with
// `npm run test:walmart-short-count-db` (needs `prisma generate`). Made-up data only.
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'walmart-short-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma } = await import('./db.ts');
const { materializeWalmartDeliveryRechecks } = await import('./walmartDeliveryRecheckDb.ts');

const MIN = 60_000, DAY = 24 * 60 * MIN;
const NOW = new Date();
const at = (ms: number) => new Date(NOW.getTime() + ms);
let userId = 0;
let seq = 0;

before(async () => {
  userId = (await prisma.user.create({ data: { name: 'walmart-short-test' } })).id;
  process.env.TRACKER_USER_ID = String(userId);
});
beforeEach(async () => { await prisma.extensionCommand.deleteMany(); await prisma.order.deleteMany(); await prisma.bigSkyCommitment.deleteMany(); });
after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

/** A Walmart order with 2 units set aside for BigSky, of which one was scanned. Returns its order number in digits. */
async function shortOrder(scannedDaysAgo = 1) {
  const n = String(++seq).padStart(4, '0'), tracking = `1ZTEST000000${n}`;
  const c = await prisma.bigSkyCommitment.create({
    data: {
      userId, commitmentId: `bs-${n}`, dealId: `deal-${n}`, itemName: 'Test Widget', itemUpc: `99900000${n}`,
      dealPrice: 50, commitmentAmount: 4, fulfilled: 1, commitmentsRemaining: 3, status: 'UNFULFILLED',
      fulfillments: JSON.stringify([{ id: `f${n}`, quantity: 1, date: at(-scannedDaysAgo * DAY).toISOString(), scanId: `s${n}`, trackingNumbers: [tracking] }]),
    },
  });
  const o = await prisma.order.create({
    data: { userId, platform: 'Walmart', orderNumber: `2000999-0000${n}`, orderDate: at(-(scannedDaysAgo + 4) * DAY), cost: 100, trackingNumbers: tracking },
  });
  await prisma.orderBigSkyLink.create({ data: { orderId: o.id, commitmentId: c.id, quantity: 2 } });
  return { id: o.id, digits: `20009990000${n}` };
}
const poll = (ms: number) => materializeWalmartDeliveryRechecks(at(ms));
const queued = async () => (await prisma.extensionCommand.findMany({ orderBy: { id: 'asc' } })).map(c => JSON.parse(c.payload!) as { orderNumbers: string[]; purpose?: string });
const finish = (status: string) => prisma.extensionCommand.updateMany({ data: { status } });

test('a short order is read once a day, and the delivery re-read leaves it alone', async () => {
  const o = await shortOrder();
  assert.equal(await poll(MIN), 1);
  assert.deepEqual(await queued(), [{ orderNumbers: [o.digits], userId, purpose: 'short-count' }]);
  await finish('done');
  assert.equal(await poll(13 * 60 * MIN), 0);
  assert.equal(await poll(DAY + 5 * MIN), 1);
});

test('a read of the order for another reason is its read for the day', async () => {
  const o = await shortOrder();
  await prisma.extensionCommand.create({ data: { type: 'SYNC_WALMART_ORDER', status: 'done', payload: JSON.stringify({ orderNumbers: [o.digits], userId }) } });
  assert.equal(await poll(MIN), 0);
});

test('after a failed read the next short order waits an hour', async () => {
  await shortOrder();
  await shortOrder();
  assert.equal(await poll(MIN), 1);
  await finish('failed');
  assert.equal(await poll(5 * MIN), 0);
  assert.equal(await poll(65 * MIN), 1);
});

test('no read for an old short count or a refunded unit', async () => {
  await shortOrder(40);
  const o = await shortOrder(20);
  await prisma.orderReturn.create({ data: { orderId: o.id, itemName: 'Test Widget', quantity: 1, status: 'refunded', refundAmount: 50 } });
  assert.equal(await poll(MIN), 0);
});
