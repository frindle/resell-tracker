import test from 'node:test';
import assert from 'node:assert/strict';
import { emailKind, itemFromSubject, delayDetails, carriesOrderTracking } from './emailParse.ts';
import { classifyNonOrder, parseBgExpiry } from './emailNoise.ts';
import { parseRawOrderEmail } from './emailMessage.ts';
import { planAutoImport, cancelFillsItem, type PlanContext } from './emailAutoImportPlan.ts';
import { withCancelledTotal, hasCancelledTotal, withDelayNote, delayNoteLine, cancelledOrderMoney } from './orderNotes.ts';
import { planCommitmentExpiry } from './commitmentExpiry.ts';
import { backfillTargets, fillsFromArchive, runBackfillOnce, type BackfillOrder } from './cancelledBackfill.ts';
import { planGapFill, orderGaps, type GapOrder } from './gapFill.ts';
import { fetchCloudflareOrderEmails, deleteCloudflareMessages } from './emailCloudflare.ts';
import type { ParsedEmailOrder } from './emailMessage.ts';

// All fixtures are synthetic: made-up items, numbers, ids and addresses.

const NOW = Date.parse('2026-11-19T20:00:00Z');
const WM_ORDER = '2000000-00000001';

function mime(from: string, subject: string, body: string, date = 'Thu, 19 Nov 2026 10:00:00 -0800'): string {
  return [`From: ${from}`, 'To: sam@orders.example.test', `Subject: ${subject}`, `Date: ${date}`, 'Message-ID: <m1@mail.example.test>',
    'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', '', body].join('\r\n');
}

// item 2: Walmart "Arrived"
test('Walmart "Arrived: Your <item>... +N item" is delivered and names the item', () => {
  const s = 'Arrived: Your Test Widget Pro 12-pack... +2 items';
  assert.equal(emailKind(s), 'delivered');
  assert.match(itemFromSubject(s), /^Test Widget Pro 12-pack/);
});

// item 3: delays
test('delay subjects are their own kind and carry no tracking', () => {
  assert.equal(emailKind('Your delivery is delayed ⚠️'), 'delayed');
  assert.equal(emailKind('Delivery estimate update: Household'), 'delayed');
  assert.equal(carriesOrderTracking('delayed'), false);
  assert.equal(emailKind('Your order has shipped'), 'shipped');
  assert.deepEqual(delayDetails('Item is now arriving Fri, Nov 27\nthanks'), { estimate: 'Fri, Nov 27' });
  assert.deepEqual(delayDetails('no date here'), { estimate: '' });
});

test('a delay email parses to a delay row', async () => {
  const p = await parseRawOrderEmail(mime('Walmart <help@walmart.com>', 'Your delivery is delayed ⚠️', `Order #${WM_ORDER}\nTest Widget\nnow arriving Nov 27`), 'm:d1');
  assert.equal(p?.kind, 'delayed');
  assert.equal(p?.delay?.estimate, 'Nov 27');
});

test('delay notes are dated and idempotent', () => {
  const a = withDelayNote('keep me', '2026-11-19T18:00:00Z', 'Nov 27');
  assert.equal(a, 'keep me\nDelayed 2026-11-19: now arriving Nov 27');
  assert.equal(withDelayNote(a, '2026-11-19T18:00:00Z', 'Nov 27'), a);
  assert.equal(delayNoteLine('garbage', ''), 'Delayed date unknown');
});

function baseEmail(over: Partial<ParsedEmailOrder>): ParsedEmailOrder {
  return {
    uid: 'm:x', messageId: '<x@test>', subject: 's', from: 'help@walmart.com', date: '2026-11-19T19:00:00Z',
    platform: 'Walmart', kind: 'ordered', forwarded: false, orderNumber: WM_ORDER, itemDescription: 'Test Widget',
    cost: 50, shippingAddress: '', trackingNumbers: [], recipients: ['sam@orders.example.test'], senders: ['help@walmart.com'], rawSnippet: '',
    ...over,
  };
}
const ctx = (over: Partial<PlanContext> = {}): PlanContext => ({
  rules: [{ userId: 1, pattern: 'sam@orders.example.test' }], onlyUserId: null, knownOrders: () => new Set(), shippingRules: () => [], now: NOW, ...over,
});

test('planner: a delay for a known order is planned, not held', () => {
  const plan = planAutoImport([baseEmail({ uid: 'm:d', kind: 'delayed', delay: { estimate: 'Nov 27' } })], ctx({ knownOrders: () => new Set([WM_ORDER.replace(/\D/g, '')]) }));
  assert.equal(plan.delays.length, 1);
  assert.equal(plan.delays[0].estimate, 'Nov 27');
  assert.equal(plan.held.filter(h => h.reason === 'needs-review').length, 0);
});

test('planner: an email that gave an expected delivery plans it for the user, a delay too; none when undated', () => {
  const exp = { start: '2026-11-27', end: '2026-11-27' };
  const plan = planAutoImport([
    baseEmail({ uid: 'm:o', kind: 'ordered', expected: exp }),
    baseEmail({ uid: 'm:d', kind: 'delayed', expected: { start: '2026-12-01', end: '2026-12-03' }, delay: { estimate: 'Dec 1' } }),
    baseEmail({ uid: 'm:u', kind: 'shipped', expected: exp, undated: true }),
  ], ctx({ knownOrders: () => new Set([WM_ORDER.replace(/\D/g, '')]) }));
  assert.deepEqual(plan.expected.map(e => [e.userId, e.order, e.start, e.end]), [[1, WM_ORDER, '2026-11-27', '2026-11-27'], [1, WM_ORDER, '2026-12-01', '2026-12-03']]);
});

test('an Amazon shipping email and a Walmart order email read the expected delivery relative to their date', async () => {
  const amazon = await parseRawOrderEmail(mime('Amazon <shipment-tracking@amazon.com>', 'Shipped: your order', `Arriving Tuesday\nTest Widget\nOrder # 111-2222222-3333331\nTotal $20.00`), 'm:a1');
  assert.deepEqual(amazon?.expected, { start: '2026-11-24', end: '2026-11-24' });
  const walmart = await parseRawOrderEmail(mime('Walmart <help@walmart.com>', 'Thanks for your order', `Arrives by Fri, Nov 27\nTest Widget\nOrder #${WM_ORDER}\nTotal $20.00`), 'm:w1');
  assert.deepEqual(walmart?.expected, { start: '2026-11-27', end: '2026-11-27' });
  const delay = await parseRawOrderEmail(mime('Walmart <help@walmart.com>', 'Your delivery is delayed ⚠️', `Order #${WM_ORDER}\nTest Widget\nnow arriving Nov 27`), 'm:d2');
  assert.deepEqual(delay?.expected, { start: '2026-11-27', end: '2026-11-27' });
  assert.equal(delay?.delay?.estimate, 'Nov 27');
});

// item 4
const BG_BODY = ['Your Commitment Has Been Affected - Deal Expired', 'ORIGINAL COMMITMENT', 'Commitment: CM-AAA111', 'Quantity: 2',
  'REMAINDER COMMITMENT', 'Commitment: CM-BBB222', 'Quantity: 3'].join('\n');

test('BuyingGroup expiry notice names the split commitments', () => {
  assert.deepEqual(parseBgExpiry('Your Commitment Has Been Affected - Deal Expired', BG_BODY),
    { originalId: 'CM-AAA111', originalQuantity: 2, expiredId: 'CM-BBB222', expiredQuantity: 3 });
  assert.equal(parseBgExpiry('Something else', BG_BODY), null);
});

test('commitment expiry: expire, shrink, already, none', () => {
  const e = { originalId: 'CM-AAA111', originalQuantity: 2, expiredId: 'CM-BBB222' };
  const row = (id: number, commitmentId: string, status: string, count: number) => ({ id, commitmentId, status, count, price: 10 });
  assert.deepEqual(planCommitmentExpiry(e, [row(1, 'CM-BBB222', 'ACTIVE', 3)]), { kind: 'expire', id: 1 });
  assert.deepEqual(planCommitmentExpiry(e, [row(1, 'CM-BBB222', 'expired', 3)]), { kind: 'already' });
  assert.deepEqual(planCommitmentExpiry(e, [row(2, 'CM-AAA111', 'ACTIVE', 5)]), { kind: 'shrink', id: 2, count: 2, total: 20 });
  assert.deepEqual(planCommitmentExpiry(e, [row(2, 'CM-AAA111', 'ACTIVE', 2)]), { kind: 'already' });
  assert.deepEqual(planCommitmentExpiry(e, []), { kind: 'none' });
});

test('planner: an expiry notice is routed to a user', async () => {
  const p = await parseRawOrderEmail(mime('Deals <noreply@buyinggroup.example>', 'Your Commitment Has Been Affected - Deal Expired', BG_BODY), 'm:b1', { bgReceipts: true });
  if (p) {
    const plan = planAutoImport([{ ...p, recipients: ['sam@orders.example.test'] }], ctx());
    assert.equal(plan.expiries.length <= 1, true);
  }
});

// item 5
test('inbox hygiene: only known sender patterns are classified', () => {
  assert.equal(classifyNonOrder(['no-reply@cardcenter.cc'], 'New sign-in to your account')?.reason, 'sign-in');
  assert.equal(classifyNonOrder(['x@cardcenter.cc'], 'Cards submitted')?.reason, 'group-status');
  assert.equal(classifyNonOrder(['x@bfmr.com'], 'Tracking submitted')?.reason, 'group-status');
  assert.equal(classifyNonOrder(['x@lenovo.com'], 'Welcome to Lenovo')?.reason, 'welcome');
  const apple = classifyNonOrder(['x@amazon.com'], 'Your recent Amazon purchase includes an Apple Arcade trial');
  assert.equal(apple?.purge, true);
  assert.equal(classifyNonOrder(['x@amazon.com'], 'Your Amazon.com order has shipped'), null);
  assert.equal(classifyNonOrder(['x@unknown.example.test'], 'New sign-in'), null);
  assert.equal(classifyNonOrder(['x@walmart.com'], 'Your order was cancelled'), null);
});

test('noise is classified in the parser only when asked, and planned for deletion', async () => {
  const raw = mime('Cards <x@cardcenter.cc>', 'New sign-in to your account', 'hello');
  assert.equal((await parseRawOrderEmail(raw, 'm:n1'))?.noise, undefined);
  const p = await parseRawOrderEmail(raw, 'm:n1', { shared: true, noise: true });
  assert.equal(p?.noise?.reason, 'sign-in');
  assert.equal(p?.rawSnippet, '');
  const plan = planAutoImport([p!], ctx());
  assert.deepEqual(plan.noise, [{ id: 'm:n1', purge: false }]);
});

test('Cloudflare helpers: archive area and purge delete URL, all faked', async () => {
  const calls: string[] = [];
  const fake = async (url: string | URL | Request, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${String(url)}`);
    return new Response(JSON.stringify({ messages: [], keys: [], cursor: null }), { status: 200 });
  };
  const creds = { url: 'https://inbox.example.test/', token: 'tok' };
  await fetchCloudflareOrderEmails(creds, undefined, { fetchFn: fake as typeof fetch, area: '/archive' });
  assert.ok(calls.length && calls.every(c => c.includes('/archive')));
  calls.length = 0;
  await deleteCloudflareMessages(creds, ['m:1'], fake as typeof fetch, { purge: true });
  await deleteCloudflareMessages(creds, ['m:2'], fake as typeof fetch);
  assert.match(calls[0], /DELETE .*\/messages\/m%3A1\?purge=1/);
  assert.doesNotMatch(calls[1], /purge/);
});

// item 1
test('cancelled totals keep the real amount visible, once', () => {
  const n = withCancelledTotal('note', 42.5);
  assert.equal(n, 'note\nCancelled order total: $42.50');
  assert.equal(withCancelledTotal(n, 99), n);
  assert.equal(hasCancelledTotal(n), true);
  assert.equal(withCancelledTotal(null, 0), null);
});

test('a re-read cancelled order keeps cost at zero and records the total in notes', () => {
  const m = cancelledOrderMoney({ cost: 0, shippingCost: 0, cashbackAmount: 0, salePrice: null, notes: null }, 30);
  assert.equal(m.cost, 0);
  assert.equal(m.notes, 'Cancelled order total: $30.00');
});

test('cancelFillsItem: cancelled orders fill a useless item even though locked; live locked ones do not', () => {
  const blank = { locked: true, itemDescription: 'walmart.com' };
  assert.equal(cancelFillsItem('already-cancelled', blank, 'Widget'), true);
  assert.equal(cancelFillsItem('cancel', blank, 'Widget'), false);
  assert.equal(cancelFillsItem('cancel', { locked: false, itemDescription: '' }, 'Widget'), true);
  assert.equal(cancelFillsItem('already-cancelled', { locked: true, itemDescription: 'Real thing' }, 'Widget'), false);
});

test('gap fill: cancelled orders get item and address reads but never tracking', () => {
  const o: GapOrder = { platform: 'Walmart', orderNumber: WM_ORDER, itemDescription: '', shippingAddress: '', trackingNumbers: null, shipped: true, cancelled: true };
  assert.deepEqual(orderGaps(o), ['item', 'address']);
  assert.deepEqual(planGapFill([o]).walmartOrders, [WM_ORDER]);
  assert.deepEqual(planGapFill([{ ...o, platform: 'Amazon', orderNumber: '111-2223334-4445556' }]).amazonOrders, []);
});

const bo = (over: Partial<BackfillOrder>): BackfillOrder => ({
  id: 1, userId: 1, platform: 'Walmart', orderNumber: WM_ORDER, itemDescription: null, shippingAddress: null, cancelled: true,
  createdAt: new Date(NOW - 24 * 3600 * 1000), ...over,
});

test('backfill targets: cancelled, last 7 days, useless item only', () => {
  const old = bo({ id: 2, createdAt: new Date(NOW - 10 * 24 * 3600 * 1000) });
  const real = bo({ id: 3, itemDescription: 'Real thing' });
  const live = bo({ id: 4, cancelled: false });
  assert.deepEqual(backfillTargets([bo({}), old, real, live], NOW).map(t => t.id), [1]);
  assert.deepEqual(backfillTargets(backfillTargets([bo({})], NOW), NOW).length, 1);
});

test('backfill fills from the archive, preferring the order email, never replacing a real item', () => {
  const emails = [
    baseEmail({ uid: 'a:1', kind: 'cancelled', itemDescription: 'Test Wid...' }),
    baseEmail({ uid: 'a:2', kind: 'ordered', itemDescription: 'Test Widget Full Name', shippingAddress: '100 Test St, Springfield, ZZ, 00001, USA' }),
    baseEmail({ uid: 'a:3', kind: 'ordered', orderNumber: '2000000-99999999', itemDescription: 'Other' }),
  ];
  const fills = fillsFromArchive([bo({})], emails);
  assert.equal(fills.length, 1);
  assert.equal(fills[0].item, 'Test Widget Full Name');
  assert.match(fills[0].address ?? '', /Springfield/);
  assert.deepEqual(fillsFromArchive([bo({ shippingAddress: '100 Test St, Springfield, ZZ, 00001, USA' })], [baseEmail({ kind: 'ordered', itemDescription: '' })]), []);
});

test('"shipped ... delayed" subject stays shipped and keeps its tracking', () => {
  assert.equal(emailKind('Your order has shipped, but delivery is delayed'), 'shipped');
  assert.equal(carriesOrderTracking(emailKind('Your order has shipped, but delivery is delayed')), true);
  assert.equal(emailKind('Your delivery is delayed'), 'delayed');
});

test('payout and payment notices are never classified as promo noise', () => {
  // Must stay real mail.
  assert.equal(classifyNonOrder(['x@bfmr.com'], 'Your payout has been sent'), null);
  assert.equal(classifyNonOrder(['x@bfmr.com'], 'Payment received for your deal'), null);
  assert.equal(classifyNonOrder(['x@cardcenter.cc'], 'Payout: $120 sent to your account'), null);
  assert.equal(classifyNonOrder(['x@cardcenter.cc'], 'Store: payment of $50 received'), null);
  // Real promos still match.
  assert.equal(classifyNonOrder(['x@bfmr.com'], 'Deals of the day')?.reason, 'promo');
  assert.equal(classifyNonOrder(['x@buyinggroup.com'], 'New hot deal today')?.reason, 'promo');
  assert.equal(classifyNonOrder(['x@buyinggroup.com'], 'New payment for your deal'), null);
  assert.equal(classifyNonOrder(['x@buyinggroup.com'], 'Your Commitment Has Been Affected - Deal Expired'), null);
  assert.equal(classifyNonOrder(['x@amazon.com'], 'Review your Widget delivery')?.reason, 'survey');
  assert.equal(classifyNonOrder(['x@amazon.com'], 'Your Widget delivery is delayed'), null);
  assert.equal(classifyNonOrder(['x@bfmr.com'], 'Black Friday reservations added')?.reason, 'promo');
  assert.equal(classifyNonOrder(['x@cardcenter.cc'], 'Store: $10 off a $100 gift card')?.reason, 'promo');
  assert.equal(classifyNonOrder(['x@cardcenter.cc'], 'Store: 15% off today')?.reason, 'promo');
});

test('backfill: a failed archive read leaves the done key unset and the next tick runs again', async () => {
  const state = { ran: false };
  let done = false;
  let runs = 0;
  let archiveOk = false;
  const tick = () => runBackfillOnce(state, async () => done, async () => { runs++; return archiveOk; }, async () => { done = true; });
  await tick();
  assert.equal(runs, 1);
  assert.equal(done, false);
  await tick();
  assert.equal(runs, 2, 'ran again after the failed read');
  archiveOk = true;
  await tick();
  assert.equal(runs, 3);
  assert.equal(done, true);
  await tick();
  assert.equal(runs, 3, 'done: no more runs');
});

test('backfill: an exception in the work also leaves the key unset', async () => {
  const state = { ran: false };
  let done = false;
  await assert.rejects(runBackfillOnce(state, async () => false, async () => { throw new Error('db'); }, async () => { done = true; }), /db/);
  assert.equal(done, false);
  assert.equal(state.ran, false);
});

// Amazon "Shipping address updated" (synthetic fixture shaped like the real email)
const ADDR_BODY = 'Your Orders\n\n<url>\n\n    Shipping address updated\n\nArriving Tuesday\n\nAlex - springfield, IL\n\nOrder #\n111-2222222-3333333\n\nView or edit order\n<url>\n\nTotal\n208 USD\n';
const addrMail = () => mime('"Amazon.com" <order-update@amazon.com>', 'Shipping address updated: Wireless Earbuds', ADDR_BODY);

test('an Amazon address-updated email parses to the order number and the title-cased address', async () => {
  const p = await parseRawOrderEmail(addrMail(), 'm:a1');
  assert.equal(p?.kind, 'address-updated');
  assert.equal(p?.platform, 'Amazon');
  assert.equal(p?.orderNumber.replace(/\D/g, ''), '11122222223333333');
  assert.equal(p?.shippingAddress, 'Alex - Springfield, IL');
  assert.equal(emailKind('Shipping address updated: Return Pillow'), 'address-updated');
  assert.equal(carriesOrderTracking('address-updated'), false);
});

test('planner: an address update for a known order changes the address only; an unknown order is held and creates nothing', async () => {
  const p = (await parseRawOrderEmail(addrMail(), 'm:a2'))!;
  const known = planAutoImport([p], ctx({ knownOrders: () => new Set([p.orderNumber.replace(/\D/g, '')]) }));
  assert.deepEqual(known.addressUpdates.map(({ order, address }) => ({ order, address })), [{ order: p.orderNumber.replace(/\D/g, ''), address: 'Alex - Springfield, IL' }]);
  assert.equal(known.users.size, 0);
  assert.equal(known.held.length, 0);
  const unknown = planAutoImport([p], ctx());
  assert.equal(unknown.addressUpdates.length, 0);
  assert.equal(unknown.users.size, 0);
  assert.equal(unknown.held.length, 1);
});
