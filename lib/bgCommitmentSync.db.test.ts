// DB-level test for the wrong-tier alert: told the moment BG marks the commitment fulfilled, once, and kept for later while
// phone alerts are not set up. Real SQLite file, made-up data, Pushover stubbed at fetch. Run with `npm run test:commitment-match-db`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'tieralert-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma, upsertSetting } = await import('./db.ts');
const { checkTierPayouts } = await import('./bgCommitmentSync.ts');

let pushes = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = (async () => { pushes++; return new Response('{}', { status: 200 }); }) as typeof fetch;
after(async () => { globalThis.fetch = realFetch; await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

const tier = (label: string, commission: string, deliver_by: string) => ({ key: label, tier_key: label, label, deliver_by, price: '100.00', commission, is_base: label === 'Base', is_bg_label: false });

test('paid below the earned tier: told once, right after BG marks it fulfilled, and only once alerts are set up', async () => {
  const userId = (await prisma.user.create({ data: { name: 'tier' } })).id;
  const order = await prisma.order.create({ data: { userId, platform: 'Acme', orderNumber: 'T-1', orderDate: new Date('2026-12-01T00:00:00Z'), cost: 200, bgPaidAt: new Date('2026-12-04T12:00:00Z') } });
  const { id } = await prisma.buyingGroupCommitment.create({ data: {
    userId, commitmentId: 'CM-1', dealId: 'DL-1', dealTitle: 'Console', status: 'FULFILLED', count: 2, fulfilled: 2, price: 100, commission: 2, total: 204,
    fulfilledAt: new Date('2026-12-04T12:00:00Z'),
    raw: JSON.stringify({ payout_tiers: [tier('Base', '2.00', '12-29-2026 07:59:59'), tier('Priority', '11.00', '12-05-2026 07:59:59')] }),
    orderLinks: { create: { orderId: order.id, quantity: 2 } },
  } });
  const told = async () => (await prisma.buyingGroupCommitment.findUniqueOrThrow({ where: { id } })).tierShortAt;
  const now = new Date('2026-12-04T12:01:00Z');

  assert.equal(await checkTierPayouts(userId, now), 1);
  assert.deepEqual([pushes, await told()], [0, null]); // no keys: not marked as told

  await upsertSetting(userId, 'pushover_user_key', 'u-test');
  await upsertSetting(userId, 'pushover_app_token', 't-test');
  assert.equal(await checkTierPayouts(userId, now), 1);
  assert.deepEqual([pushes, await told()], [1, now]);
  assert.equal(await checkTierPayouts(userId, now), 0);
  assert.equal(pushes, 1);
});
