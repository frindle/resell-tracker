// Buy today through its real route handlers against a real SQLite file, with the groups' answers faked. Mostly tries to
// break the rule that one person never sees or uses another's orders, cards, sign-ins or caps.
// Run with `npm run test:buy-today-db` (stubs next/headers; see lib/books/testsupport).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'buy-today-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
delete process.env.SESSION_SECRET;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

// Every request the app makes is listed, and only BFMR answers: a store visit would fail the last test.
const asked: { url: string; key: string | null }[] = [];
const DEALS = [
  { slug: 'kettle', title: 'Acme Kettle 1.7L Gooseneck Electric', retail_price: 100, payout_price: 110, is_reservation_closed: false, is_bundle: false, closing_at: null, store: 'Walmart', upc: '012345678905' },
  { slug: 'mixer', title: 'Globex Stand Mixer 5qt Red', retail_price: 200, payout_price: 212, is_reservation_closed: false, is_bundle: false, closing_at: null, store: 'Costco', upc: '012345678912' },
];
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  asked.push({ url, key: new Headers(init?.headers).get('API-KEY') });
  const u = new URL(url);
  if (u.hostname !== 'api.bfmr.com') return new Response('no', { status: 503 });
  const slug = u.pathname.match(/\/deals\/(.+)$/)?.[1];
  const bare = DEALS.map(({ store: _s, upc: _u, ...d }) => { void _s; void _u; return d; });
  if (!slug) return Response.json({ deals: bare });
  const d = DEALS.find(x => x.slug === slug)!;
  return Response.json({ deal: { ...d, items: [{ id: '1', name: d.title, upc: [d.upc], retailer_links: [{ retailer: d.store, url: 'url' in d ? String(d.url) : `https://shop.example/${slug}`, in_stock: true }] }] } });
}) as typeof fetch;

const { prisma, upsertSetting, getSetting } = await import('../db.ts');
const { GET } = await import('../../app/api/buy-today/route.ts');
const settings = await import('../../app/api/buy-today/settings/route.ts');
const cancels = await import('../../app/api/buy-today/cancels/route.ts');
const { POST: cancelPost, DELETE: cancelUndo } = await import('../../app/api/orders/[id]/cancel/route.ts');
const { recordBfmrDeals, recordBgDeals } = await import('../dealPriceHistoryDb.ts');
const { NextRequest } = await import('next/server.js');
const { POST: checkPost } = await import('../../app/api/buy-today/check/route.ts');
const { GET: commandsGet } = await import('../../app/api/extension/commands/route.ts');
const { PATCH: commandPatch } = await import('../../app/api/extension/commands/[id]/route.ts');
const { PLAN_RESULT_HANDLERS } = await import('../planResultHandlers.ts');
const { currentPlans } = await import('../stepPlanLoaded.ts');
const { noteNegotiation } = await import('../extensionNegotiationDb.ts');
import type { BuyToday, SettingsView } from './load.ts';

after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

const as = (uid: number | null) => { (globalThis as { __testCookies?: Record<string, string> }).__testCookies = uid ? { resell_uid: String(uid) } : {}; };
const list = async (uid: number, headers?: Record<string, string>): Promise<BuyToday> => {
  as(uid);
  const r = await GET(new Request('http://internal.invalid/api/buy-today', { headers }));
  assert.equal(r.status, 200);
  return r.json();
};
const put = async (uid: number, prefs: unknown): Promise<SettingsView> => {
  as(uid);
  const r = await settings.PUT(new Request('http://internal.invalid/api/buy-today/settings', { method: 'PUT', body: JSON.stringify({ prefs }) }));
  assert.equal(r.status, 200);
  return r.json();
};
let seq = 0;
async function person(name: string, opts: { key?: boolean } = {}) {
  const u = await prisma.user.create({ data: { name } });
  const card = await prisma.creditCard.create({ data: { userId: u.id, name: `${name} Visa`, rewardsRate: 2 } });
  if (opts.key !== false) { await upsertSetting(u.id, 'bfmr_api_key', `key-${name}`); await upsertSetting(u.id, 'bfmr_api_secret', 's'); }
  return { id: u.id, name, card: card.id };
}
const on = { stores: { walmart: true, costco: true }, costco: 'member' };
const order = (userId: number, o: Record<string, unknown> = {}) => prisma.order.create({ data: {
  userId, platform: 'Walmart', orderNumber: `T-${++seq}`, orderDate: new Date(new Date().toISOString().slice(0, 10)), orderedAt: new Date(Date.now() - 3_600_000), cost: 50, itemDescription: `Unrelated Thing ${seq}`, ...o,
} });

test('no session: nothing, whatever the headers say', async () => {
  const a = await person('Anon Target');
  as(null);
  const h = { 'X-Extension-User-Id': String(a.id), 'x-user-id': String(a.id) };
  assert.equal((await GET(new Request(`http://internal.invalid/api/buy-today?userId=${a.id}`, { headers: h }))).status, 401);
  assert.equal((await settings.GET()).status, 401);
  assert.equal((await settings.PUT(new Request('http://internal.invalid/x', { method: 'PUT', headers: h, body: JSON.stringify({ prefs: {} }) }))).status, 401);
  assert.equal((await cancels.POST(new Request('http://internal.invalid/x', { method: 'POST', headers: h, body: JSON.stringify({ orderId: 1 }) }))).status, 401);
});

test('two people get their own lists: own key, own card, own memberships', async () => {
  const a = await person('Alpha'), b = await person('Bravo');
  await put(a.id, on);
  await put(b.id, { ...on, costco: 'none' });
  const la = await list(a.id), lb = await list(b.id, { 'X-Extension-User-Id': String(a.id) });
  // Costco makes 2 x (212 - 200 + 4) = 32, Walmart 2 x (110 - 100 + 2) = 24.
  assert.deepEqual(la.rows.map(r => [r.store, r.card.id, r.profitTotal]), [['Costco', a.card, 32], ['Walmart', a.card, 24]]);
  assert.deepEqual(lb.rows.map(r => [r.store, r.card.id]), [['Walmart', b.card]]);
  assert.equal(lb.blocked[0].reasons[0].code, 'membership');
  assert.ok(!JSON.stringify(lb).includes('Alpha') && !JSON.stringify(la).includes('Bravo'));
  assert.deepEqual([...new Set(asked.map(x => x.key))].sort(), ['key-Alpha', 'key-Bravo']);
});

test("someone without a group sign-in gets no deals from another person's", async () => {
  const a = await person('NoKey', { key: false });
  await put(a.id, on);
  const l = await list(a.id);
  assert.deepEqual([l.rows.length, l.blocked.length], [0, 0]);
  assert.equal(l.groups.find(g => g.group === 'bfmr')!.state, 'off');
});

test("one person's orders, debts and cancels do not change another's list", async () => {
  const a = await person('Quiet'), b = await person('Busy');
  await put(a.id, { ...on, groupCaps: { bfmr: 1000 } }); await put(b.id, on);
  await order(b.id); await order(b.id);
  const buyer = await prisma.buyer.create({ data: { name: 'BFMR', userId: b.id } }).catch(() => prisma.buyer.create({ data: { name: 'BFMR' } }));
  await order(b.id, { platform: 'Target', buyerId: buyer.id, salePrice: 5000, orderDate: new Date(Date.now() - 20 * 86_400_000), orderedAt: null });
  const lb = await list(b.id);
  assert.ok(lb.blocked.some(x => x.reasons.some(r => r.code === 'limit')));
  // The same cap stops the person who is owed the money, and only them.
  await put(b.id, { ...on, groupCaps: { bfmr: 1000 } });
  assert.ok((await list(b.id)).blocked.every(x => x.reasons.some(r => r.code === 'group_cap')));
  const la = await list(a.id);
  assert.equal(la.rows.length, 2);
});

test('a retired card, and a card that belongs to someone else, are never suggested or saved', async () => {
  const a = await person('Cardless'), b = await person('Cardful');
  await prisma.creditCard.update({ where: { id: a.card }, data: { retiredAt: new Date() } });
  const v = await put(a.id, { ...on, cards: { [b.card]: { creditLimit: 9000 } } });
  assert.deepEqual([v.prefs.cards, v.cards], [{}, []]);
  const l = await list(a.id);
  assert.equal(l.rows.length, 0);
  assert.ok(l.blocked.every(x => x.reasons.some(r => r.code === 'no_card')));
});

test("settings show only the person's own cards and caps", async () => {
  const a = await person('SetA'), b = await person('SetB');
  await put(a.id, { ...on, groupCaps: { bfmr: 4321 }, cards: { [a.card]: { creditLimit: 8765 } } });
  as(b.id);
  const text = await (await settings.GET()).text();
  assert.ok(!text.includes('4321') && !text.includes('8765') && !text.includes('SetA Visa'));
  assert.equal((JSON.parse(text) as SettingsView).prefs.costco, 'none');
});

test('a household shares store limits only when both say so, and shows none of the other orders', async () => {
  const a = await person('HomeA'), b = await person('HomeB');
  await put(a.id, { ...on, household: [b.id, 99999] }); await put(b.id, on);
  await order(b.id, { itemDescription: 'Secret Present One', cost: 777.77 }); await order(b.id, { itemDescription: 'Secret Present Two' });
  const alone = await list(a.id);
  assert.ok(alone.rows.some(r => r.store === 'Walmart'));
  assert.deepEqual(alone.household, []);
  await put(b.id, { ...on, household: [a.id] });
  const both = await list(a.id);
  assert.ok(!both.rows.some(r => r.store === 'Walmart'));
  assert.equal(both.blocked[0].reasons[0].code, 'limit');
  assert.deepEqual(both.household, ['HomeB']);
  const text = JSON.stringify(both);
  assert.ok(!/Secret Present|777\.77|HomeB Visa/.test(text));
  await put(b.id, on); // one side leaves: sharing stops
  assert.ok((await list(a.id)).rows.some(r => r.store === 'Walmart'));
});

test('a store cancel pauses the item; "I cancelled it myself" clears it, for the owner of the order only', async () => {
  const a = await person('CancelA'), b = await person('CancelB');
  await put(a.id, on); await put(b.id, on);
  const o = await order(a.id, { itemDescription: 'Acme Kettle 1.7L Gooseneck Electric', cancelled: true });
  const paused = await list(a.id);
  const hit = paused.blocked[0].reasons.find(r => r.code === 'item_paused')!;
  assert.match(hit.text, /who cancelled is not recorded, paused until/);
  assert.equal(hit.cancelOrderId, o.id);
  assert.ok((await list(b.id)).rows.some(r => r.store === 'Walmart'));
  const mark = (uid: number) => { as(uid); return cancels.POST(new Request('http://internal.invalid/x', { method: 'POST', body: JSON.stringify({ orderId: o.id }) })); };
  assert.equal((await mark(b.id)).status, 404);
  assert.equal((await list(a.id)).blocked.length, 1);
  assert.equal((await mark(a.id)).status, 200);
  assert.ok((await list(a.id)).rows.some(r => r.store === 'Walmart'));
});

test('a logged store cancel names the store, and units still reserved are flagged as at risk', async () => {
  const a = await person('RiskA');
  await put(a.id, on);
  await prisma.orderCancel.create({ data: { userId: a.id, orderId: 0, platform: 'Walmart', item: 'Acme Kettle 1.7L Gooseneck Electric', units: 2, by: 'store', source: 'email', cancelledAt: new Date(Date.now() - 60_000) } });
  await prisma.bfmrReservation.create({ data: { userId: a.id, status: 'reserved', qty: 2, totalPayout: 220, dealTitle: 'Acme Kettle 1.7L Gooseneck Electric', itemName: 'Acme Kettle 1.7L Gooseneck Electric' } });
  const l = await list(a.id);
  assert.match(l.blocked[0].reasons[0].text, /^Walmart cancelled this (today|yesterday), paused until /);
  assert.match(l.atRisk[0].text, /^2 reserved at BFMR may go unfilled/);
  // Someone else with the same cancel has nothing reserved, so nothing at risk, and cannot mark this person's record.
  const b = await person('RiskB');
  await put(b.id, on);
  const row = { orderId: 987001, platform: 'Walmart', item: 'Acme Kettle 1.7L Gooseneck Electric', units: 2, by: 'store', source: 'email', cancelledAt: new Date() };
  await prisma.orderCancel.create({ data: { ...row, userId: b.id } });
  assert.deepEqual((await list(b.id)).atRisk, []);
  const other = await prisma.orderCancel.create({ data: { ...row, orderId: 987002, userId: a.id } });
  as(b.id);
  assert.equal((await cancels.POST(new Request('http://internal.invalid/x', { method: 'POST', body: JSON.stringify({ orderId: 987002 }) }))).status, 404);
  assert.equal((await prisma.orderCancel.findUniqueOrThrow({ where: { id: other.id } })).by, 'store');
});

test('cancelling writes one record, and undoing the cancel removes it', async () => {
  const a = await person('LogA');
  const o = await order(a.id);
  as(a.id);
  const ctx = { params: Promise.resolve({ id: String(o.id) }) };
  const r = await cancelPost(new Request('http://internal.invalid/x', { method: 'POST' }) as never, ctx);
  assert.equal(r.status, 200, await r.clone().text());
  assert.deepEqual((await prisma.orderCancel.findMany({ where: { orderId: o.id } })).map(c => [c.by, c.source, c.userId]), [['self', 'button', a.id]]);
  assert.equal((await cancelUndo(new Request('http://internal.invalid/x', { method: 'DELETE' }) as never, ctx)).status, 200);
  assert.equal(await prisma.orderCancel.count({ where: { orderId: o.id } }), 0);
});

test('price history: payout is price plus commission; unchanged prices add nothing; a price-only change does', async () => {
  const bg = (price: string, commission: string) => [{ key: 'k', deal_id: 'DL-H', title: 'Acme Lamp', price, commission }] as never;
  assert.equal(await recordBgDeals(bg('100', '0')), 1);
  assert.equal(await recordBgDeals(bg('100', '0')), 0);
  assert.equal(await recordBgDeals(bg('95', '0')), 1);
  assert.equal(await recordBgDeals(bg('95', '3')), 1);
  const rows = await prisma.bgDealSnapshot.findMany({ where: { dealId: 'DL-H' }, orderBy: { id: 'asc' } });
  assert.deepEqual(rows.map(r => [r.retailPrice, r.payoutPrice, r.commission, r.reliable]), [[100, 100, 0, true], [95, 95, 0, true], [95, 98, 3, true]]);
  await recordBfmrDeals([{ slug: 'lamp', title: 'Acme Lamp', retail_price: 10, payout_price: 11 }] as never);
  assert.equal(await prisma.bgDealSnapshot.count({ where: { group: 'bfmr', dealId: 'lamp' } }), 1);
});

test('stock and price: pages are asked for once and handed out one at a time, the answer changes the list, a robot check stops the rest', async () => {
  const pages = ['B0TEST0001', 'B0TEST0002'].map((asin, i) => ({ slug: `lamp-${i}`, title: `Initech Desk Lamp Model ${i}X`, retail_price: 100, payout_price: 120, is_reservation_closed: false, is_bundle: false, closing_at: null, store: 'Amazon', upc: `01234567890${i}`, url: `https://www.amazon.com/dp/${asin}` }));
  const kept = DEALS.splice(0, DEALS.length, ...pages);
  const wasTracker = process.env.TRACKER_USER_ID;
  try {
    const a = await person('Checker'), b = await person('Looker');
    process.env.TRACKER_USER_ID = String(a.id);
    const amazon = { stores: { amazon: true }, costco: 'none' };
    await put(a.id, amazon); await put(b.id, amazon);
    const ask = async (uid: number | null): Promise<number> => { as(uid); const r = await checkPost(); return r.status === 200 ? (await r.json()).checking : r.status; };
    const queued = () => prisma.extensionCommand.findMany({ where: { payload: { contains: 'productCheck' } }, orderBy: { id: 'asc' } });

    assert.equal(await ask(null), 401);
    // An extension that never said it can run the plan is asked nothing.
    assert.equal(await ask(a.id), 0);
    const served = currentPlans();
    assert.ok(served.ok);
    await noteNegotiation('?interp=5&steps=pause&caps=pageWindow', served.etag);
    assert.equal(await ask(b.id), 0);
    assert.equal(await ask(a.id), 2);
    assert.equal(await ask(a.id), 2);
    const [one, two] = await queued();
    assert.equal((await queued()).length, 2);
    assert.equal((await list(a.id)).checking, 2);

    const poll = await commandsGet(new NextRequest('http://internal.invalid/api/extension/commands', { headers: { 'X-Extension-Browser': 'chrome' } }));
    assert.deepEqual(((await poll.json()) as { id: number; payload: string | null }[]).filter(c => c.payload?.includes('productCheck')).map(c => c.id), [one.id]);

    const patch = (id: number, body: unknown) => commandPatch(new Request('http://internal.invalid/x', { method: 'PATCH', body: JSON.stringify(body) }) as never, { params: Promise.resolve({ id: String(id) }) } as never);
    const pageOf = (c: { payload: string | null }) => JSON.parse(c.payload!).inputs.pageUrl as string;
    const report = (c: { id: number; payload: string | null }, data: Record<string, unknown>) => PLAN_RESULT_HANDLERS.productCheck({ userId: a.id, commandId: c.id, data: { pageUrl: pageOf(c), ...data }, files: [] } as never);
    assert.equal((await report(one, { state: 'buy' })).status, 400);
    await patch(one.id, { status: 'running' });
    assert.equal((await report(one, { state: 'buy', whole: '105', cents: '50', availability: 'In Stock' })).status, 200);
    await patch(one.id, { status: 'done' });
    const seen = (await list(b.id)).rows.find(r => r.url === pageOf(one))!;
    assert.equal(seen.price, 105.5);
    assert.ok(seen.checkedAt);

    await patch(two.id, { status: 'running' });
    assert.equal((await report(two, { state: 'none', availability: 'Currently unavailable.' })).status, 200);
    const l = await list(a.id);
    assert.deepEqual(l.rows.map(r => r.url), [pageOf(one)]);
    assert.equal(l.blocked[0].reasons[0].code, 'out_of_stock');

    const waiting = await prisma.extensionCommand.create({ data: { type: 'RUN_PLAN', payload: two.payload } });
    await patch(two.id, { status: 'failed', result: { error: 'checkpoint at checkpointFail' } });
    assert.equal(await prisma.extensionCommand.findUnique({ where: { id: waiting.id } }), null);
    assert.ok(JSON.parse((await getSetting(a.id, 'amazon_visit_state'))!.value).pausedAt);
    await prisma.extensionCommand.deleteMany({});
    await prisma.setting.deleteMany({ where: { key: 'buy_today_checks' } });
    assert.equal(await ask(a.id), 0);
  } finally {
    DEALS.splice(0, DEALS.length, ...kept);
    if (wasTracker === undefined) delete process.env.TRACKER_USER_ID; else process.env.TRACKER_USER_ID = wasTracker;
  }
});

test('opening the page asks the groups only: no store page is ever fetched', async () => {
  assert.ok(asked.length > 0);
  assert.deepEqual([...new Set(asked.map(x => new URL(x.url).hostname))], ['api.bfmr.com']);
  assert.equal((await getSetting(null, 'buy_today_settings')) ?? null, null);
});
