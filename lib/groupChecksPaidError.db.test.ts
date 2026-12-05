// A paid check that errors while loading judged nothing: a 'bfmr' run must not forget (delete) the paid entries it told, and the next
// good run must not push them again. The paid loader is made to throw through a module mock. Real SQLite file, made-up data, Pushover
// stubbed at fetch. Run with `npm run test:group-checks-route-db`.
import { test, mock, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = mkdtempSync(path.join(tmpdir(), 'paiderr-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const url = pathToFileURL(path.resolve(import.meta.dirname, 'books/bank/payoutOrders.ts')).href;
const real = await import(url);
let failPaid = false;
mock.module(url, { namedExports: { ...real, loadPayoutOrders: (...a: Parameters<typeof real.loadPayoutOrders>) => { if (failPaid) throw new Error('paid loader down'); return real.loadPayoutOrders(...a); } } });

const { prisma, upsertSetting } = await import('./db.ts');
const { alertGroupChecks } = await import('./groupChecksAlert.ts');
const { openFindings, dismissFinding } = await import('./books/bank/auditLoad.ts');
const { todayLA } = await import('./books/service.ts');
const { shiftDay } = await import('./laDay.ts');

let pushes = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = (async () => { pushes++; return new Response('{}', { status: 200 }); }) as typeof fetch;
after(async () => { globalThis.fetch = realFetch; await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

test('a failed paid check forgets nothing: dismissals survive and the next good run pushes nothing new', async () => {
  const userId = (await prisma.user.create({ data: { name: 'paiderr' } })).id;
  await upsertSetting(userId, 'accounting.enabled', 'true');
  await upsertSetting(userId, 'accounting.goLive', '2000-01-01');
  await upsertSetting(userId, 'pushover_user_key', 'u-test');
  await upsertSetting(userId, 'pushover_app_token', 't-test');
  const order = await prisma.order.create({ data: { userId, platform: 'Acme', orderNumber: 'paiderr-1', orderDate: new Date(), cost: 10, subtotalAmount: 10, taxAmount: 0, salePrice: 100 } });
  await prisma.groupPayment.create({ data: { userId, group: 'bfmr', externalRef: 'bfmr-x', amountCents: 10000, paidDate: shiftDay(todayLA(), -1), orders: { create: [{ orderId: order.id, amountCents: 10000 }] } } });
  const ids = new Set([order.id]);
  assert.equal(await alertGroupChecks(userId, 'bfmr', ids), 1);
  const f = (await openFindings(userId)).findings.find(x => x.code === 'paid_mismatch')!;
  assert.ok(await dismissFinding(userId, f.key));
  failPaid = true;
  assert.equal(await alertGroupChecks(userId, 'bfmr', ids), 0);
  assert.equal(await prisma.bankAuditDismissal.count({ where: { userId } }), 1, 'dismissal survives the failed run');
  assert.ok(String((await prisma.setting.findFirst({ where: { userId, key: 'group_checks_told' } }))?.value).includes(f.key), 'told entry survives');
  failPaid = false;
  assert.equal(await alertGroupChecks(userId, 'bfmr', ids), 0);
  assert.equal(pushes, 1, 'the good run after pushes nothing new');
  assert.equal(await prisma.bankAuditDismissal.count({ where: { userId } }), 1);
});
