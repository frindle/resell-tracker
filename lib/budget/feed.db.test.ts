// Budget shell routes: status, enable, feed (signed out / off), reset. All data is made up; no network call is made.
// Run with `npm run test:budget-db`.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'budget-feed-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
process.env.EXTENSION_DATA_KEY = 'cd'.repeat(32); // made-up 64-hex key
delete process.env.SESSION_SECRET;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma, getSetting } = await import('../db.ts');
const { NextRequest } = await import('next/server.js');
const status = await import('../../app/api/budget/status/route.ts');
const reset = await import('../../app/api/budget/reset/route.ts');
const feed = await import('../../app/api/budget/feed/route.ts');
const feedSync = await import('../../app/api/budget/feed/sync/route.ts');
const feedConnect = await import('../../app/api/budget/feed/connect/route.ts');
const booksConnect = await import('../../app/api/books/bank/connect/route.ts');

const as = (id: number | null) => { (globalThis as { __testCookies?: Record<string, string> }).__testCookies = id == null ? {} : { resell_uid: String(id) }; };
const post = (body: unknown) => new NextRequest('http://internal.invalid/api/budget/x', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

let a = 0, b = 0;
before(async () => {
  a = (await prisma.user.create({ data: { name: 'one' } })).id;
  b = (await prisma.user.create({ data: { name: 'two' } })).id;
});
after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

test('signed out: every route answers 401', async () => {
  as(null);
  for (const r of [status.GET(), status.POST(post({ enabled: true })), reset.POST(post({ confirm: 'delete' })), feed.DELETE(), feedSync.POST(), feedConnect.POST(post({ setupToken: 'x' }))]) assert.equal((await r).status, 401);
});

test('no access: status still answers, the other routes are 404', async () => {
  as(a);
  const s = await (await status.GET()).json();
  assert.equal(s.access, false);
  assert.equal(s.connected, false);
  for (const r of [reset.POST(post({ confirm: 'delete' })), feed.DELETE(), feedSync.POST(), feedConnect.POST(post({ setupToken: 'x' }))]) assert.equal((await r).status, 404);
});

test('enabling needs a boolean, grants access and seeds', async () => {
  as(a);
  assert.equal((await status.POST(post({}))).status, 400);
  const res = await status.POST(post({ enabled: true }));
  assert.equal(res.status, 200);
  const s = await res.json();
  assert.equal(s.access, true);
  assert.equal(s.budgetOn, true);
  assert.equal(s.booksOn, false);
  assert.equal(s.seeded, true);
  assert.equal((await getSetting(a, 'budget.seeded'))?.value, 'true');
  assert.equal(await prisma.auditLog.count({ where: { userId: a, action: 'budget_enable' } }), 1);
});

test('status shows only your own link, with plain words and no provider text', async () => {
  await prisma.bankConnection.create({ data: { userId: a, provider: 'simplefin', accessUrlEnc: 'not-real', lastError: 'https://user:pw@host.invalid/secret failed', lastSyncAt: new Date('2026-12-01T12:00:00Z') } });
  await prisma.bankAccount.create({ data: { userId: a, provider: 'ofx', providerAccountId: 'p1', name: 'Test Account' } });
  await prisma.bankAccount.create({ data: { userId: a, provider: 'ofx', providerAccountId: 'p2', name: 'Hidden Account', hidden: true } });
  as(a);
  const s = await (await status.GET()).json();
  assert.equal(s.connected, true);
  assert.equal(s.accountCount, 1);
  assert.equal(s.lastSyncAt, '2026-12-01T12:00:00.000Z');
  assert.ok(s.syncError && !JSON.stringify(s).includes('invalid'));
  as(b);
  const o = await (await status.GET()).json();
  assert.equal(o.connected, false);
  assert.equal(o.accountCount, 0);
  assert.equal(o.syncError, null);
});

test('a failed sync never returns the raw error text, and books routes stay 404 with books off', async () => {
  as(a);
  const res = await feedSync.POST();
  assert.ok(res.status >= 400);
  assert.ok(!JSON.stringify(await res.json()).includes('not-real'));
  assert.equal((await booksConnect.POST(post({ setupToken: 'x' }))).status, 404);
});

test('connect needs a token', async () => {
  as(a);
  assert.equal((await feedConnect.POST(post({}))).status, 400);
});

test('disconnect removes only your link; the rows stay', async () => {
  as(b);
  await prisma.bankConnection.create({ data: { userId: b, provider: 'simplefin', accessUrlEnc: 'not-real' } });
  as(a);
  const conn = await prisma.bankConnection.findFirstOrThrow({ where: { userId: a } });
  await prisma.bankAccount.updateMany({ where: { userId: a, providerAccountId: 'p1' }, data: { connectionId: conn.id } });
  assert.equal((await feed.DELETE()).status, 200);
  assert.equal((await prisma.bankAccount.findFirstOrThrow({ where: { userId: a, providerAccountId: 'p1' } })).connectionId, null);
  assert.equal(await prisma.bankConnection.count({ where: { userId: a } }), 0);
  assert.equal(await prisma.bankConnection.count({ where: { userId: b } }), 1);
  assert.equal(await prisma.bankAccount.count({ where: { userId: a } }), 2);
});

test('reset needs "delete", clears budget data, keeps bank rows and the on switch', async () => {
  as(a);
  assert.equal((await reset.POST(post({}))).status, 400);
  assert.equal((await reset.POST(post({ confirm: 'yes' }))).status, 400);
  await prisma.budgetCategory.create({ data: { userId: a, groupName: 'Test', name: 'Test Category', kind: 'spending' } });
  const res = await reset.POST(post({ confirm: 'delete' }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(await prisma.budgetCategory.count({ where: { userId: a } }), 0);
  assert.equal(await prisma.bankAccount.count({ where: { userId: a } }), 2);
  assert.equal((await getSetting(a, 'budget.enabled'))?.value, 'true');
});
