// Money missing and its alerts against a real SQLite file, a fake Pushover and a fake email queue (local HTTP servers that work,
// refuse, or never answer), and a real second process as the restart. Made-up data only; the real Pushover is never called.
// Run with `npm run test:money-alerts-db`.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'money-alerts-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
delete process.env.SESSION_SECRET;
delete process.env.EXTENSION_DATA_KEY;
delete process.env.OWNER_USER_ID;
delete process.env.DIGEST_QUEUE_URL;
delete process.env.DIGEST_QUEUE_TOKEN;
process.env.PUSHOVER_TIMEOUT_MS = '250';
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

type Mode = 'ok' | 'fail' | 'hang';
type Push = { user: string; title: string; message: string; priority: string | null };
let mode: Mode = 'ok', queue = 200;
let pushes: Push[] = [];
let emails: { day: string; lines: string[] }[] = [];

async function serve(handle: (url: string, body: string, end: (status: number, body: string) => void) => void): Promise<{ s: Server; url: string }> {
  const s = createServer((req, res) => {
    let b = '';
    req.on('data', c => { b += c; });
    req.on('end', () => handle(req.url ?? '', b, (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(body); }));
  });
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
  return { s, url: `http://127.0.0.1:${(s.address() as AddressInfo).port}` };
}
const pushover = await serve((url, body, end) => {
  if (mode === 'hang') return; // accepts and never answers
  if (mode === 'fail') return end(400, '{"status":0,"errors":["application token is invalid"]}');
  const p = new URLSearchParams(body);
  if (url.endsWith('/messages.json')) pushes.push({ user: p.get('user')!, title: p.get('title') ?? '', message: p.get('message')!, priority: p.get('priority') });
  end(200, '{"status":1}');
});
const digest = await serve((_url, body, end) => { if (queue === 200) emails.push(JSON.parse(body) as { day: string; lines: string[] }); end(queue, '{}'); });
process.env.PUSHOVER_API_BASE = pushover.url;

const { prisma, upsertSetting, getSetting } = await import('./db.ts');
const { runMoneyAlerts, openMoney, closeMoney } = await import('./moneyAlerts.ts');
const { loadMoneyMissing } = await import('./moneyMissingDb.ts');
const { loadDisputes, syncBgDisputes } = await import('./bgDisputesRun.ts');
const { loadAlertHealth, recordCheck } = await import('./alertHealth.ts');
const { runDigestLines } = await import('./digestRunner.ts');
const list = await import('../app/api/money-missing/route.ts');
const closeRoute = await import('../app/api/money-missing/close/route.ts');
const reopenRoute = await import('../app/api/money-missing/reopen/route.ts');
const healthRoute = await import('../app/api/alerts/health/route.ts');
const testRoute = await import('../app/api/alerts/test/route.ts');

const NOW = new Date('2026-06-17T19:00:00Z'); // Wednesday, noon in LA
const plus = (h: number) => new Date(NOW.getTime() + h * 3600_000);
const ago = (d: number) => plus(-24 * d);
const DAY = 24;
let seq = 0;
let owner = 0, other = 0, group = 0, theirGroup = 0;

const as = (uid: number | null) => { (globalThis as { __testCookies?: Record<string, string> }).__testCookies = uid == null ? {} : { resell_uid: String(uid) }; };
const post = (body: unknown) => new Request('http://internal.invalid/x', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) as never;
const sale = (userId: number | null, over: Record<string, unknown> = {}) =>
  prisma.order.create({ data: { userId, platform: 'Acme', orderNumber: `ORD-${++seq}`, orderDate: ago(60), cost: 90, salePrice: 100, bgExpectedPayout: 100, buyerId: userId === other ? theirGroup : group, ...over } });
const setKeys = async (uid: number, name: string) => { await upsertSetting(uid, 'pushover_user_key', `u-${name}`); await upsertSetting(uid, 'pushover_app_token', `t-${name}`); };
const keysOf = async (uid: number, now = NOW) => (await openMoney(uid, now)).items.map(i => i.key).sort();
const restart = (now: Date) => promisify(execFile)(process.execPath, ['--experimental-strip-types', '--import', './lib/books/testsupport/route-register.mjs', '--input-type=module', '-e',
  `const { runMoneyAlerts } = await import('./lib/moneyAlerts.ts'); await runMoneyAlerts(new Date('${now.toISOString()}')); process.exit(0);`], { env: process.env });

before(async () => {
  owner = (await prisma.user.create({ data: { name: 'Owner' } })).id;
  other = (await prisma.user.create({ data: { name: 'Other' } })).id;
  group = (await prisma.buyer.create({ data: { name: 'Group A' } })).id;
  theirGroup = (await prisma.buyer.create({ data: { name: 'Group B' } })).id;
});
beforeEach(async () => {
  mode = 'ok'; queue = 200; pushes = []; emails = [];
  delete process.env.DIGEST_QUEUE_URL; delete process.env.DIGEST_QUEUE_TOKEN;
  await prisma.order.deleteMany(); await prisma.moneyAlertItem.deleteMany(); await prisma.alertChannel.deleteMany(); await prisma.alertCheck.deleteMany(); await prisma.setting.deleteMany();
});
after(async () => { await prisma.$disconnect(); for (const x of [pushover, digest]) { x.s.closeAllConnections(); x.s.close(); } rmSync(dir, { recursive: true, force: true }); });

test('the first run is one summary for the whole backlog of 1,100 orders; a restart repeats nothing; a new item is one message', async () => {
  await setKeys(owner, 'own');
  await prisma.order.createMany({ data: Array.from({ length: 1100 }, (_, i) => ({ userId: owner, platform: 'Acme', orderNumber: `B-${i}`, orderDate: ago(40 + i), cost: 90, salePrice: 100, bgExpectedPayout: 100, buyerId: group })) });
  await runMoneyAlerts(NOW);
  assert.equal(pushes.length, 1);
  assert.match(pushes[0].title, /\$110,000\.00/);
  assert.equal(await prisma.moneyAlertItem.count({ where: { userId: owner, toldAt: { not: null } } }), 1100);

  await restart(plus(1));
  await restart(plus(DAY));
  assert.equal(pushes.length, 1);

  const o = await sale(owner);
  await sale(owner, { bgPaidAmount: 70, bgPaidAt: ago(3) });
  await restart(plus(DAY + 1));
  await runMoneyAlerts(plus(DAY + 2));
  assert.equal(pushes.length, 2);
  assert.match(pushes[1].title, /2 new, \$130\.00/);
  assert.match(pushes[1].message, new RegExp(`#${o.id} Group A: sold, never paid, \\$100\\.00`));
  assert.ok(!pushes[1].message.includes(o.orderNumber!), 'no order number in a push');
});

test('Pushover refuses, then never answers, then works: the message goes out once, and the health line says what happened', async () => {
  await setKeys(owner, 'own');
  await sale(owner);
  mode = 'fail';
  await runMoneyAlerts(NOW);
  let h = await loadAlertHealth(owner);
  assert.equal(h.channels[0].working, false);
  assert.match(h.channels[0].lastError!, /application token is invalid/);
  assert.equal(h.checks.find(c => c.name === 'money')!.lastError, null, 'the check itself ran');
  assert.equal(h.banner?.title, 'Alerts cannot reach you');
  mode = 'hang';
  await runMoneyAlerts(plus(1));
  assert.match((await loadAlertHealth(owner)).channels[0].lastError!, /did not answer in time/);
  assert.equal(await prisma.moneyAlertItem.count({ where: { toldAt: { not: null } } }), 0);
  mode = 'ok';
  await runMoneyAlerts(plus(2));
  await runMoneyAlerts(plus(3));
  assert.equal(pushes.length, 1);
  h = await loadAlertHealth(owner);
  assert.equal(h.channels[0].working, true);
  assert.ok(h.channels[0].lastFailureAt);
});

test('a send that fails after the key check passed is not marked as told', async () => {
  await setKeys(owner, 'own');
  await runMoneyAlerts(NOW); // nothing owed: no message, and what comes later is new
  assert.equal(pushes.length, 0);
  await sale(owner);
  mode = 'fail'; // the channel worked a moment ago, so it is not asked first
  await runMoneyAlerts(plus(1));
  assert.equal(await prisma.moneyAlertItem.count({ where: { toldAt: { not: null } } }), 0);
  mode = 'ok';
  await runMoneyAlerts(plus(2));
  assert.equal(pushes.length, 1);
  assert.match(pushes[0].title, /1 new/);
});

test('urgent message before the claim window closes, once; weekly total on Monday, once', async () => {
  await setKeys(owner, 'own');
  const bg = (await prisma.buyer.create({ data: { name: 'BuyingGroup.com' } })).id;
  await sale(owner, { buyerId: bg, bgPaidAmount: 70, bgPaidAt: ago(8) }); // window ends in 6 days: Tuesday the 23rd
  await runMoneyAlerts(NOW);
  assert.deepEqual(pushes.map(p => p.priority), ['0']);
  await runMoneyAlerts(plus(2 * DAY));
  assert.equal(pushes.length, 1);
  await runMoneyAlerts(plus(3 * DAY));
  await restart(plus(3 * DAY + 1));
  assert.deepEqual(pushes.map(p => p.priority), ['0', '1']);
  await runMoneyAlerts(plus(5 * DAY));
  await runMoneyAlerts(plus(6 * DAY));
  assert.equal(pushes.length, 3);
  assert.match(pushes[2].title, /^Still owed: \$30\.00/);
});

test('an item leaves when it is paid, when a claim settles it, or when the user closes it, and only then', async () => {
  const [a, b, c, d] = [await sale(owner), await sale(owner, { lost: true }), await sale(owner), await sale(owner, { orderDate: ago(900) })];
  assert.equal((await keysOf(owner)).length, 4);
  await prisma.order.update({ where: { id: a.id }, data: { bgPaidAmount: 100, bgPaidAt: NOW } });
  await prisma.order.update({ where: { id: b.id }, data: { bgClaimId: 'CL-1', bgClaimPaidAmount: 60 } }); // less than expected, still final
  assert.deepEqual(await keysOf(owner), [`order:${c.id}:unpaid`, `order:${d.id}:unpaid`]);
  assert.equal(await closeMoney(owner, [`order:${c.id}:unpaid`], 'written_off', NOW), 1);
  assert.deepEqual(await keysOf(owner), [`order:${d.id}:unpaid`]);
  assert.deepEqual((await openMoney(owner, plus(DAY * 400))).items.map(i => i.key), [`order:${d.id}:unpaid`]);
});

test('each user sees, hears about and closes only their own items', async () => {
  await setKeys(owner, 'own'); await setKeys(other, 'oth');
  const mine = await sale(owner), theirs = await sale(other), untagged = await sale(null);
  await runMoneyAlerts(NOW);
  const to = (u: string) => pushes.filter(p => p.user === u);
  assert.equal(to('u-own').length, 1); assert.equal(to('u-oth').length, 1);
  assert.match(to('u-own')[0].title, /\$200\.00/); // theirs plus the untagged one, as in the daily email
  assert.match(to('u-oth')[0].title, /\$100\.00/);

  type Body = { items: { key: string; orderNumber: string }[]; closed: { key: string }[]; report: { total: { cents: number } } };
  const get = async (uid: number | null) => { as(uid); const r = await list.GET(); return { status: r.status, body: await r.json() as Body }; };
  const o = await get(other);
  assert.deepEqual(o.body.items.map(i => i.key), [`order:${theirs.id}:unpaid`]);
  assert.equal(o.body.report.total.cents, 10000);
  assert.ok(!JSON.stringify(o.body).includes(mine.orderNumber!));
  assert.ok(!(await get(owner)).body.items.some(i => i.key.includes(`:${theirs.id}:`)));

  // Closing, or putting back, another user's item by its key does nothing.
  as(other);
  assert.deepEqual(await (await closeRoute.POST(post({ keys: [`order:${mine.id}:unpaid`, `order:${untagged.id}:unpaid`], as: 'settled' }))).json(), { closed: 0 });
  assert.equal((await get(owner)).body.items.length, 2);
  assert.equal(await prisma.moneyAlertItem.count({ where: { userId: other, itemKey: `order:${mine.id}:unpaid` } }), 0);
  as(owner);
  assert.deepEqual(await (await closeRoute.POST(post({ keys: [`order:${mine.id}:unpaid`], as: 'settled' }))).json(), { closed: 1 });
  as(other);
  assert.deepEqual(await (await reopenRoute.POST(post({ keys: [`order:${mine.id}:unpaid`] }))).json(), { reopened: 0 });
  assert.deepEqual((await get(owner)).body.closed.map(c => c.key), [`order:${mine.id}:unpaid`]);
  as(owner);
  assert.deepEqual(await (await reopenRoute.POST(post({ keys: [`order:${mine.id}:unpaid`] }))).json(), { reopened: 1 });
  await runMoneyAlerts(plus(DAY));
  assert.equal(pushes.length, 2, 'put back: told before, not told again');

  // Signed out: nothing.
  assert.equal((await get(null)).status, 401);
  as(null);
  assert.equal((await closeRoute.POST(post({ keys: ['x'], as: 'settled' }))).status, 401);
  assert.equal((await healthRoute.GET()).status, 401);
  assert.equal((await testRoute.POST(post({ channel: 'pushover' }))).status, 401);
  as(other);
  assert.equal((await testRoute.POST(post({ channel: 'digest' }))).status, 403);
  assert.deepEqual((await (await healthRoute.GET()).json() as { channels: { channel: string }[] }).channels.map(c => c.channel), ['pushover']);
});

test('the list and the report write nothing', async () => {
  await setKeys(owner, 'own');
  await sale(owner); await sale(owner, { lost: true });
  const dump = async () => JSON.stringify([await prisma.order.findMany(), await prisma.setting.findMany(), await prisma.moneyAlertItem.findMany(), await prisma.alertChannel.findMany(), await prisma.alertCheck.findMany(), await prisma.groupClaim.findMany()]);
  const was = await dump();
  as(owner);
  assert.equal((await list.GET()).status, 200);
  await loadMoneyMissing(owner, NOW);
  assert.equal(await dump(), was);
  assert.equal(pushes.length, 0);
});

test('one user\'s broken Pushover does not stop the next user\'s message', async () => {
  await setKeys(other, 'oth');
  await sale(owner); await sale(other);
  await runMoneyAlerts(NOW);
  assert.deepEqual(pushes.map(p => p.user), ['u-oth']);
  const h = await loadAlertHealth(owner);
  assert.equal(h.banner?.title, 'Alerts cannot reach you');
  assert.match(h.banner!.lines.join(' '), /Add your Pushover user key.*DIGEST_QUEUE_URL/);
  assert.equal((await loadAlertHealth(other)).banner?.lines.some(l => /Phone/.test(l)) ?? false, false);
});

test('Pushover down: the daily email carries the count, privately, once; Pushover back: not told again', async () => {
  process.env.DIGEST_QUEUE_URL = digest.url; process.env.DIGEST_QUEUE_TOKEN = 'q';
  await setKeys(owner, 'own');
  const o = await sale(owner); await sale(other);
  mode = 'fail';
  await runMoneyAlerts(NOW);
  assert.equal(await runDigestLines(plus(1)), null);
  const today = () => emails.filter(e => e.day === '2026-06-17').at(-1)!.lines.filter(l => /Money missing/.test(l));
  assert.match(today()[0], /1 new item\b.*Phone alerts are not working/);
  assert.ok(!/\$|Group A/.test(today()[0]) && !today()[0].includes(o.orderNumber!));
  assert.equal((await prisma.moneyAlertItem.findFirstOrThrow({ where: { userId: owner } })).toldVia, 'digest');
  await runDigestLines(plus(2));
  assert.equal(today().length, 1, 'the same day keeps its line when it is posted again');
  await runDigestLines(plus(DAY + 1));
  assert.ok(!emails.filter(e => e.day === '2026-06-18').at(-1)!.lines.some(l => /new item/.test(l)));
  assert.equal((await loadAlertHealth(owner)).banner?.title === 'Alerts cannot reach you', false);
  mode = 'ok';
  await runMoneyAlerts(plus(DAY + 2));
  assert.equal(pushes.length, 0);
});

test('the daily email down: after 3 hours its alerts go to the phone, once a day', async () => {
  process.env.DIGEST_QUEUE_URL = digest.url; process.env.DIGEST_QUEUE_TOKEN = 'q';
  await setKeys(owner, 'own');
  await sale(owner, { overdueAt: ago(20) });
  await runMoneyAlerts(NOW);
  pushes = [];
  queue = 503; // the queue has no key yet: used to be dropped without a word
  assert.match((await runDigestLines(NOW))!, /503/);
  await runDigestLines(plus(2));
  assert.equal(pushes.length, 0);
  await runDigestLines(plus(4));
  await runDigestLines(plus(5));
  const h = await loadAlertHealth(owner);
  assert.equal(h.channels[1].working, false);
  assert.match(h.channels[1].lastError!, /503/);
  assert.equal(pushes.filter(p => /Daily email is not working/.test(p.title)).length, pushes.length);
  assert.equal(pushes.length, 1);
  queue = 200;
  assert.equal(await runDigestLines(plus(6)), null);
  assert.equal((await loadAlertHealth(owner)).channels[1].working, true);
});

test('the test button sends with the saved keys and reports the failure in words', async () => {
  as(owner);
  let j = await (await testRoute.POST(post({ channel: 'pushover' }))).json() as { ok: boolean; error: string };
  assert.equal(j.ok, false);
  await setKeys(owner, 'own');
  j = await (await testRoute.POST(post({ channel: 'pushover' }))).json() as { ok: boolean; error: string };
  assert.equal(j.ok, true);
  assert.equal(pushes[0].title, 'Test alert');
  mode = 'hang';
  j = await (await testRoute.POST(post({ channel: 'pushover' }))).json() as { ok: boolean; error: string };
  assert.equal(j.error, 'Pushover did not answer in time');
});

test('a check that has not run in a day raises the banner although the channel works', async () => {
  await setKeys(owner, 'own');
  await runMoneyAlerts(NOW);
  await recordCheck(0, 'deadlines', null, plus(24));
  assert.equal((await loadAlertHealth(owner, plus(1), 1e9)).banner, null);
  const b = (await loadAlertHealth(owner, plus(25), 1e9)).banner!;
  assert.equal(b.title, 'An alert check has stopped');
  assert.match(b.lines[0], /^Money missing check: last finished/);
});

test('refunds, cancelled orders still charged, portal cash back and card rewards come from the bank rows', async () => {
  const card = (await prisma.creditCard.create({ data: { userId: owner, name: 'Test Card' } })).id;
  const acct = (await prisma.bankAccount.create({ data: { userId: owner, provider: 'ofx', providerAccountId: 'a1', name: 'Test Card', kind: 'credit', creditCardId: card } })).id;
  const paid = { cardId: card, salePriceSynced: true, bgPaidAmount: 100, bgPaidAt: ago(150), orderDate: ago(200) };
  const txn = async (d: number, amountCents: number, kind: string, refId: number, note: string | null = null) => {
    const t = await prisma.bankTransaction.create({ data: { userId: owner, bankAccountId: acct, providerTxnId: `t${++seq}`, postedDate: ago(d).toISOString().slice(0, 10), amountCents, description: 'TEST', source: 'ofx', matchStatus: 'matched' } });
    await prisma.bankMatch.create({ data: { userId: owner, txnId: t.id, kind, refId, amountCents: Math.abs(amountCents), note } });
  };
  const cancelled = await sale(owner, { cardId: card, cancelled: true, orderDate: ago(200) });
  await txn(199, -9000, 'order_charge', cancelled.id);
  const portal = await sale(owner, { ...paid, portalCashback: 12 });
  const a = await sale(owner, { ...paid, cashbackAmount: 10 }), b = await sale(owner, { ...paid, cashbackAmount: 10 });
  const fresh = await sale(owner, { ...paid, cashbackAmount: 10 });
  await txn(180, -9000, 'order_charge', a.id);
  await txn(170, 1000, 'cashback', a.id);
  await txn(16, -9000, 'order_charge', b.id);
  await txn(15, -9000, 'order_charge', fresh.id); // its reward can still post
  // Half of it is charged, and that half's reward is in: nothing is short yet.
  const half = await sale(owner, { ...paid, cost: 200, cashbackAmount: 10 });
  await txn(16, -10000, 'order_charge', half.id);
  await txn(10, 500, 'cashback', half.id);
  // A reward credit no order's saved cash back explains, and one that is only just in.
  const loose = (d: number) => prisma.bankTransaction.create({ data: { userId: owner, bankAccountId: acct, providerTxnId: `loose${d}`, postedDate: ago(d).toISOString().slice(0, 10), amountCents: 777, description: 'MANUAL REWARDS REDEMPTION', source: 'ofx', matchStatus: 'unmatched' } });
  const odd = await loose(6);
  await loose(5);
  // A second card whose second order has no bank charge: nothing says a reward is due, so it is not called missing.
  const late = (await prisma.creditCard.create({ data: { userId: owner, name: 'Late Card' } })).id;
  const lateAcct = (await prisma.bankAccount.create({ data: { userId: owner, provider: 'ofx', providerAccountId: 'a2', name: 'Late Card', kind: 'credit', creditCardId: late } })).id;
  const c = await sale(owner, { ...paid, cardId: late, cashbackAmount: 10 });
  await sale(owner, { ...paid, cardId: late, cashbackAmount: 10 });
  const credit = await prisma.bankTransaction.create({ data: { userId: owner, bankAccountId: lateAcct, providerTxnId: 'late', postedDate: ago(170).toISOString().slice(0, 10), amountCents: 1000, description: 'TEST', source: 'ofx', matchStatus: 'matched' } });
  await prisma.bankMatch.create({ data: { userId: owner, txnId: credit.id, kind: 'cashback', refId: c.id, amountCents: 1000 } });
  const back = await sale(owner, { ...paid });
  const r = await prisma.orderReturn.create({ data: { orderId: back.id, itemName: 'Kettle', quantity: 1, status: 'requested', requestedAt: ago(100) } });
  const { items, failed } = await loadMoneyMissing(owner, NOW);
  assert.deepEqual(failed, []);
  assert.deepEqual(items.map(i => [i.key, i.amountCents]).sort(), [[`cancel:${cancelled.id}`, 9000], [`portal:${portal.id}`, 1200], [`refund:${r.id}`, 9000], [`reward:${b.id}`, 1000], [`reward-row:${odd.id}`, null]].sort());
  assert.match(items.find(i => i.orderId === b.id)!.detail, /\$10\.00 cash back saved, but the card has paid \$0\.00 of it/);
  assert.match(items.find(i => i.key === `reward-row:${odd.id}`)!.detail, /^A \$7\.77 card reward on /);
  assert.ok(!(await getSetting(owner, 'x')));
  assert.deepEqual((await loadMoneyMissing(other, NOW)).items, []);
});

test('a filed dispute shows on the short payment, and its new status is told once, after a failed push too', async () => {
  await setKeys(owner, 'owner');
  const bg = (await prisma.buyer.create({ data: { name: 'BuyingGroup.com' } })).id;
  const o = await sale(owner, { buyerId: bg, bgPaidAmount: 90, bgPaidAt: ago(5) });
  const reply = (status: string) => ({ results: [{ dispute_id: 'DS-1', order_id: 'R-1', status }] });
  const item = async () => (await loadMoneyMissing(owner, NOW)).items.find(i => i.orderId === o.id)!;
  assert.ok((await item()).deadline);
  await syncBgDisputes(owner, reply('Requested'), () => o.id);
  assert.match((await item()).detail, /\nDispute: requested, first seen \d{4}-\d\d-\d\d\.$/);
  assert.equal((await item()).deadline, null);
  assert.equal(pushes.length, 0);
  mode = 'fail';
  await syncBgDisputes(owner, reply('Accepted'), () => o.id);
  mode = 'ok';
  await syncBgDisputes(owner, reply('Accepted'), () => o.id);
  await syncBgDisputes(owner, reply('Accepted'), () => o.id);
  assert.deepEqual(pushes.map(p => p.message), [`Order ${o.id}: your price dispute is now accepted.`]);
  assert.match((await item()).detail, /\nDispute: accepted, first seen [\d-]+\.$/);
  assert.deepEqual(await loadDisputes(other), {});
});

test('a card reward linked to an order on another card is named on the short order, and nothing is moved', async () => {
  const mkCard = async (name: string, pid: string) => {
    const id = (await prisma.creditCard.create({ data: { userId: owner, name } })).id;
    const acct = (await prisma.bankAccount.create({ data: { userId: owner, provider: 'ofx', providerAccountId: pid, name, kind: 'credit', creditCardId: id } })).id;
    return { id, acct };
  };
  const x = await mkCard('Stray X', 'sx'), y = await mkCard('Stray Y', 'sy');
  const base = { salePriceSynced: true, bgPaidAmount: 100, bgPaidAt: ago(150), orderDate: ago(200) };
  const a1 = await sale(owner, { ...base, cardId: x.id, cashbackAmount: 10 }), a2 = await sale(owner, { ...base, cardId: x.id, cashbackAmount: 10 });
  const y1 = await sale(owner, { ...base, cardId: y.id, cashbackAmount: 10 });
  const txn = async (acct: number, d: number, amountCents: number, refId: number, kind = 'cashback') => {
    const t = await prisma.bankTransaction.create({ data: { userId: owner, bankAccountId: acct, providerTxnId: `s${++seq}`, postedDate: ago(d).toISOString().slice(0, 10), amountCents, description: 'TEST', source: 'ofx', matchStatus: 'matched' } });
    await prisma.bankMatch.create({ data: { userId: owner, txnId: t.id, kind, refId, amountCents: Math.abs(amountCents) } });
  };
  await txn(x.acct, 180, -9000, a2.id, 'order_charge');
  await txn(x.acct, 170, 1000, a1.id);
  await txn(x.acct, 169, 476, y1.id);
  const item = (await loadMoneyMissing(owner, NOW)).items.find(i => i.key === `reward:${a2.id}`)!;
  assert.equal(item.amountCents, 1000);
  assert.match(item.detail, new RegExp(`\\$4\\.76 of this card's reward is linked to order ${y1.id}, which is on another card\\.$`));
  assert.equal((await prisma.bankMatch.count({ where: { userId: owner, refId: y1.id, kind: 'cashback' } })), 1);
});
