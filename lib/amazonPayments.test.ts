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
  assert.deepEqual(parseAmazonPayments(html, NOW), { rows: [], reason: 'checkpoint', skipped: 0, unsigned: 0, unreadCard: 0 });
  assert.equal(parseAmazonPayments('<form action="/errors/validateCaptcha"></form>', NOW).reason, 'checkpoint');
});

test('a sign-in page gives no rows and the reason sign-in; the navbar form of a signed-in page does not', () => {
  const login = '<html><body><input id="ap_email" name="email"><input id="ap_password"></body></html>';
  assert.deepEqual(parseAmazonPayments(login, NOW), { rows: [], reason: 'sign-in', skipped: 0, unsigned: 0, unreadCard: 0 });
  const ok = parseAmazonPayments(page(`<div>November 20, 2026</div>${row('1111', '-$40.00', '111-0000000-0000001')}`), NOW);
  assert.equal(ok.rows.length, 1);
});

test('order number or amount before the first card of a day: nothing is kept, reason layout', () => {
  const orderFirst = page(`<div>November 20, 2026</div><div>Order #111-0000000-0000001</div>${row('1111', '-$40.00', '111-0000000-0000002')}`);
  assert.deepEqual(parseAmazonPayments(orderFirst, NOW), { rows: [], reason: 'layout', skipped: 1, unsigned: 0, unreadCard: 0 });
  const amountFirst = 'November 20, 2026\n-$40.00\nVisa ending in 1111\nOrder #111-0000000-0000001\n-$25.00\nVisa ending in 1111\nOrder #111-0000000-0000002\n';
  assert.equal(parseAmazonPayments(amountFirst, NOW).reason, 'layout');
  assert.equal(parseAmazonPayments(amountFirst, NOW).rows.length, 0);
});

test('a misread layout keeps nothing: unsigned and unread-card rows are counted in skipped, not under their own reasons', () => {
  const t = 'November 20, 2026\nOrder #111-0000000-0000001\nVisa ending in 1111\n-$40.00\nOrder #111-0000000-0000002\n'
    + 'November 21, 2026\nVisa ending in 1111\n$9.00\nOrder #111-0000000-0000003\n'
    + 'November 22, 2026\nMastercard 2222\n-$25.00\nOrder #111-0000000-0000004\n';
  assert.deepEqual(parseAmazonPayments(t, NOW), { rows: [], reason: 'layout', skipped: 3, unsigned: 0, unreadCard: 0 });
});

test('unsigned amount line before the card line: a misread layout, reason layout, unsigned 0, rows counted in skipped', () => {
  const t = 'November 20, 2026\n$40.00\nVisa ending in 1111\nOrder #111-0000000-0000001\n';
  const p = parseAmazonPayments(t, NOW);
  assert.deepEqual([p.rows.length, p.reason, p.unsigned, p.unreadCard], [0, 'layout', 0, 0]);
  assert.ok(p.skipped >= 1);
});

test('a day whose card line is not a card marker ("Mastercard 2222"): its order is counted in unreadCard, not lost', () => {
  const p = parseAmazonPayments('November 20, 2026\nVisa ending in 1111\n-$40.00\nOrder #111-0000000-0000001\nNovember 19, 2026\nMastercard 2222\n-$25.00\nOrder #111-0000000-0000002\n', NOW);
  assert.deepEqual(p.rows.map(r => r.orderNumber), ['111-0000000-0000001']);
  assert.deepEqual([p.skipped, p.unsigned, p.unreadCard, p.reason], [0, 0, 1, null]);
  // two such rows that day count two; a paste of only those says no-rows and still counts them
  const q = parseAmazonPayments('November 19, 2026\nMastercard 2222\n-$25.00\nOrder #111-0000000-0000002\nMastercard 2222\n-$5.00\nOrder #111-0000000-0000003\n', NOW);
  assert.deepEqual([q.rows.length, q.unreadCard, q.reason], [0, 2, 'no-rows']);
  // an amount with no order still counts once; a gift-card-only day is not a card row and counts nothing
  assert.equal(parseAmazonPayments('November 19, 2026\nMastercard 2222\n-$25.00\n', NOW).unreadCard, 1);
  assert.equal(parseAmazonPayments('November 19, 2026\nGift Card Balance\n-$5.00\nOrder #111-0000000-0000003\n', NOW).unreadCard, 0);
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

// A card row, then `label`, then a second amount and order. The label either ends the card's row or it does not.
const withLabel = (label: string) => parseAmazonPayments(`November 20, 2026\nVisa ending in 1111\n-$40.00\nOrder #111-0000000-0000001\n${label}\n-$5.00\nOrder #111-0000000-0000002\n`, NOW);

test('a digital D01 order closes the card row; the points line after it cannot lend its order to the card amount', () => {
  const p = parseAmazonPayments('November 20, 2026\nVisa ****4444\n-$14.99\nOrder #D01-0000000-0000003\nRewards Points\n-$5.00\nOrder #111-0000000-0000021\n', NOW);
  assert.deepEqual(p.rows, [{ orderNumber: 'D01-0000000-0000003', chargedAt: '2026-11-20', amountCents: 1499, cardLast4: '4444', status: 'charged' }]);
  // even with no label line between, a D01 order and a physical one are two orders: nothing is attributed
  const q = parseAmazonPayments('November 20, 2026\nVisa ****4444\n-$14.99\nOrder #D01-0000000-0000003\nOrder #111-0000000-0000021\n', NOW);
  assert.deepEqual([q.rows.length, q.skipped], [0, 1]);
});

test('a second amount between the first amount and the order: the row is skipped, not paired', () => {
  const p = parseAmazonPayments('November 20, 2026\nVisa ending in 1111\n-$14.99\nSomething else\n-$5.00\nOrder #111-0000000-0000021\n', NOW);
  assert.deepEqual([p.rows.length, p.skipped], [0, 1]);
  // an amount after the order does not matter
  const q = parseAmazonPayments('November 20, 2026\nVisa ending in 1111\n-$14.99\nOrder #111-0000000-0000021\n-$5.00\n', NOW);
  assert.deepEqual(q.rows.map(r => [r.orderNumber, r.amountCents]), [['111-0000000-0000021', 1499]]);
});

test('non-card payment lines end the row before them: gift card, balance, points, credit, any case', () => {
  for (const label of ['Gift Card', 'Amazon Gift Card', 'Gift Card Balance', 'Amazon Gift Card Balance', 'gift card balance', 'Rewards Points', 'Reward Point', 'Points', 'Promotional Credit', 'Store Credit', 'Amazon Credit', 'Balance', '  Gift Card  ']) {
    const p = withLabel(label);
    assert.deepEqual(p.rows.map(r => r.orderNumber), ['111-0000000-0000001'], label);
  }
});

test('a line that only mentions a gift card does not end the row (anchored at both ends)', () => {
  for (const label of ['Redeem a Gift Card', 'Gift Card payments', 'Points earned today']) {
    const p = withLabel(label);
    assert.deepEqual([p.rows.length, p.skipped], [0, 1], label); // two orders in one row: skipped
  }
});

test('masks: ending in ****, bullets, and a bare masked card all give the last four', () => {
  const last4 = (cardLine: string) => parseAmazonPayments(`November 20, 2026\n${cardLine}\n-$3.00\nOrder #111-0000000-0000001\n`, NOW).rows.map(r => r.cardLast4);
  assert.deepEqual(last4('Visa ending in ****1234'), ['1234']);
  assert.deepEqual(last4('Visa ending in 1234'), ['1234']);
  assert.deepEqual(last4('Visa ending in x1234'), ['1234']);
  assert.deepEqual(last4('Visa ending in •••• 1234'), ['1234']);
  assert.deepEqual(last4('Visa •••• 1234'), ['1234']);
  assert.deepEqual(last4('Visa ****1234'), ['1234']);
  assert.deepEqual(last4('Visa * * * * 1234'), ['1234']);
  assert.deepEqual(last4('VISA ENDING IN 1234'), ['1234']); // the case flag
  assert.deepEqual(last4('Visa *1234'), []); // one mask character is not a card marker
});

test('refund: the word alone (minus sign), the plus sign alone, and neither (skipped, not guessed)', () => {
  const one = (mid: string) => parseAmazonPayments(`November 20, 2026\nVisa ending in 1111\n${mid}\nOrder #111-0000000-0000001\n`, NOW);
  assert.equal(one('Refunded\n-$9.00').rows[0].status, 'refunded');
  assert.equal(one('REFUND\n-$9.00').rows[0].status, 'refunded');
  assert.equal(one('+$9.00').rows[0].status, 'refunded');
  assert.equal(one('-$9.00').rows[0].status, 'charged');
  assert.equal(one('−$9.00').rows[0].status, 'charged');
  const none = one('$9.00');
  assert.deepEqual([none.rows.length, none.skipped, none.unsigned], [0, 0, 1]);
  assert.equal(none.reason, 'no-rows'); // an all-unsigned paste: the UI names the missing sign, not "several orders or no date"
});

test('CRLF and lone CR line ends and no-break, figure and narrow no-break spaces are normalised', () => {
  const crlf = parseAmazonPayments('November 20, 2026\r\nVisa ending in 1111\r\n-$7.00\r\nOrder #111-0000000-0000001\r\nGift Card\r\n-$5.00\r\nOrder #111-0000000-0000002\r\n', NOW);
  assert.deepEqual(crlf.rows.map(r => r.orderNumber), ['111-0000000-0000001']); // the "Gift Card" line is a whole line only after CRLF is folded
  const cr = parseAmazonPayments('November 20, 2026\rVisa ending in 1111\r-$7.00\rOrder #111-0000000-0000001\r', NOW);
  assert.equal(cr.rows.length, 1);
  for (const sp of [' ', ' ', ' ']) {
    const p = parseAmazonPayments(`November 20, 2026\nVisa${sp}ending${sp}in${sp}1111\n-$7.00\nOrder${sp}#111-0000000-0000001\n`, NOW);
    assert.equal(p.rows.length, 1, JSON.stringify(sp));
  }
});

test('no-break spaces around a non-card line are folded to plain spaces, so the line still ends the row', () => {
  for (const sp of [' ', ' ', ' ']) {
    const p = withLabel(`${sp}Gift Card${sp}`);
    assert.deepEqual(p.rows.map(r => r.orderNumber), ['111-0000000-0000001'], JSON.stringify(sp));
  }
});

// The page as the extension reads it in Dec 2026: one date per row, joined to the merchant by "·", then the card, the
// order, the signed amount and the status. Invented cards, orders and amounts.
const DATED_ROWS = [
  'Your Payments', 'Transactions', 'View gift card activity to see gift card refunds.',
  'Dec 1, 2026·Amazon.com', 'Prime Visa••••1111', 'Order #111-0000000-0000031', '-$40.00', 'Pending',
  'Nov 30, 2026·AMZN Mktp US', 'Store Card••••2222', 'Order #111-0000000-0000032', '-$25.50', 'Charged',
  'Nov 29, 2026·pay.amazon.com', 'Store Card••••2222', 'Order #P01-0000000-0000033', '-$9.99', 'Charged',
  'Nov 28, 2026·AMZN Mktp US', 'Store Card••••2222', 'Order #111-0000000-0000034', '+$12.00', 'Refunded',
  'Nov 27, 2026·AMAZON RETAIL', 'Rewards Visa••••3333', 'Order #111-0000000-0000035', '-$1,200.00', 'Charged',
  'Back to top', 'Pending charges can change', '© 1996-2026, Amazon.com, Inc. or its affiliates',
];

test('one date per row ("Nov 30, 2026·AMZN Mktp US"): rows are read, a pending one waits, an Amazon Pay order is skipped', () => {
  const p = parseAmazonPayments(DATED_ROWS.join('\n'), NOW);
  assert.equal(p.reason, null);
  assert.deepEqual(p.rows, [
    { orderNumber: '111-0000000-0000032', chargedAt: '2026-11-30', amountCents: 2550, cardLast4: '2222', status: 'charged' },
    { orderNumber: '111-0000000-0000034', chargedAt: '2026-11-28', amountCents: 1200, cardLast4: '2222', status: 'refunded' },
    { orderNumber: '111-0000000-0000035', chargedAt: '2026-11-27', amountCents: 120000, cardLast4: '3333', status: 'charged' },
  ]);
  assert.deepEqual([p.skipped, p.unsigned, p.unreadCard], [1, 0, 0]);
  // a page of only pending rows stores nothing yet, and is not reported as a miss
  const early = parseAmazonPayments(DATED_ROWS.slice(0, 8).join('\n'), NOW);
  assert.deepEqual([early.rows.length, early.reason, early.skipped], [0, null, 0]);
});

test('a date with other text after it, or not at the start of its line, is not a heading', () => {
  const one = (head: string) => parseAmazonPayments(`${head}\nStore Card••••2222\nOrder #111-0000000-0000036\n-$5.00\nCharged`, NOW);
  assert.equal(one('Nov 26, 2026 · AMZN Mktp US').rows[0]?.chargedAt, '2026-11-26');
  assert.equal(one('Thursday, Nov 26, 2026·AMZN Mktp US').rows[0]?.chargedAt, '2026-11-26');
  assert.equal(one('Nov 26, 2026 AMZN Mktp US').rows.length, 0);
  assert.equal(one('Shipped Nov 26, 2026·AMZN Mktp US').rows.length, 0);
});
