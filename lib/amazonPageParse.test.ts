import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import { parseAmazonPage } from './amazonPageParse.ts';
import { merchantDeliveredAt } from './merchantDelivery.ts';

// All fixtures are synthetic: fake order numbers, names and addresses.
const doc = (html: string) => parseHTML(`<!doctype html><html><body>${html}</body></html>`).document as unknown as Document;
const LIST_URL = 'https://www.amazon.com/your-orders/orders?timeFilter=last30';

const card = (o: { id: string; date: string; total?: string; ship?: string; status: string; title: string; grid?: boolean }) => `
<div class="order-card js-order-card">
  <div class="a-box-inner"><div class="order-header">
    <div class="a-column"><span class="a-text-caps">Order placed</span><span>${o.date}</span></div>
    ${o.total ? `<div class="a-column"><span class="a-text-caps">Total</span><span>${o.total}</span></div>` : ''}
    ${o.ship ? `<div class="a-column"><span class="a-text-caps">Ship to</span><span id="shipToInsertionNode-shippingAddress-x">${o.ship} United States</span></div>` : ''}
    <div class="a-column yohtmlc-order-id"><span class="a-text-caps">Order #</span><span dir="ltr">${o.id}</span></div>
    <a href="/gp/your-account/order-details?orderID=${o.id}">View order details</a>
  </div></div>
  <div class="delivery-box"><span class="delivery-box__primary-text">${o.status}</span></div>
  ${o.grid
    ? `<div class="yo-enhanced-flex"><div class="yo-enhanced-flex-card"><div class="yo-enhanced-title"><a href="/dp/B000000001">${o.title}</a></div></div></div>`
    : `<div class="item-box"><div class="yohtmlc-product-title"><a href="/dp/B000000001">${o.title}</a></div></div>`}
</div>`;

test('order list: label-based fields, grid layout, cancelled card without Total/Ship To', () => {
  const html = card({ id: '111-2222222-3333331', date: 'November 10, 2026', total: '$54.30', ship: '100 Example St, Testville, ZZ 00000', status: 'Arriving tomorrow', title: 'Widget Alpha' })
    + card({ id: '111-2222222-3333332', date: 'November 9, 2026', status: 'Cancelled', title: 'Widget Cancelled' })
    + card({ id: '111-2222222-3333333', date: 'November 8, 2026', total: '$12.00', ship: '100 Example St, Testville, ZZ 00000', status: 'Delivered', title: 'Widget Grid', grid: true });
  const p = parseAmazonPage(doc(html), 'orders', LIST_URL);
  assert.equal(p.blocked, false);
  assert.deepEqual(p.orders.map(o => o.orderNumber), ['111-2222222-3333331', '111-2222222-3333333']);
  assert.equal(p.orders[0].cost, 54.3);
  assert.equal(p.orders[0].orderDate, '2026-11-10');
  assert.equal(p.orders[0].itemDescription, 'Widget Alpha');
  assert.match(p.orders[0].shippingAddress ?? '', /^100 Example St/);
  assert.equal(p.orders[1].itemDescription, 'Widget Grid');
  assert.equal(p.orders[1].cost, 12);
  assert.equal(p.oldestDate, '2026-11-08');
});

test('order list: the delivery box text is kept for the expected date, but not a delivered one', () => {
  const html = card({ id: '111-2222222-3333331', date: 'November 10, 2026', total: '$54.30', status: 'Arriving tomorrow', title: 'Widget Alpha' })
    + card({ id: '111-2222222-3333333', date: 'November 8, 2026', total: '$12.00', status: 'Delivered Nov 12', title: 'Widget Grid' });
  const p = parseAmazonPage(doc(html), 'orders', LIST_URL);
  assert.equal(p.orders[0].expectedText, 'Arriving tomorrow');
  assert.equal(p.orders[1].expectedText, undefined);
});

test('tracking page: an in-transit shipment keeps its status text for the expected date', () => {
  const html = '<div class="pt-delivery-card-trackingId">Tracking ID: TBA123456789012</div><div class="pt-status-main-status">Arriving Nov 30</div><div class="pt-status-secondary-status">Now expected Dec 2</div>';
  const p = parseAmazonPage(doc(html), 'tracking', TRACK_URL);
  assert.match(p.orders[0].expectedText ?? '', /Arriving Nov 30.*Now expected Dec 2/);
  const delivered = parseAmazonPage(doc('<div class="pt-delivery-card-trackingId">Tracking ID: TBA123456789012</div><div class="pt-status-main-status">Delivered Nov 23</div>'), 'tracking', TRACK_URL);
  assert.equal(delivered.orders[0].expectedText, undefined);
});

test('order list: missing Total is undefined, not a neighbouring column', () => {
  const html = card({ id: '111-2222222-3333334', date: 'November 7, 2026', status: 'Arriving', title: 'No Total Item' });
  const p = parseAmazonPage(doc(html), 'orders', LIST_URL);
  assert.equal(p.orders[0].cost, undefined);
  assert.equal(p.orders[0].shippingAddress, undefined);
});

test('order list: empty page that is not an empty account is flagged parseFailed', () => {
  const p = parseAmazonPage(doc('<div>nothing here</div>'), 'orders', LIST_URL);
  assert.equal(p.parseFailed, true);
});

const detail = (opts: { rate: string; tax?: string; total?: string }) => `
<div id="orderDetails" class="order-details">
 <div data-component="orderId">Order # 111-2222222-3333331</div>
 <div data-component="orderDate">Ordered on November 10, 2026</div>
 <div data-component="shippingAddress"><div>Ship to</div><div>Pat Example</div><div>100 Example St</div><div>Testville, ZZ 00000</div></div>
 <div data-component="purchasedItems"><div data-component="itemTitle"><a href="/dp/B000000001">Widget Alpha Long Name</a></div></div>
 <div data-component="aapiPaymentMethods"><div aria-label="payment method"><span>Prime Store Card</span><span>•••• 1234</span><span>${opts.rate}</span></div></div>
 <div data-component="chargeSummary">${opts.tax ? `<div>Estimated tax to be collected: ${opts.tax}</div>` : ''}<div>Grand Total: ${opts.total ?? '$54.30'}</div></div>
 <a href="/progress-tracker/package?orderId=111-2222222-3333331&shipmentId=s1">Track package</a>
</div>`;
const DETAIL_URL = 'https://www.amazon.com/your-orders/order-details?orderID=111-2222222-3333331';

test('detail: Prime Store Card 5% + extra 1% = 6, tax, total, address, date', () => {
  const p = parseAmazonPage(doc(detail({ rate: 'Earns 5% back and extra 1% with No-Rush Shipping', tax: '$3.80' })), 'detail', DETAIL_URL);
  const o = p.orders[0];
  assert.equal(o.paymentLast4, '1234');
  assert.equal(o.paymentRatePercent, 6);
  assert.equal(o.cost, 54.3);
  assert.equal(o.taxAmount, 3.8);
  assert.equal(o.orderDate, '2026-11-10');
  assert.match(o.shippingAddress ?? '', /100 Example St/);
  assert.equal(o.itemDescription, 'Widget Alpha Long Name');
  assert.equal(o.trackUrls.length, 1);
});

test('detail: the extra for Amazon Day delivery is a bonus like No-Rush, and a flat rate has none', () => {
  const bonus = (rate: string) => parseAmazonPage(doc(detail({ rate })), 'detail', DETAIL_URL).orders[0].noRushBonusPercent;
  assert.equal(bonus('Earns 5% back and extra 1% on items using Amazon Day delivery.'), 1);
  assert.equal(bonus('Earns 5% back and extra 3% on items using No-Rush delivery'), 3);
  assert.equal(bonus('Earns 5% back on all items'), undefined);
});

test('detail: "Get X% back" phrasing', () => {
  const p = parseAmazonPage(doc(detail({ rate: 'Get 5% back' })), 'detail', DETAIL_URL);
  assert.equal(p.orders[0].paymentRatePercent, 5);
});

test('detail: absent tax is null, never 0', () => {
  const p = parseAmazonPage(doc(detail({ rate: 'Get 5% back' })), 'detail', DETAIL_URL);
  assert.equal(p.orders[0].taxAmount, null);
  assert.equal(p.orders[0].subtotalAmount, null);
});

test('detail: Delivered only when every shipment box says so, and the text dates the delivery', () => {
  const box = (t: string) => `<div class="delivery-box"><span class="delivery-box__primary-text">${t}</span><span class="delivery-box__secondary-text">Left near the front door</span></div>`;
  const page = (boxes: string[]) => parseAmazonPage(doc(detail({ rate: 'Get 5% back' }).replace('<a href="/progress', boxes.map(box).join('') + '<a href="/progress')), 'detail', DETAIL_URL).orders[0];
  const all = page(['Delivered December 10']);
  assert.match(all.deliveredText ?? '', /^Delivered December 10/);
  assert.equal(merchantDeliveredAt({ pageText: all.deliveredText, now: new Date('2026-12-13T12:00:00Z') })?.toISOString().slice(0, 10), '2026-12-10');
  const mixed = page(['Delivered December 10', 'Arriving December 16']);
  assert.equal(mixed.deliveredText, undefined);
  assert.match(mixed.expectedText ?? '', /Arriving December 16/);
  assert.equal(page([]).deliveredText, undefined);
  // Cancelled follows the same rule: one box still coming keeps the order open.
  assert.equal(page(['Cancelled']).cancelled, true);
  assert.equal(page(['Cancelled', 'Arriving December 16']).cancelled, undefined);
  assert.equal(page([]).cancelled, undefined);
});

const TRACK_URL = 'https://www.amazon.com/progress-tracker/package?orderId=111-2222222-3333331&shipmentId=s1&packageIndex=0';

test('tracking page: .pt-delivery-card-trackingId, label stripped', () => {
  const p = parseAmazonPage(doc('<div class="pt-delivery-card-trackingId">Tracking ID: TBA123456789012</div>'), 'tracking', TRACK_URL);
  assert.equal(p.orders[0].orderNumber, '111-2222222-3333331');
  assert.deepEqual(p.orders[0].trackingNumbers, ['TBA123456789012']);
});

test('tracking page: a delivered shipment keeps its status text for the delivered date', () => {
  const html = '<div class="pt-delivery-card-trackingId">Tracking ID: TBA123456789012</div><div class="pt-status-main-status">Delivered Nov 23</div>';
  const p = parseAmazonPage(doc(html), 'tracking', TRACK_URL);
  assert.match(p.orders[0].deliveredText ?? '', /Delivered Nov 23/);
  const live = parseAmazonPage(doc('<div class="pt-delivery-card-trackingId">Tracking ID: TBA123456789012</div><div class="pt-status-main-status">Arriving tomorrow</div>'), 'tracking', TRACK_URL);
  assert.equal(live.orders[0].deliveredText, undefined);
});

test('tracking page: unshipped order is "no tracking yet", not a parse failure', () => {
  const p = parseAmazonPage(doc('<div class="pt-status-main-status">Ordered</div>'), 'tracking', TRACK_URL);
  assert.equal(p.orders.length, 0);
  assert.equal(p.noTrackingYet, true);
  assert.notEqual(p.parseFailed, true);
});

const NAV_FORM = '<form id="ap_navbar_form" name="signIn" method="post" action="#" style="display:none"></form>';

test('signed-in pages: the hidden navbar signIn form is not a sign-in page', () => {
  const html = NAV_FORM + card({ id: '111-2222222-3333331', date: 'November 10, 2026', total: '$54.30', status: 'Arriving tomorrow', title: 'Widget Alpha' });
  const p = parseAmazonPage(doc(html), 'orders', LIST_URL);
  assert.equal(p.blocked, false); assert.equal(p.blockReason, undefined); assert.equal(p.orders.length, 1);
});

test('navbar form alongside a real sign-in form or password field is still blocked', () => {
  const real = parseAmazonPage(doc(NAV_FORM + '<form name="signIn" action="/ap/signin"></form>'), 'orders', LIST_URL);
  assert.equal(real.blocked, true); assert.equal(real.blockReason, 'sign-in');
  const pw = parseAmazonPage(doc(NAV_FORM + '<input id="ap_password" type="password">'), 'detail', DETAIL_URL);
  assert.equal(pw.blocked, true); assert.equal(pw.blockReason, 'sign-in');
});

test('blocked pages yield no data', () => {
  const signin = parseAmazonPage(doc('<form name="signIn"><input id="ap_email"></form>'), 'orders', LIST_URL);
  assert.equal(signin.blocked, true); assert.equal(signin.blockReason, 'sign-in'); assert.equal(signin.orders.length, 0);
  const cap = parseAmazonPage(doc('<form action="/errors/validateCaptcha"></form>'), 'detail', DETAIL_URL);
  assert.equal(cap.blockReason, 'captcha');
  const agent = parseAmazonPage(doc("<p>Use of an unauthorized AI agent violates Amazon's Conditions of Use</p>"), 'orders', LIST_URL);
  assert.equal(agent.blockReason, 'agent-block'); assert.equal(agent.orders.length, 0);
});

test('order list: popover address lines in separate elements are not glued together', () => {
  const popover = '<div class="a-popover-preload" id="shipToInsertionNode-shippingAddress-x"><ul><li><span>Pat Example</span></li><li><span>100 Example ST</span></li><li><span>Testville, ZZ 00000</span></li><li><span>United States</span></li></ul></div>';
  const html = `<div class="order-card js-order-card"><div class="order-header"><span>Order placed</span><span>November 10, 2026</span><span>Total</span><span>$5.00</span><span>Ship to</span>${popover}<a href="/gp/your-account/order-details?orderID=111-2222222-3333331">View order details</a></div><div class="yohtmlc-product-title"><a href="/dp/B000000001">Widget Alpha</a></div></div>`;
  const p = parseAmazonPage(doc(html), 'orders', LIST_URL);
  assert.equal(p.orders[0].shippingAddress, '100 Example ST, Testville, ZZ 00000');
});

test('order list: zip is not glued to the next line (single-line street + city line)', () => {
  const popover = '<div id="shipToInsertionNode-shippingAddress-x"><div>Pat Example</div><div>100 Example St, Testville, ZZ, 00000</div><div>Testville, ZZ 00000</div><div>United States</div></div>';
  const html = `<div class="order-card js-order-card"><div class="order-header"><span>Order placed</span><span>November 10, 2026</span><span>Total</span><span>$5.00</span>${popover}<a href="/gp/your-account/order-details?orderID=111-2222222-3333331">View order details</a></div><div class="yohtmlc-product-title"><a href="/dp/B000000001">Widget Alpha</a></div></div>`;
  const p = parseAmazonPage(doc(html), 'orders', LIST_URL);
  assert.equal(p.orders[0].shippingAddress, '100 Example St, Testville, ZZ, 00000, Testville, ZZ 00000');
});

test('detail: shippingAddress component lines stay separated', () => {
  const html = `<div id="orderDetails"><a href="/dp/B000000001">Widget Alpha item</a><div data-component="shippingAddress"><div>Ship to</div><div>Pat Example</div><div>100 Example ST</div><div>Testville, ZZ 00000</div><div>United States</div></div></div>`;
  const p = parseAmazonPage(doc(html), 'detail', 'https://www.amazon.com/gp/your-account/order-details?orderID=111-2222222-3333331');
  assert.equal(p.orders[0].shippingAddress, '100 Example ST, Testville, ZZ 00000');
});

test('order list: two orders keep their own date and total, even inside one wrapper', () => {
  const c = (id: string, date: string, total: string) => `<div><span>Order placed</span> <span>${date}</span> <span>Total</span> <span>${total}</span> <a href="/gp/your-account/order-details?orderID=${id}">View order details</a><div class="yohtmlc-product-title"><a href="/dp/B000000001">Widget ${id}</a></div><p>filler text so the block is long enough to count as an order block here</p></div>`;
  const html = `<div id="wrapper">${c('111-2222222-3333331', 'November 10, 2026', '$5.00')}${c('111-2222222-3333332', 'November 3, 2026', '$9.00')}</div>`;
  const p = parseAmazonPage(doc(html), 'orders', LIST_URL);
  assert.deepEqual(p.orders.map(o => [o.orderDate, o.cost]), [['2026-11-10', 5], ['2026-11-03', 9]]);
});
