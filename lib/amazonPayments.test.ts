// Parser for Amazon's Your Payments page. Invented orders, amounts and cards only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAmazonPayments, dateIso } from './amazonPayments.ts';

const NOW = new Date('2026-12-01T12:00:00Z');
const row = (card: string, amt: string, order: string, extra = '') =>
  `<div class="row"><span>Visa ending in ${card}</span><span>${amt}</span><span>Order #${order}</span>${extra}</div>`;
const page = (body: string) => `<html><body><div id="navbar"><form id="ap_navbar_form" name="signIn"></form></div>${body}</body></html>`;

test('a split order: two charges on two days under their date headings', () => {
  const html = page(`<div>November 20, 2026</div>${row('1111', '-$40.00', '111-0000000-0000001')}<div>November 21, 2026</div>${row('1111', '-$25.50', '111-0000000-0000001')}`);
  const p = parseAmazonPayments(html, NOW);
  assert.equal(p.reason, null);
  assert.deepEqual(p.rows, [
    { orderNumber: '111-0000000-0000001', chargedAt: '2026-11-20', amountCents: 4000, cardLast4: '1111', status: 'charged' },
    { orderNumber: '111-0000000-0000001', chargedAt: '2026-11-21', amountCents: 2550, cardLast4: '1111', status: 'charged' },
  ]);
});

test('two rows under one date, thousands separator, and a repeated row is kept once', () => {
  const html = page(`<div>November 22, 2026</div>${row('2222', '-$1,200.00', '111-0000000-0000002')}${row('3333', '-$9.99', '111-0000000-0000003')}${row('3333', '-$9.99', '111-0000000-0000003')}`);
  const p = parseAmazonPayments(html, NOW);
  assert.deepEqual(p.rows.map(r => [r.orderNumber, r.amountCents, r.cardLast4]), [['111-0000000-0000002', 120000, '2222'], ['111-0000000-0000003', 999, '3333']]);
});

test('a refund row is stored positive with status refunded', () => {
  const html = page(`<div>November 23, 2026</div>${row('1111', '+$15.00', '111-0000000-0000004', '<span>Refund</span>')}`);
  const p = parseAmazonPayments(html, NOW);
  assert.deepEqual(p.rows, [{ orderNumber: '111-0000000-0000004', chargedAt: '2026-11-23', amountCents: 1500, cardLast4: '1111', status: 'refunded' }]);
});

test('a row naming two orders cannot be attributed and is skipped', () => {
  const html = page(`<div>November 24, 2026</div><div>Visa ending in 1111 -$30.00 Order #111-0000000-0000005 Order #111-0000000-0000006</div>`);
  const p = parseAmazonPayments(html, NOW);
  assert.equal(p.rows.length, 0);
  assert.equal(p.skipped, 1);
  assert.equal(p.reason, 'no-rows');
});

test('a heading without a year is the latest such day not after now', () => {
  assert.equal(dateIso('Dec', 28, null, NOW), '2025-12-28');
  assert.equal(dateIso('Nov', 28, null, NOW), '2026-11-28');
  assert.equal(dateIso('Feb', 30, 2026, NOW), null);
});

test('a checkpoint page gives no rows and the reason checkpoint, even with order text on it', () => {
  const html = page(`<h4>Enter the characters you see below</h4><div>Sorry, we just need to make sure you're not a robot.</div><div>November 20, 2026</div>${row('1111', '-$40.00', '111-0000000-0000001')}`);
  assert.deepEqual(parseAmazonPayments(html, NOW), { rows: [], reason: 'checkpoint', skipped: 0 });
  assert.equal(parseAmazonPayments('<form action="/errors/validateCaptcha"></form>', NOW).reason, 'checkpoint');
});

test('a sign-in page gives no rows and the reason sign-in; the navbar form of a signed-in page does not', () => {
  const login = '<html><body><input id="ap_email" name="email"><input id="ap_password"></body></html>';
  assert.deepEqual(parseAmazonPayments(login, NOW), { rows: [], reason: 'sign-in', skipped: 0 });
  const ok = parseAmazonPayments(page(`<div>November 20, 2026</div>${row('1111', '-$40.00', '111-0000000-0000001')}`), NOW);
  assert.equal(ok.rows.length, 1);
});

test('order number or amount before the first card of a day: nothing is kept, reason layout', () => {
  const orderFirst = page(`<div>November 20, 2026</div><div>Order #111-0000000-0000001</div>${row('1111', '-$40.00', '111-0000000-0000002')}`);
  assert.deepEqual(parseAmazonPayments(orderFirst, NOW), { rows: [], reason: 'layout', skipped: 1 });
  const amountFirst = 'November 20, 2026\n-$40.00\nVisa ending in 1111\nOrder #111-0000000-0000001\n-$25.00\nVisa ending in 1111\nOrder #111-0000000-0000002\n';
  assert.equal(parseAmazonPayments(amountFirst, NOW).reason, 'layout');
  assert.equal(parseAmazonPayments(amountFirst, NOW).rows.length, 0);
});

test('entities decode once: &amp;#36; stays text, &#36; is a dollar sign', () => {
  const p = parseAmazonPayments(page(`<div>November 20, 2026</div><div><span>Visa ending in 1111</span><span>-&#36;40.00</span><span>Order #111-0000000-0000001</span></div>`), NOW);
  assert.equal(p.rows[0]?.amountCents, 4000);
  const q = parseAmazonPayments(page(`<div>November 20, 2026</div><div><span>Visa ending in 1111</span><span>-&amp;#36;40.00</span><span>Order #111-0000000-0000001</span></div>`), NOW);
  assert.equal(q.rows.length, 0);
});

test('a long run of unclosed tags is read quickly', () => {
  const t0 = performance.now();
  parseAmazonPayments('<a'.repeat(200_000), NOW);
  assert.ok(performance.now() - t0 < 1000);
});

test('plain text works as well as HTML, and an empty list says no-rows', () => {
  const p = parseAmazonPayments('November 20, 2026\nVisa ending in 4444\n-$12.34\nOrder #111-0000000-0000007\n', NOW);
  assert.equal(p.rows[0].amountCents, 1234);
  assert.equal(parseAmazonPayments('<html><body>Your Payments</body></html>', NOW).reason, 'no-rows');
});

// A select-all copy of the page is plain text, one field per line.
const COPY = [
  'Your Payments', 'Transactions', 'Page 1 of 2', '', 'Monday, November 23, 2026',
  'Amazon Visa ending in 1111', '-$40.00', 'AMZN Mktp US', 'Order # 111-0000000-0000001',
  'Amazon Gift Card Balance', '-$5.00', 'Order # 111-0000000-0000009',
  'Visa ending in ****2222', '+$15.00', 'Refund: Order #111-0000000-0000004',
  'November 22, 2026', 'Mastercard ending in 3333', '-$1,200.00', 'Order #111-0000000-0000002', 'Next page',
].join('\r\n');

test('plain text copy: weekday heading, CRLF, spaced order number, gift card row, masked card, refund', () => {
  const p = parseAmazonPayments(COPY, NOW);
  assert.equal(p.reason, null);
  assert.deepEqual(p.rows, [
    { orderNumber: '111-0000000-0000001', chargedAt: '2026-11-23', amountCents: 4000, cardLast4: '1111', status: 'charged' },
    { orderNumber: '111-0000000-0000004', chargedAt: '2026-11-23', amountCents: 1500, cardLast4: '2222', status: 'refunded' },
    { orderNumber: '111-0000000-0000002', chargedAt: '2026-11-22', amountCents: 120000, cardLast4: '3333', status: 'charged' },
  ]);
});

test('a refund shown only by a plus sign is a refund; no-break spaces are tolerated', () => {
  const p = parseAmazonPayments('November 23, 2026\nVisa\u00a0ending\u00a0in 1111\n+$9.00\nOrder #111-0000000-0000007', NOW);
  assert.deepEqual(p.rows.map(r => [r.status, r.amountCents]), [['refunded', 900]]);
});

test('pasting page 2 after page 1 gives rows whose keys add up and repeat-paste adds nothing', () => {
  const key = (r: { orderNumber: string; chargedAt: string; amountCents: number; cardLast4: string; status: string }) => [r.orderNumber, r.chargedAt, r.amountCents, r.cardLast4, r.status].join('|');
  const p1 = parseAmazonPayments('November 23, 2026\nVisa ending in 1111\n-$4.00\nOrder #111-0000000-0000001', NOW).rows;
  const p2 = parseAmazonPayments('November 22, 2026\nVisa ending in 1111\n-$5.00\nOrder #111-0000000-0000002', NOW).rows;
  assert.equal(new Set([...p1, ...p2, ...p1].map(key)).size, 2);
});
