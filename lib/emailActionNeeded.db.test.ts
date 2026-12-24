// End to end (real runEmailAutoImport, fresh SQLite, one fake fetch for the inbox worker and Pushover):
//  - a store's "keep or cancel" question changes no order, sends one emergency push, and stays in the inbox;
//  - a cancel-looking email that never says anything was cancelled is held and reported, order untouched;
//  - a held partial-cancel email already acted on does nothing and logs nothing the second time.
// Synthetic data only.   npm run test:email-action-needed-db   (needs `prisma generate`)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'action-needed-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const CF = 'http://inbox.test';
const inbox = new Map<string, { raw: string; receivedAt: string }>();
const pushes: URLSearchParams[] = [];
const escalations: unknown[] = [];
let pushFails = false;
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  const method = (init?.method ?? 'GET').toUpperCase();
  if (url.origin === CF) {
    if (method === 'DELETE') { inbox.delete(decodeURIComponent(url.pathname.split('/').pop()!)); return json({ ok: true }); }
    if (url.pathname === '/archive') return json({ messages: [], cursor: null, complete: true });
    if (url.pathname === '/messages') {
      return json({ messages: [...inbox].map(([id, m]) => ({ id, to: 'inbox@example.test', from: 'auto-confirm@amazon.com', size: m.raw.length, receivedAt: m.receivedAt })), cursor: null, complete: true });
    }
    const m = inbox.get(decodeURIComponent(url.pathname.split('/').pop()!));
    return m ? new Response(m.raw) : new Response('', { status: 404 });
  }
  if (url.host === 'api.pushover.net') {
    if (pushFails) return json({ status: 0 }, 500);
    pushes.push(new URLSearchParams(String(init?.body ?? ''))); return json({ status: 1 });
  }
  if (/escalation|intake/i.test(url.href)) { escalations.push(JSON.parse(String(init?.body ?? 'null'))); return new Response('{}', { status: 202 }); }
  return json({}, 404);
}) as typeof fetch;

const { prisma, upsertSetting } = await import('./db.ts');
const { runEmailAutoImport } = await import('./emailAutoImport.ts');

let userId = 0;
before(async () => {
  userId = (await prisma.user.create({ data: { name: 'action-needed' } })).id;
  await upsertSetting(null, 'email_inbox_mode', 'cloudflare');
  await upsertSetting(null, 'email_cf_url', CF);
  await upsertSetting(null, 'email_cf_token', 'fake-token');
  for (const [k, v] of Object.entries({ pushover_user_key: 'fake-user', pushover_app_token: 'fake-app' })) await upsertSetting(userId, k, v);
});
after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

function mail(subject: string, text: string): string {
  return ['From: auto-confirm@amazon.com', 'To: inbox@example.test', `Subject: ${subject}`, 'Date: Mon, 23 Nov 2026 15:00:00 +0000',
    `Message-ID: <${Math.random().toString(36).slice(2)}@mail.example.test>`, 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', '', text].join('\r\n');
}

async function run(id: string, raw: string, again = false) {
  if (!again) inbox.set(id, { raw, receivedAt: new Date().toISOString() });
  pushes.length = 0;
  const lines: string[] = [];
  const grab = (...a: unknown[]) => { lines.push(a.map(String).join(' ')); };
  const [log, err] = [console.log, console.error];
  console.log = grab; console.error = grab;
  try { assert.ok(await runEmailAutoImport(), 'the import ran'); } finally { console.log = log; console.error = err; }
  return { lines, stillInInbox: inbox.has(id) };
}

async function makeOrder(number: string, cost: number) {
  return prisma.order.create({ data: { userId, platform: 'Amazon', orderNumber: number, orderDate: new Date('2026-11-01'), cost, itemDescription: 'Acme Desk Lamp', cancelled: false, locked: false } });
}
const snap = (id: number) => prisma.order.findUniqueOrThrow({ where: { id } });

test('keep-or-cancel question: order untouched, one emergency push, email stays held', async () => {
  const o = await makeOrder('111-2223334-4445556', 40);
  const before = await snap(o.id);
  const raw = mail('Action needed: keep or cancel your Amazon order', [
    'Your Amazon.com order is delayed', 'Order #', '111-2223334-4445556', '', 'Acme Desk Lamp', 'Order total: $40.00', '',
    'Do you still want this item? Please reply by December 6, 2026.', "If we don't hear from you, we will cancel your order.", ''].join('\r\n'));
  await run('q1', raw);
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].get('priority'), '1');
  assert.equal(pushes[0].get('retry'), null);
  const msg = pushes[0].get('message')!;
  assert.match(msg, new RegExp(`order #${o.id} \\(Acme Desk Lamp\\)`));
  assert.match(msg, /Deadline: by Dec 6/);
  assert.match(msg, /Answer the store/);
  assert.ok(!msg.includes('111-2223334') && !msg.includes('40.00'));
  assert.deepEqual(await snap(o.id), before);
  assert.equal(inbox.has('q1'), true, 'held, not deleted');
  // Next poll: still held, no second push.
  await run('q1', raw, true);
  assert.equal(pushes.length, 0, 'deduped by email id');
  assert.deepEqual(await snap(o.id), before);
});

test('unconfirmed cancel subject: held, reported by shape, order untouched', async () => {
  const o = await makeOrder('111-5556667-7778889', 25);
  const before = await snap(o.id);
  escalations.length = 0;
  const r = await run('u1', mail('Need to cancel your Amazon order?', 'To cancel your order, use the link below.\r\nOrder #\r\n111-5556667-7778889\r\n$25.00\r\n'));
  assert.deepEqual(await snap(o.id), before);
  assert.equal(r.stillInInbox, true);
  assert.ok(!r.lines.some(l => /action=cancel/.test(l)), 'no cancel was applied');
});

test('a partial cancel stays partial after a person lowers the order cost to what is left', async () => {
  const o = await makeOrder('111-9990001-4445556', 80);
  const raw = mail('Items canceled', 'Some items in your order were canceled.\r\nOrder #\r\n111-9990001-4445556\r\n\r\nRefund total: $40.00\r\n');
  const first = await run('p2', raw);
  assert.ok(first.lines.some(l => /action=partial-cancel/.test(l)), 'half the cost: partial');
  await prisma.order.update({ where: { id: o.id }, data: { cost: 40 } });
  const second = await run('p2', raw, true);
  assert.ok(second.lines.some(l => /action=partial-cancel/.test(l)), 'still partial');
  assert.equal((await snap(o.id)).cancelled, false, 'the kept item is not cancelled');
  inbox.delete('p2');
});

test('a held partial-cancel email that applied nothing is read again, not marked acted', async () => {
  const o = await makeOrder('111-9990001-1112223', 80);
  const raw = mail('Item canceled', 'Your order has been cancelled for some items. The remaining items will still ship.\r\nOrder #\r\n111-9990001-1112223\r\nRefund total: $20.00\r\n');
  const first = await run('p1', raw);
  assert.ok(first.lines.some(l => /action=partial-cancel/.test(l)), 'first run looked at it');
  assert.equal(first.stillInInbox, true);
  const after1 = await snap(o.id);
  const second = await run('p1', raw, true);
  assert.ok(second.lines.some(l => /action=partial-cancel/.test(l)), 'tried again: nothing was applied the first time');
  assert.deepEqual(await snap(o.id), after1, 'still no write');
  assert.equal(second.stillInInbox, true, 'still held for a person');
  assert.equal(pushes.length, 0, 'a held partial cancel sends no push');
});

test('a forward of the same ask (another email id, same order and deadline) is one push', async () => {
  await makeOrder('222-3334445-5556667', 25);
  const body = (n: string) => ['Do you still want this item?', `Order #${n}`, 'Please reply by December 7, 2026.', ''].join('\r\n');
  await run('f1', mail('Action needed: keep or cancel your Amazon order', body('222-3334445-5556667')));
  assert.equal(pushes.length, 1);
  await run('f2', mail('Fwd: Action needed: keep or cancel your Amazon order', body('222-3334445-5556667')));
  assert.equal(pushes.length, 0, 'same user, order and deadline');
});

const ask = (n: string, day: number) => mail('Action needed: keep or cancel your Amazon order', ['Do you still want this item?', `Order #${n}`, `Please reply by December ${day}, 2026.`, ''].join('\r\n'));

test('an ask for an order not in the tracker yet is pushed once the order is known, and only once', async () => {
  const raw = ask('333-4445556-6677788', 8);
  const first = await run('n1', raw);
  assert.equal(pushes.length, 0, 'no order yet: held, no push');
  assert.equal(first.stillInInbox, true);
  await makeOrder('333-4445556-6677788', 30);
  await run('n1', raw, true);
  assert.equal(pushes.length, 1, 'pushed once its order is known');
  await run('n1', raw, true);
  assert.equal(pushes.length, 0, 'never repeated');
});

test('a push that fails is not recorded and goes out on the next run', async () => {
  await makeOrder('444-5556667-7788899', 30);
  const raw = ask('444-5556667-7788899', 9);
  pushFails = true;
  let first;
  try { first = await run('e1', raw); } finally { pushFails = false; }
  assert.equal(pushes.length, 0);
  assert.ok(first.lines.some(l => /\[email-action-needed\] push failed/.test(l)), 'the failure is logged');
  await run('e1', raw, true);
  assert.equal(pushes.length, 1, 'tried again and sent');
  await run('e1', raw, true);
  assert.equal(pushes.length, 0, 'recorded once sent');
});
