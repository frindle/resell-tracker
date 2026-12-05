// DB-level test for the group-check push: a sync that did not mark orders paid never judges paid-vs-unpaid, one that did does,
// two alerts at once tell a finding once, and the digest's bank-audit count leaves the group checks out. Real SQLite file, made-up
// data only, Pushover stubbed at fetch. Run with `npm run test:books-db`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'groupalert-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma, upsertSetting } = await import('./db.ts');
const { alertGroupChecks } = await import('./groupChecksAlert.ts');
const { auditCountsFor, openFindings } = await import('./books/bank/auditLoad.ts');
const { todayLA } = await import('./books/service.ts');
const { shiftDay } = await import('./laDay.ts');

let pushes: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
  await new Promise(r => setTimeout(r, 5));
  pushes.push(String(init?.body ?? ''));
  return new Response('{}', { status: 200 });
}) as typeof fetch;
after(async () => { globalThis.fetch = realFetch; await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

async function seed(name: string) {
  const userId = (await prisma.user.create({ data: { name } })).id;
  await upsertSetting(userId, 'accounting.enabled', 'true');
  await upsertSetting(userId, 'accounting.goLive', '2000-01-01');
  await upsertSetting(userId, 'pushover_user_key', 'u-test');
  await upsertSetting(userId, 'pushover_app_token', 't-test');
  const order = await prisma.order.create({ data: { userId, platform: 'Acme', orderNumber: `${name}-1`, orderDate: new Date(), cost: 10, subtotalAmount: 10, taxAmount: 0, salePrice: 100 } });
  // BFMR stored a paid day naming this order; the tracker does not have it marked paid.
  await prisma.groupPayment.create({ data: { userId, group: 'bfmr', externalRef: `bfmr-${shiftDay(todayLA(), -1)}`, amountCents: 10000, paidDate: shiftDay(todayLA(), -1), orders: { create: [{ orderId: order.id, amountCents: 10000 }] } } });
  return { userId, order };
}

test('a reservation-only sync with a newly paid order pushes nothing; a sync-orders run with the order still unpaid does, once', async () => {
  const { userId, order } = await seed('paidscope');
  pushes = [];
  assert.equal(await alertGroupChecks(userId, 'none'), 0);
  assert.equal(pushes.length, 0);
  assert.equal(await alertGroupChecks(userId, 'bfmr', new Set([order.id])), 1);
  assert.equal(pushes.length, 1);
  assert.equal(await alertGroupChecks(userId, 'bfmr', new Set([order.id])), 0);
  assert.equal(pushes.length, 1);
});

test('an order paid at BFMR that is not in this run\'s items is never pushed by that run; once it is in the items and still unpaid, one push', async () => {
  const { userId, order } = await seed('notinitems');
  pushes = [];
  assert.equal(await alertGroupChecks(userId, 'bfmr', new Set<number>()), 0);
  assert.equal(await alertGroupChecks(userId, 'bfmr', new Set([order.id + 1000])), 0);
  assert.equal(await alertGroupChecks(userId, 'bfmr'), 0);
  assert.equal(pushes.length, 0);
  // the page still lists it
  assert.ok((await openFindings(userId)).findings.some(f => f.code === 'paid_mismatch'));
  assert.equal(await alertGroupChecks(userId, 'bfmr', new Set([order.id])), 1);
  assert.equal(pushes.length, 1);
});

test('two alerts at once tell a finding once', async () => {
  const { userId, order } = await seed('concurrent');
  pushes = [];
  const ids = new Set([order.id]);
  const r = await Promise.all([alertGroupChecks(userId, 'bfmr', ids), alertGroupChecks(userId, 'bfmr', ids)]);
  assert.equal(pushes.length, 1);
  assert.equal(r[0] + r[1], 1);
});

test('the digest bank-audit count leaves the group checks out; the page still lists them', async () => {
  const { userId } = await seed('digest');
  const open = await openFindings(userId);
  assert.ok(open.findings.some(f => (f.kind as string) === 'group_check' && f.severity === 'problem'));
  assert.equal((await auditCountsFor(userId)).problems, 0);
});
