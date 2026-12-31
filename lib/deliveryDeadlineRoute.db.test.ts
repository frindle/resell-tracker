// Ship-by deadline through the real entry points, against a real SQLite file: the order PUT route handler (a typed date
// is recorded as the user's and later link refreshes leave it alone) and the daily reminder (the day it shows is the
// stored calendar day). Run with `npm run test:deadline-route-db` (stubs next/headers; see lib/books/testsupport).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'deadline-route-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
delete process.env.SESSION_SECRET;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma, upsertSetting } = await import('./db.ts');
const { refreshDeadline } = await import('./deliveryDeadlineDb.ts');
const { runDeadlineCheck } = await import('./deadlineReminders.ts');
const { parseUserEditedFields } = await import('./orderFieldSync.ts');
const { GET, PUT, PATCH, DELETE } = await import('../app/api/orders/[id]/route.ts');

const day = (s: string) => new Date(`${s}T00:00:00Z`);
let seq = 0;
const mkUser = async () => (await prisma.user.create({ data: { name: `deadline-route-${++seq}` } })).id;
const mk = (userId: number, extra: Record<string, unknown> = {}) =>
  prisma.order.create({ data: { userId, platform: 'Amazon', orderNumber: `R-${++seq}`, orderDate: day('2026-11-10'), cost: 10, itemDescription: 'Acme Kettle', ...extra } });
const get = (id: number) => prisma.order.findUniqueOrThrow({ where: { id } });
const bgLink = async (userId: number, orderId: number, expiryDay: Date) => {
  const c = await prisma.buyingGroupCommitment.create({ data: {
    userId, commitmentId: `CM-${++seq}`, dealId: `DL-${seq}`, dealTitle: 'Acme Kettle', count: 1, fulfilled: 0,
    price: 20, total: 20, status: 'ACTIVE', expiryDay, createdDt: day('2026-11-01'),
  } });
  await prisma.orderCommitmentLink.create({ data: { orderId, commitmentId: c.id, quantity: 1 } });
};
const putOrder = async (userId: number, orderId: number, body: Record<string, unknown>) => {
  (globalThis as { __testCookies?: Record<string, string> }).__testCookies = { resell_uid: String(userId) };
  const res = await PUT(
    new Request(`http://internal.invalid/api/orders/${orderId}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ platform: 'Amazon', orderDate: '2026-11-10', cost: '10', ...body }) }) as never,
    { params: Promise.resolve({ id: String(orderId) }) },
  );
  assert.equal(res.status, 200, await res.clone().text());
};

before(() => {
  // The route schedules a books reconcile on a timer; nothing here needs it.
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
});
after(async () => { await prisma.$disconnect(); });

test('an address that is not an order number is not found, not an error', async () => {
  (globalThis as { __testCookies?: Record<string, string> }).__testCookies = { resell_uid: String(await mkUser()) };
  for (const [method, h] of Object.entries({ GET, PUT, PATCH, DELETE })) for (const id of ['undefined', '12abc']) {
    const req = new Request(`http://internal.invalid/api/orders/${id}`, { method, ...(method === 'PUT' || method === 'PATCH' ? { body: '{}' } : {}) });
    assert.equal((await h(req as Parameters<typeof GET>[0], { params: Promise.resolve({ id }) })).status, 404, `${method} ${id}`);
  }
});

test('the order PUT route records a typed deadline as the user\'s; a later link refresh leaves it alone', async () => {
  const uid = await mkUser();
  const o = await mk(uid);
  await putOrder(uid, o.id, { deliveryDeadline: '2026-12-10' });
  const saved = await get(o.id);
  assert.deepEqual(saved.deliveryDeadline, day('2026-12-10'));
  assert.ok(parseUserEditedFields(saved.userEditedFields).includes('deliveryDeadline'));
  assert.equal(saved.deadlineFromLinks, false);
  await bgLink(uid, o.id, day('2026-12-20'));
  assert.equal(await refreshDeadline(o.id), false);
  assert.deepEqual((await get(o.id)).deliveryDeadline, day('2026-12-10'));
  await prisma.orderCommitmentLink.deleteMany({ where: { orderId: o.id } });
  assert.equal(await refreshDeadline(o.id), false);
  assert.deepEqual((await get(o.id)).deliveryDeadline, day('2026-12-10'));
});

test('a typed deadline over a refresh-set one takes ownership through the PUT route', async () => {
  const uid = await mkUser();
  const o = await mk(uid);
  await bgLink(uid, o.id, day('2026-12-20'));
  assert.equal(await refreshDeadline(o.id), true);
  assert.equal((await get(o.id)).deadlineFromLinks, true);
  await putOrder(uid, o.id, { deliveryDeadline: '2026-12-10' });
  const saved = await get(o.id);
  assert.equal(saved.deadlineFromLinks, false);
  assert.ok(parseUserEditedFields(saved.userEditedFields).includes('deliveryDeadline'));
  await prisma.orderCommitmentLink.deleteMany({ where: { orderId: o.id } });
  assert.equal(await refreshDeadline(o.id), false);
  assert.deepEqual((await get(o.id)).deliveryDeadline, day('2026-12-10'));
});

test('a PUT that leaves the deadline alone records no edit and keeps what a link filled in', async () => {
  const uid = await mkUser();
  const o = await mk(uid);
  await bgLink(uid, o.id, day('2026-12-20'));
  await refreshDeadline(o.id);
  await putOrder(uid, o.id, { notes: 'x' });
  const saved = await get(o.id);
  assert.deepEqual(saved.deliveryDeadline, day('2026-12-20'));
  assert.equal(saved.deadlineFromLinks, true);
  assert.ok(!parseUserEditedFields(saved.userEditedFields).includes('deliveryDeadline'));
});

// The reminder, called the way the scheduler does, with a fixed clock and the Pushover request captured.
async function reminderText(deadline: string, now: string): Promise<string | null> {
  const uid = await mkUser();
  const token = `a-token-${uid}`;
  await mk(uid, { deliveryDeadline: day(deadline) });
  await upsertSetting(uid, 'pushover_user_key', 'u-key');
  await upsertSetting(uid, 'pushover_app_token', token);
  const sent = new Map<string, string>(); // app token -> message, so another user's digest is never read as this one's
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    const p = new URLSearchParams(init?.body ?? '');
    sent.set(p.get('token') ?? '', p.get('message') ?? '');
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  try { await runDeadlineCheck(Date.parse(now)); } finally { globalThis.fetch = realFetch; }
  return sent.get(token) ?? null;
}

test('the reminder shows the stored calendar day, not the previous one', async () => {
  // Dec 8, 9am Pacific: a Dec 9 deadline is due tomorrow and says so as 2026-12-09.
  assert.equal(await reminderText('2026-12-09', '2026-12-08T17:00:00Z'), 'Due 2026-12-09: Acme Kettle');
});

test('the reminder calls a deadline overdue only once its Pacific day is over', async () => {
  // Dec 9 23:30 PST: still due that day. Dec 10 00:30 PST: overdue, still showing the stored day.
  assert.equal(await reminderText('2026-12-09', '2026-12-10T07:30:00Z'), 'Due 2026-12-09: Acme Kettle');
  assert.equal(await reminderText('2026-12-09', '2026-12-10T08:30:00Z'), 'OVERDUE: Acme Kettle (was due 2026-12-09)');
});
