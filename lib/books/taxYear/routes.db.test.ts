// The new Books routes, called the way the app calls them: signed out, as the right user, and as another user.
// Run with `npm run test:year-end-routes-db` (stubs next/headers). All data is made up.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'year-end-routes-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
delete process.env.SESSION_SECRET;
delete process.env.BLOOM_LEDGER_URL;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma } = await import('../../db.ts');
const { NextRequest } = await import('next/server.js');
const yearEnd = await import('../../../app/api/books/year-end/route.ts');
const items = await import('../../../app/api/books/year-end/items/route.ts');
const start = await import('../../../app/api/books/start/route.ts');
const backup = await import('../../../app/api/books/start/backup/route.ts');
const clean = await import('../../../app/api/books/start/clean/route.ts');
const marks = await import('../../../app/api/books/start/marks/route.ts');
const tieout = await import('../../../app/api/books/start/tieout/route.ts');
const taxYear = await import('../../../app/api/books/tax-year/route.ts');

const as = (id: number | null) => { (globalThis as { __testCookies?: Record<string, string> }).__testCookies = id == null ? {} : { resell_uid: String(id) }; };
const get = (q = '') => new NextRequest(`http://internal.invalid/api/books/x${q}`);
const post = (body: unknown) => new NextRequest('http://internal.invalid/api/books/x', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

let me = 0, other = 0, cost = 0;
before(async () => {
  me = (await prisma.user.create({ data: { name: 'one' } })).id;
  other = (await prisma.user.create({ data: { name: 'two' } })).id;
  await prisma.order.create({ data: { userId: me, platform: 'MINESHOP', orderDate: new Date('2026-06-01T20:00:00Z'), cost: 12 } });
  const a = await prisma.ledgerAccount.create({ data: { userId: me, code: '1000', name: 'Checking', type: 'asset', business: 'shared' } });
  cost = (await prisma.costEntry.create({ data: { userId: me, business: 'resell', date: '2026-06-01', amountCents: 100, category: 'supplies', paidFromAccountId: a.id } })).id;
});
after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

test('nothing answers without a signed-in user', async () => {
  as(null);
  for (const r of [yearEnd.GET(get()), yearEnd.POST(post({})), items.POST(post({})), start.GET(), backup.POST(), clean.POST(post({})), marks.POST(post({})), tieout.POST(post({})), taxYear.GET(get()), taxYear.POST(post({}))]) assert.equal((await r).status, 401);
});

test('a snapshot, its file and its added figures answer only to their own user, with the books off', async () => {
  as(me);
  const made = await yearEnd.POST(post({}));
  assert.equal(made.status, 201);
  const { id } = await made.json();
  assert.match(await (await yearEnd.GET(get(`?id=${id}&format=csv`))).text(), /MINESHOP/);
  as(other);
  assert.equal((await yearEnd.GET(get(`?id=${id}`))).status, 404);
  assert.equal((await yearEnd.GET(get(`?id=${id}&format=csv`))).status, 404);
  assert.equal((await items.POST(post({ snapshotId: id, key: 'k', label: 'l', amountCents: 1, date: '2026-12-31' }))).status, 404);
  assert.deepEqual((await (await yearEnd.GET(get())).json()).snapshots, []);
  assert.equal(await prisma.yearEndSnapshotItem.count(), 0);
  as(me);
  assert.equal((await yearEnd.POST(post({ asOf: '2020-01-01' }))).status, 400);
});

test('another user can neither mark my rows, nor use my backup, nor see me in their check or year', async () => {
  as(me);
  const mine = await backup.POST();
  const backupId = Number(mine.headers.get('X-Backup-Id'));
  assert.equal(JSON.parse(await mine.text()).backupId, backupId);
  as(other);
  assert.equal((await marks.POST(post({ kind: 'cost', refId: cost, mark: 'made_up' }))).status, 404);
  assert.equal((await clean.POST(post({ backupId, confirm: 'START CLEAN' }))).status, 409);
  assert.equal((await tieout.POST(post({ action: 'confirm', entryId: 1 }))).status, 409);
  assert.ok(!JSON.stringify(await (await start.GET()).json()).includes('MINESHOP'));
  for (const f of ['', '?file=inventory', '?file=journal', '?file=sales-tax', '?file=accountant', '?file=unexplained', '?file=schedule-c-resell']) {
    const r = await taxYear.GET(get(f));
    assert.equal(r.status, 200, f);
    assert.ok(!(await r.text()).includes('MINESHOP'), f);
  }
  assert.equal((await taxYear.GET(get('?file=nope'))).status, 400);
  as(me);
  assert.match(await (await taxYear.GET(get('?file=inventory'))).text(), /MINESHOP/);
});
