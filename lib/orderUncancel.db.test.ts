// DB-level test of undoing a cancel. Run with `npm run test:cancel-reduce-db` (needs `prisma generate`). Fake data only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'order-uncancel-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma } = await import('./db.ts');
const { cancelOrder, cancelLiveOrder, uncancelOrder } = await import('./orderCancel.ts');

let userId = 0;
before(async () => { userId = (await prisma.user.create({ data: { name: 'uncancel-test' } })).id; });
after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

const mk = (data: Record<string, unknown> = {}) =>
  prisma.order.create({ data: { userId, platform: 'Amazon', orderDate: new Date('2026-11-01'), orderNumber: '000-0000000-0000000', cost: 80, notes: 'keep me', ...data } as never });

test('undo restores cost from the noted total and keeps other notes', async () => {
  const o = await mk();
  await cancelOrder(o.id, userId);
  const after = await uncancelOrder(o.id, userId);
  assert.equal(after?.cancelled, false);
  assert.equal(after?.locked, false);
  assert.equal(after?.cost, 80);
  assert.equal(after?.notes, 'keep me');
  assert.ok(JSON.parse(after!.userEditedFields!).includes('cancelled'));
});

test('undo leaves cost alone when no total was stored', async () => {
  const o = await mk({ cost: 0, notes: null, cancelled: true, locked: true });
  const after = await uncancelOrder(o.id, userId);
  assert.equal(after?.cancelled, false);
  assert.equal(after?.cost, 0);
});

test('undo is null for an order that is not cancelled or not the user\'s', async () => {
  const live = await mk();
  assert.equal(await uncancelOrder(live.id, userId), null);
  const other = await mk({ cancelled: true });
  assert.equal(await uncancelOrder(other.id, userId + 999), null);
});

test('a cancel email does not redo an undone cancel', async () => {
  const o = await mk();
  await cancelOrder(o.id, userId);
  await uncancelOrder(o.id, userId);
  assert.equal(await cancelLiveOrder(o.id, userId), null);
  assert.equal((await prisma.order.findUnique({ where: { id: o.id } }))?.cancelled, false);
});

test('cancelling clears the order tracking number and its packages', async () => {
  const o = await mk({ trackingNumbers: 'TBA000000000001' });
  await prisma.orderPackage.create({ data: { userId, orderId: o.id, trackingNumber: 'TBA000000000001', itemsKnown: true, itemsJson: '[]', source: 'detail', capturedAt: new Date() } as never });
  const r = await cancelOrder(o.id, userId);
  assert.equal(r.order.trackingNumbers, null);
  assert.equal(await prisma.orderPackage.count({ where: { orderId: o.id } }), 0);
});
