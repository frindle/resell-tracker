// Through the sync-orders route: which orders it hands to the group checks as "judged by this run". Only a tracker row that carries
// an order number and matched an order counts; a row with no order number, matched to an order by its tracking alone, does not.
// Real SQLite file, made-up data; the alert and the session are stubbed. Run with `npm run test:group-checks-route-db`.
import { test, mock, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = mkdtempSync(path.join(tmpdir(), 'syncorders-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
delete process.env.EXTENSION_SHARED_SECRET;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const root = path.resolve(import.meta.dirname, '../../../..');
const calls: { userId: number; scope: string; ids: number[] | undefined }[] = [];
mock.module(pathToFileURL(path.join(root, 'lib/auth.ts')).href, { namedExports: { getSessionUserId: async () => null } });
mock.module(pathToFileURL(path.join(root, 'lib/groupChecksAlert.ts')).href, {
  namedExports: { alertGroupChecks: (userId: number, scope: string, ids?: ReadonlySet<number>) => { calls.push({ userId, scope, ids: ids && [...ids].sort((a, b) => a - b) }); return Promise.resolve(0); } },
});

const { prisma } = await import('@/lib/db');
const { POST } = await import('./route.ts');
after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

test('the set the route passes holds an order-numbered row\'s order and leaves out an order matched only by a row with no order number', async () => {
  const userId = (await prisma.user.create({ data: { name: 'routeset' } })).id;
  const mk = (orderNumber: string, trackingNumbers: string) => prisma.order.create({ data: { userId, platform: 'Other', orderNumber, orderDate: new Date(), cost: 10, itemDescription: 'Widget', trackingNumbers } });
  const withNumber = await mk('111-0000001-0000001', '1ZTEST000000000001');
  const byTrackingOnly = await mk('111-0000002-0000002', '1ZTEST000000000002');
  const items = [
    { order_id: '111-0000001-0000001', tracking_number: '1ZTEST000000000001', status: 'shipped', total_payout: '10.00', item_name: 'Widget' },
    // no order number: it can only match the second order by its tracking
    { tracking_number: '1ZTEST000000000002', status: 'shipped', total_payout: '10.00', item_name: 'Widget' },
  ];
  calls.length = 0;
  const res = await POST(new Request('http://internal.invalid/api/bfmr/sync-orders', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-extension-user-id': String(userId) }, body: JSON.stringify({ items }),
  }) as never);
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].userId, userId);
  assert.equal(calls[0].scope, 'bfmr');
  assert.deepEqual(calls[0].ids, [withNumber.id]);
  assert.ok(!calls[0].ids!.includes(byTrackingOnly.id));
});
