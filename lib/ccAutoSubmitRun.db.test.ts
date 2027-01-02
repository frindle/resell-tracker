// Automatic CardCenter submit against a real SQLite file and FAKE CardCenter calls and alerts. Made-up data only.
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'cc-auto-submit-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
delete process.env.SESSION_SECRET;
delete process.env.EXTENSION_DATA_KEY;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma, upsertSetting } = await import('./db.ts');
const run = await import('./ccAutoSubmitRun.ts');
const { fulfillReservation } = await import('./ccFulfill.ts');
const fulfillRoute = await import('../app/api/cardcenter/fulfill-reservation/route.ts');
const { AUTO_SUBMIT_KEY } = await import('./ccAutoSubmitPlan.ts');
type Deps = import('./ccAutoSubmitRun.ts').Deps;

type Res = { id: number; status: string; expired?: boolean; rate?: number | null; brand?: string; value?: number; quantity?: number; permissions?: Record<string, boolean> };
let reservations: Res[] = [];
let submits: Array<{ id: number; cardIds: number[] }> = [];
let alerts: string[] = [];
let submitMode: 'ok' | 'throw' | 'reject' | 'partial' | 'not_offered' = 'ok';
let listFails = false;
let listCalls = 0;
const wire = (r: Res) => ({ rate: 0.9, brand: 'Acme', value: 50, quantity: 2, expired: false, ...r, ...(r.brand ? {} : {}), brand_: undefined });
const toWire = (r: Res) => { const w = wire(r) as Record<string, unknown>; w.brand = { name: r.brand ?? 'Acme' }; delete w.brand_; if (r.rate === null) delete w.rate; return w; };
const deps: Deps = {
  list: async () => { listCalls++; if (listFails) throw new Error('down'); return reservations.map(toWire); },
  get: async (_u, id) => { const r = reservations.find(x => x.id === id); return r ? toWire(r) : null; },
  submit: async (_u, id, cardIds) => {
    submits.push({ id, cardIds });
    if (submitMode === 'throw') throw new Error('timeout');
    if (submitMode === 'not_offered') return { status: 409, body: { error: 'not_offered' } };
    if (submitMode === 'reject') return { status: 502, body: { error: 'x' } };
    const n = submitMode === 'partial' ? cardIds.length - 1 : cardIds.length;
    await prisma.giftCard.updateMany({ where: { id: { in: cardIds } }, data: { ccSubmittedAt: new Date() } });
    return { status: 200, body: { submitted: n, skipped: 0, overdueAt: null, images: { sent: cardIds, skippedNoPhoto: [], alreadySent: [], failed: [] } } };
  },
  alert: async (_u, text) => { alerts.push(text); },
};

let user = 0, other = 0, ccBuyer = 0, bfmr = 0, seq = 0;
const order = (over: Record<string, unknown> = {}) => prisma.order.create({ data: { userId: user, platform: 'Acme', orderNumber: `O-${++seq}`, orderDate: new Date(), cost: 1, buyerId: ccBuyer, ...over } });
async function cards(orderId: number, n: number, over: Record<string, unknown> = {}, photo = true) {
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const c = await prisma.giftCard.create({ data: { orderId, merchant: 'Acme', value: 50, cardNumber: `C${++seq}`, pin: '1', ...over } });
    if (photo) {
      const a = await prisma.orderAttachment.create({ data: { orderId, filename: `f${seq}`, originalName: 'p', mimeType: 'image/jpeg' } });
      await prisma.giftCardPhoto.create({ data: { giftCardId: c.id, attachmentId: a.id } });
    }
    out.push(c.id);
  }
  return out;
}
const row = (reservationId: number) => prisma.ccPlannedSubmission.findUnique({ where: { reservationId }, include: { cards: true } });
const go = () => run.runAutoSubmitForUser(user, deps);

before(async () => {
  user = (await prisma.user.create({ data: { name: 'U' } })).id;
  other = (await prisma.user.create({ data: { name: 'V' } })).id;
  ccBuyer = (await prisma.buyer.create({ data: { name: 'CardCenter' } })).id;
  bfmr = (await prisma.buyer.create({ data: { name: 'BFMR' } })).id;
});
beforeEach(async () => {
  await prisma.ccPlannedSubmission.deleteMany();
  await prisma.giftCard.deleteMany();
  await prisma.order.deleteMany();
  await upsertSetting(user, AUTO_SUBMIT_KEY, 'true');
  reservations = []; submits = []; alerts = []; submitMode = 'ok'; listFails = false; listCalls = 0;
});
after(() => { rmSync(dir, { recursive: true, force: true }); });

test('setting off: nothing is read, recorded or submitted', async () => {
  await upsertSetting(user, AUTO_SUBMIT_KEY, 'false');
  const o = await order(); await cards(o.id, 2);
  reservations = [{ id: 1, status: 'Pending' }];
  await go();
  assert.equal(listCalls, 0); assert.equal(await prisma.ccPlannedSubmission.count(), 0); assert.equal(submits.length, 0);
  assert.equal((await run.linkByButton(user, 1, [1], deps)).ok, false);
});

test('pending is recorded with its rate; already approved at first sight is ignored; the rate is never overwritten', async () => {
  reservations = [{ id: 1, status: 'Pending', rate: 0.9 }, { id: 2, status: 'Approved' }, { id: 3, status: 'Declined' }];
  await go();
  assert.equal((await row(1))?.rate, 0.9); assert.equal((await row(1))?.status, 'unlinked');
  assert.equal(await row(2), null); assert.equal(await row(3), null);
  reservations[0].rate = 0.95; await go();
  assert.equal((await row(1))?.rate, 0.9);
  reservations = [{ id: 2, status: 'Approved' }]; await go();
  assert.equal(await row(2), null); assert.equal(submits.length, 0);
});

test('no readable rate: recorded as held with one alert, never submitted', async () => {
  reservations = [{ id: 1, status: 'Pending', rate: null }];
  await go(); await go();
  assert.equal((await row(1))?.status, 'held'); assert.equal((await row(1))?.reason, 'rate_unreadable');
  assert.equal(alerts.length, 1);
});

test('link: exactly one order with exactly quantity cards', async () => {
  const a = await order(); const b = await order();
  const ca = await cards(a.id, 2); await cards(b.id, 1);
  reservations = [{ id: 1, status: 'Pending' }];
  await go();
  const r = await row(1);
  assert.equal(r?.status, 'waiting'); assert.equal(r?.orderId, a.id);
  assert.deepEqual(r?.cards.map(c => c.cardId).sort(), ca.sort());
});

test('link: cards that arrive after the reservation link at a later check, with no alert while pending', async () => {
  const o = await order(); await cards(o.id, 1);
  reservations = [{ id: 1, status: 'Pending' }];
  await go();
  assert.equal((await row(1))?.status, 'unlinked'); assert.equal(alerts.length, 0);
  await cards(o.id, 1);
  await go();
  assert.equal((await row(1))?.status, 'waiting');
});

test('link: short and approved alerts once and keeps looking', async () => {
  const o = await order(); await cards(o.id, 1);
  reservations = [{ id: 1, status: 'Pending' }]; await go();
  reservations[0].status = 'Approved';
  await go(); await go();
  assert.equal(alerts.length, 1); assert.equal((await row(1))?.status, 'unlinked');
  await cards(o.id, 1); await go();
  assert.equal(submits.length, 1); assert.equal((await row(1))?.status, 'submitted');
});

test('link: unclear (two orders could each take it) is not guessed, alerts once', async () => {
  const a = await order(); const b = await order();
  await cards(a.id, 2); await cards(b.id, 2);
  reservations = [{ id: 1, status: 'Pending' }];
  await go(); await go();
  assert.equal((await row(1))?.status, 'unlinked'); assert.equal(alerts.length, 1);
});

test('link: cards that are not clear are not candidates (locked, cancelled, other buyer, review, submitted, other brand, other user)', async () => {
  const bad = [await order({ locked: true }), await order({ cancelled: true }), await order({ buyerId: bfmr })];
  for (const o of bad) await cards(o.id, 2);
  const ok = await order();
  await cards(ok.id, 1, { codeSource: 'egift_scrape_review' });
  await cards(ok.id, 1, { ccSubmittedAt: new Date() });
  await cards(ok.id, 1, { merchant: 'Other' });
  await cards(ok.id, 1, { value: 25 });
  const theirs = await prisma.order.create({ data: { userId: other, platform: 'Acme', orderDate: new Date(), cost: 1, buyerId: ccBuyer } });
  await cards(theirs.id, 2);
  reservations = [{ id: 1, status: 'Pending' }]; await go();
  assert.equal((await row(1))?.status, 'unlinked');
});

test('two reservations for the same brand and value never link the same card', async () => {
  const o = await order(); await cards(o.id, 2);
  reservations = [{ id: 1, status: 'Pending' }, { id: 2, status: 'Pending' }];
  await go(); await go();
  const [a, b] = [await row(1), await row(2)];
  assert.deepEqual([a?.status, b?.status].sort(), ['unlinked', 'waiting']);
  assert.equal(await prisma.ccPlannedCard.count(), 2);
  // the database itself refuses a second link of the same card
  const taken = (a?.cards.length ? a : b)!.cards[0].cardId;
  const loser = (a?.cards.length ? b : a)!;
  await assert.rejects(prisma.ccPlannedCard.create({ data: { cardId: taken, plannedId: loser.id } }));
});

test('two linkers racing for the same cards: one wins', async () => {
  const o = await order(); const ids = await cards(o.id, 2);
  const a = await prisma.ccPlannedSubmission.create({ data: { userId: user, reservationId: 1, quantity: 2, rate: 0.9, brand: 'Acme', value: 50 } });
  const b = await prisma.ccPlannedSubmission.create({ data: { userId: user, reservationId: 2, quantity: 2, rate: 0.9, brand: 'Acme', value: 50 } });
  const tx = (p: number) => prisma.$transaction(async t => { await t.ccPlannedCard.createMany({ data: ids.map(cardId => ({ cardId, plannedId: p })) }); });
  const r = await Promise.allSettled([tx(a.id), tx(b.id)]);
  assert.equal(r.filter(x => x.status === 'fulfilled').length, 1);
  assert.equal(await prisma.ccPlannedCard.count(), 2);
});

async function linked(over: Partial<Res> = {}, n = 2) {
  const o = await order(); const ids = await cards(o.id, n);
  reservations = [{ id: 1, status: 'Pending', ...over }]; await go();
  assert.equal((await row(1))?.status, 'waiting');
  return { o, ids };
}

test('pending keeps waiting without an alert', async () => {
  await linked(); await go(); await go();
  assert.equal((await row(1))?.status, 'waiting'); assert.equal(alerts.length, 0); assert.equal(submits.length, 0);
});

test('approved at the same rate submits once, with all its cards', async () => {
  const { ids } = await linked();
  reservations[0].status = 'Approved'; await go();
  assert.equal(submits.length, 1); assert.deepEqual(submits[0].cardIds.sort(), ids.sort());
  assert.equal((await row(1))?.status, 'submitted'); assert.equal(alerts.length, 0);
  await go(); assert.equal(submits.length, 1);
});

test('mail and timer arriving together submit once', async () => {
  await linked(); reservations[0].status = 'Approved';
  await Promise.all([go(), run.runAutoSubmitForReservation(1, deps), go()]);
  assert.equal(submits.length, 1);
});

test('even without the per-user lock only one caller can start the submit', async () => {
  await linked(); reservations[0].status = 'Approved';
  const id = (await row(1))!.id;
  const r = await Promise.all([run.runRow(id, deps), run.runRow(id, deps), run.runRow(id, deps)]);
  assert.equal(submits.length, 1); assert.equal(r.filter(x => x === 'submitted').length, 1);
});

test('an error after submitting is not retried and alerts to check by hand', async () => {
  await linked(); reservations[0].status = 'Approved'; submitMode = 'throw';
  await go(); await go(); await go();
  assert.equal(submits.length, 1);
  const r = await row(1); assert.equal(r?.status, 'held'); assert.equal(r?.reason, 'submit_unclear');
  assert.equal(alerts.length, 1); assert.match(alerts[0], /by hand/);
});

test('a refused submit and a partial submit are reported, never hidden, never retried', async () => {
  await linked(); reservations[0].status = 'Approved'; submitMode = 'reject';
  await go(); await go();
  assert.equal((await row(1))?.reason, 'submit_rejected'); assert.equal(submits.length, 1); assert.equal(alerts.length, 1);
  await prisma.ccPlannedSubmission.deleteMany(); await prisma.giftCard.deleteMany(); alerts = []; submits = []; submitMode = 'partial';
  await linked(); reservations[0].status = 'Approved'; await go();
  assert.equal((await row(1))?.reason, 'partial_submit'); assert.equal(alerts.length, 1);
});

test('rate up and rate down both hold with an alert and free the cards', async () => {
  for (const rate of [0.95, 0.85]) {
    await prisma.ccPlannedSubmission.deleteMany(); await prisma.giftCard.deleteMany(); alerts = [];
    await linked(); reservations[0].status = 'Approved'; reservations[0].rate = rate; await go();
    assert.equal((await row(1))?.reason, 'rate_changed'); assert.equal(submits.length, 0); assert.equal(alerts.length, 1);
    assert.equal(await prisma.ccPlannedCard.count(), 0);
  }
});

test('declined, cancelled and expired hold with an alert', async () => {
  for (const patch of [{ status: 'Declined' }, { status: 'Cancelled' }, { expired: true }]) {
    await prisma.ccPlannedSubmission.deleteMany(); await prisma.giftCard.deleteMany(); alerts = [];
    await linked(); Object.assign(reservations[0], patch); await go();
    assert.equal((await row(1))?.status, 'held'); assert.equal(alerts.length, 1); assert.equal(submits.length, 0);
  }
});

test('a missing picture, a locked order and a submitted card hold', async () => {
  const { o, ids } = await linked(); reservations[0].status = 'Approved';
  await prisma.giftCardPhoto.deleteMany({ where: { giftCardId: ids[0] } });
  await go(); assert.equal((await row(1))?.reason, 'picture_missing'); assert.equal(submits.length, 0);
  await prisma.ccPlannedSubmission.deleteMany(); await prisma.giftCard.deleteMany(); alerts = [];
  const l = await linked(); await prisma.order.update({ where: { id: l.o.id }, data: { locked: true } }); reservations[0].status = 'Approved';
  await go(); assert.equal((await row(1))?.reason, 'order_locked');
  void o;
  await prisma.ccPlannedSubmission.deleteMany(); await prisma.giftCard.deleteMany(); alerts = [];
  const s = await linked(); await prisma.giftCard.update({ where: { id: s.ids[0] }, data: { ccSubmittedAt: new Date() } }); reservations[0].status = 'Approved';
  await go(); assert.equal((await row(1))?.reason, 'card_submitted'); assert.equal(submits.length, 0);
});

test('a reservation that cannot be read now keeps waiting, no alert', async () => {
  const { } = await linked();
  const flaky: Deps = { ...deps, get: async () => { throw new Error('net'); } };
  const id = (await row(1))!.id;
  assert.equal(await run.runRow(id, flaky), 'waiting'); assert.equal(alerts.length, 0);
});

test('the button link wins over an automatic one and refuses a reservation without a rate', async () => {
  const o = await order(); const ids = await cards(o.id, 2);
  reservations = [{ id: 1, status: 'Pending' }, { id: 2, status: 'Pending' }, { id: 3, status: 'Pending', rate: null }, { id: 5, status: 'Pending' }];
  await go();
  assert.equal((await row(1))?.status, 'waiting'); // automatic
  const r = await run.linkByButton(user, 2, ids, deps);
  assert.equal(r.ok, true);
  assert.equal((await row(2))?.status, 'waiting'); assert.equal((await row(2))?.source, 'button');
  assert.equal((await row(1))?.status, 'unlinked');
  assert.deepEqual(await run.linkByButton(user, 5, ids, deps), { ok: false, error: 'card_linked' }); // taken by a button link
  await run.cancelPlan(user, (await row(2))!.id);
  assert.deepEqual(await run.linkByButton(user, 3, ids, deps), { ok: false, error: 'rate_unreadable' });
  reservations.push({ id: 4, status: 'Approved' });
  assert.deepEqual(await run.linkByButton(user, 4, ids, deps), { ok: false, error: 'not_pending' });
});

test('cards submitted by hand first: the plan closes without an alert', async () => {
  const { ids } = await linked(); reservations[0].status = 'Approved';
  await prisma.giftCard.updateMany({ where: { id: { in: ids } }, data: { ccSubmittedAt: new Date() } });
  await go(); const r = await row(1);
  assert.equal(r?.status, 'submitted'); assert.equal(r?.reason, 'submitted_by_hand');
  assert.equal(submits.length, 0); assert.deepEqual(alerts, []);
});

test('the reservation is not offered for the cards: held, one alert, cards free again', async () => {
  const { ids } = await linked(); reservations[0].status = 'Approved'; submitMode = 'not_offered';
  await go(); await go(); const r = await row(1);
  assert.equal(r?.status, 'held'); assert.equal(r?.reason, 'not_offered'); assert.equal(r?.cards.length, 0);
  assert.equal(submits.length, 1); assert.equal(alerts.length, 1);
  assert.equal(await prisma.giftCard.count({ where: { id: { in: ids }, ccSubmittedAt: null, ccReservationId: null } }), ids.length);
});

test('fulfillReservation never lands an automatic submit on another reservation, and two at once submit once', async () => {
  for (const [k, v] of [['cc_email', 'a@example.invalid'], ['cc_password', 'x'], ['cc_session_cookies', 'a=b'], ['cc_session_token', 't'], ['cc_session_expires', String(Date.now() + 600_000)]]) await upsertSetting(user, k, v);
  const o = await order(); const [c] = await cards(o.id, 1, {}, false);
  const posts: unknown[] = []; let offered = 7; const real = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    const p = new URL(String(url)).pathname;
    const reply = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });
    if (p.endsWith('/ParsedCards')) return reply({ cards: [{ brand: {}, value: 50, code: 'x' }], submission: { groups: [{ brand: {}, value: 50, quantity: 1, offers: [{ reservation: { id: offered, rate: 0.9, seller: { id: 1, email: 'e' } } }] }] } });
    if (p === '/Api/Submissions' && init?.method === 'POST') { posts.push(JSON.parse(String(init.body))); return reply({ id: 's', groups: [] }); }
    if (p.startsWith('/Api/Submissions/')) return reply({ id: 's', groups: [] });
    return reply({ quantity: 1 });
  }) as typeof fetch;
  try {
    assert.deepEqual(await fulfillReservation(user, 9, [c], 0.9), { status: 409, body: { error: 'not_offered' } });
    assert.equal(posts.length, 0);
    assert.equal((await prisma.giftCard.findUnique({ where: { id: c } }))?.ccReservationId, null, 'the card is not tied to it');
    offered = 9;
    const [a, b] = await Promise.all([fulfillReservation(user, 9, [c], 0.9), fulfillReservation(user, 9, [c])]);
    assert.deepEqual([a.status, b.status, posts.length], [200, 200, 1]);
    assert.deepEqual([(a.body as { submitted: number }).submitted, (b.body as { submitted: number }).submitted], [1, 0]);
  } finally { globalThis.fetch = real; await prisma.setting.deleteMany({ where: { key: { startsWith: 'cc_' }, NOT: { key: AUTO_SUBMIT_KEY } } }); }
});

test('fulfillReservation gives the old route replies', async () => {
  const o = await order(); const [c1] = await cards(o.id, 1);
  assert.deepEqual(await fulfillReservation(user, 9, [c1]), { status: 400, body: { error: 'CardCenter credentials not configured' } });
  await upsertSetting(user, 'cc_email', 'a@example.invalid'); await upsertSetting(user, 'cc_password', 'x');
  assert.deepEqual(await fulfillReservation(user, 9, [c1 + 999]), { status: 403, body: { error: 'Invalid card IDs' } });
  const [rv] = await cards(o.id, 1, { codeSource: 'egift_scrape_review' });
  assert.equal((await fulfillReservation(user, 9, [rv])).status, 409);
  await prisma.giftCard.update({ where: { id: c1 }, data: { ccSubmittedAt: new Date() } });
  assert.deepEqual(await fulfillReservation(user, 9, [c1]), { status: 200, body: { submitted: 0, skipped: 1, overdueAt: null } });
  await prisma.order.update({ where: { id: o.id }, data: { locked: true } });
  const [c3] = await cards(o.id, 1);
  assert.deepEqual(await fulfillReservation(user, 9, [c3]), { status: 409, body: { error: 'Order is locked' } });
  // the route hands the same reply through
  (globalThis as { __testCookies?: Record<string, string> }).__testCookies = { resell_uid: String(user) };
  const res = await fulfillRoute.POST(new Request('http://internal.invalid/x', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reservationId: 9, cardIds: [c3] }) }) as never);
  assert.equal(res.status, 409); assert.deepEqual(await res.json(), { error: 'Order is locked' });
  const bad = await fulfillRoute.POST(new Request('http://internal.invalid/x', { method: 'POST', body: JSON.stringify({}) }) as never);
  assert.equal(bad.status, 400);
});
