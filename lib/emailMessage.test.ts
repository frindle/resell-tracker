import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseRawOrderEmail } from './emailMessage.ts';

// Tuta forwards: no "Forwarded message" marker, the retailer's Date line above
// its From line, an addy.io banner, and a text/plain part that is the HTML
// flattened into one long line. Synthetic people, addresses and numbers.

const ORDER = '111-2223334-4445556';

function tutaForward(subject: string, plain: string, html: string, date = 'Sun, 15 Nov 2026 14:02:15 -0800') {
  return [
    'From: Sam <sam@home.example.test>',
    'To: sam@orders.example.test',
    `Subject: FWD: ${subject}`,
    `Date: ${date}`,
    'Message-ID: <fwd-1@home.example.test>',
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="b1"',
    '',
    '--b1',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    plain,
    '--b1',
    'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    html,
    '--b1--',
    '',
  ].join('\r\n');
}

const head = (date: string, alias: string, subject: string) =>
  `Date: ${date}\nFrom: ${alias}\nTo: shop@alias.example.test\nSubject: ${subject}\n`;
const headHtml = (date: string, alias: string, subject: string) =>
  `<div>Date: ${date}<br>From: ${alias}<br>To: shop@alias.example.test<br>Subject: ${subject}<br></div>`;
const banner = (sender: string) =>
  `<p>To: shop@alias.example.test (Created automatically by catch-all)</p><p>From: ${sender}</p><p>Actions: Deactivate | Block email | Block domain</p><p>Removed 5 tracking pixels - View report</p>`;
const lines = (ls: string[]) => ls.map(l => `<div>${l}</div>`).join('');

test('Tuta-forwarded Amazon order: reads the HTML part, the original date and sender', async () => {
  const subject = 'Ordered 3 items: Laptops';
  const alias = 'amazon+auto-confirm=amazon.com@alias.example.test';
  const plain = head('Nov 13, 2026, 22:30', alias, subject)
    + `\n> Arriving Tuesday> > 3 Laptops> Sam - springfield, ZZ> Order #> > ‫${ORDER}> > Grand Total: $899.97`;
  const html = headHtml('Nov 13, 2026, 22:30', alias, subject) + '<blockquote>' + banner('auto-confirm@amazon.com')
    + lines(['Arriving Tuesday', '3 Laptops', 'Sam - springfield, ZZ', `Order # &#x202B;${ORDER}`, 'View or edit order', 'Grand Total: $899.97'])
    + '</blockquote>';
  const r = await parseRawOrderEmail(tutaForward(subject, plain, html), 'k1', { shared: true, envelopeTo: 'sam@orders.example.test' });
  assert.ok(r);
  assert.equal(r.platform, 'Amazon');
  assert.equal(r.kind, 'ordered');
  assert.equal(r.forwarded, true);
  assert.equal(r.orderNumber, ORDER);
  assert.equal(r.cost, 899.97);
  assert.equal(r.itemDescription, 'Laptops (3 items)');
  assert.equal(r.shippingAddress, 'Sam - springfield, ZZ');
  assert.equal(r.from, 'auto-confirm@amazon.com');
  assert.deepEqual(r.senders, ['auto-confirm@amazon.com']);
  assert.equal(r.date, new Date(2026, 10, 13, 22, 30).toISOString());
  assert.equal(r.recipients[0], 'sam@orders.example.test');
  assert.ok(r.rawSnippet.startsWith('Arriving Tuesday'), r.rawSnippet);
  // Sent Fri Nov 13 (Pacific): "Arriving Tuesday" is Nov 17.
  assert.deepEqual(r.expected, { start: '2026-11-17', end: '2026-11-17' });
});

const lenovoLines = (title: string) => [
  title, 'Order Number: K100200300', 'Order Placed: 11/15/2026', 'Sam,',
  'ITEM', 'DELIVERY METHOD', 'QTY', 'TOTAL PRICE',
  'Yoga 7 2-in-1 (14″ AMD)', '83JR0003US', 'Standard', '1', '$767.12',
  'Billing Details:', '100 Test St', 'Springfield', 'US-ZZ', '00001-0001', 'United States of America',
  'Shipping Details:', '100 Test St', 'Springfield', 'US-ZZ', '00001-0001', 'United States of America',
  'Sub total:', '$1,599.99', 'Instant Savings:', '-$750.00', 'Total:', '$767.12',
];

for (const [subject, kind, cost] of [
  ['Thank you for your order!', 'ordered', 767.12],
  ['Your order has shipped!', 'shipped', 767.12],
] as const) {
  test(`Tuta-forwarded Lenovo "${subject}" parses as ${kind}`, async () => {
    const alias = 'lenovo+lenovomail=lenovo.com@alias.example.test';
    const body = lenovoLines(subject);
    const plain = head('Nov 15, 2026, 12:09', alias, subject) + '\n> ' + body.join('> ');
    const html = headHtml('Nov 15, 2026, 12:09', alias, subject) + banner('lenovomail@lenovo.com') + lines(body);
    const r = await parseRawOrderEmail(tutaForward(subject, plain, html), 'k2', { shared: true });
    assert.ok(r);
    assert.equal(r.platform, 'Lenovo');
    assert.equal(r.kind, kind);
    assert.equal(r.orderNumber, 'K100200300');
    assert.equal(r.cost, cost);
    assert.equal(r.itemDescription, 'Yoga 7 2-in-1 (14″ AMD)');
    assert.equal(r.shippingAddress, '100 Test St, Springfield, US-ZZ, 00001-0001');
    assert.equal(r.date, new Date(2026, 10, 15, 12, 9).toISOString());
  });
}

test('a forwarded Date later than the forward itself is ignored', async () => {
  const subject = 'Ordered 3 items: Laptops';
  const alias = 'amazon+auto-confirm=amazon.com@alias.example.test';
  const html = headHtml('Dec 25, 2027, 10:00', alias, subject) + lines([`Order # ${ORDER}`, 'Grand Total: $1.00']);
  const r = await parseRawOrderEmail(tutaForward(subject, '', html), 'k3', { shared: true });
  assert.ok(r);
  assert.equal(r.date, '2026-11-15T22:02:15.000Z');
});

test('a plain text part that already has everything keeps being used', async () => {
  const raw = [
    'From: Amazon.com <auto-confirm@amazon.com>',
    'To: sam@orders.example.test',
    'Subject: Ordered: "Widget"',
    'Date: Sun, 15 Nov 2026 13:05:00 -0800',
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="b2"',
    '',
    '--b2',
    'Content-Type: text/plain; charset=utf-8',
    '',
    `Order # ${ORDER}\nShip to\nSAM EXAMPLE\n100 TEST ST\nSPRINGFIELD, ZZ 00001\n\nOrder Total: $203.29`,
    '--b2',
    'Content-Type: text/html; charset=utf-8',
    '',
    `<p>Order # ${ORDER}</p><p>Order Total: $999.99</p>`,
    '--b2--',
    '',
  ].join('\r\n');
  const r = await parseRawOrderEmail(raw, 'k4', { shared: true });
  assert.ok(r);
  assert.equal(r.cost, 203.29);
  assert.equal(r.shippingAddress, 'SAM EXAMPLE, 100 TEST ST, SPRINGFIELD, ZZ 00001');
  assert.equal(r.date, '2026-11-15T21:05:00.000Z');
});

test('Costco order: the summary is raw HTML inside text/plain; the total is read, not the unit price', async () => {
  // Shape of Costco's order email: item lines as text, then the order
  // summary table as HTML markup in the same text/plain part. Synthetic numbers.
  const plain = [
    'Thank you for ordering!',
    'Your Order',
    'View order details (https://www.costco.com/OrderStatusDetailsView?orderNumber=1330000099)',
    'Brand 65&quot; Class TV (https://www.costco.com/.product.1234567.html)',
    'Brand 65&quot; Class TV (https://www.costco.com/.product.1234567.html)',
    'Item', '1234567', 'Price', '$100.00', 'Quantity', '5',
    'Order Placed', '11/17/2026', 'Membership Number', '111122223333',
    '<!--[if mso]><table><tr><td><![endif]--><!-- Container for Order Summary --><table role="presentation"><tbody>',
    '<tr><td valign="top" width="50%"><p style="margin:0">Subtotal</p></td><td align="right"><p style="margin:0">$500.00</p></td></tr>',
    '<!-- Discount on Order -->',
    '<tr><td valign="top" width="50%"><p style="margin:0">Discount on Order</p></td><td align="right"><p style="margin:0">- $80.00</p></td></tr>',
    '<!-- Shipping & Handling -->',
    '<tr><td valign="top" width="50%"><p style="margin:0">Shipping &amp; Handling</p></td><td align="right"><p style="margin:0">$0.00</p></td></tr>',
    '<!-- Final Total Row -->',
    '<tr><td valign="top" width="50%" style="padding-top:8px;border-top:1px solid #ccc"><p style="margin:0;font-weight:bold">Total</p></td><td align="right"><p style="margin:0;font-weight:bold">$420.00</p></td></tr>',
    '</tbody></table></td></tr></tbody></table><!--[if mso]></td></tr></table><![endif]-->',
    'Members Also Like', 'Patio Set', '$999.99',
  ].join('\n');
  const html = lines([
    'Thank you for ordering!', 'Brand 65&quot; Class TV', 'Item', '1234567', 'Price', '$100.00', 'Quantity', '5',
    'Subtotal', '$500.00', 'Discount on Order', '- $80.00', 'Total', '$420.00', 'Members Also Like', 'Patio Set', '$999.99',
  ]);
  const raw = [
    'From: Costco <Costco@orders.costco.com>',
    'To: sam@orders.example.test',
    'Subject: Your Costco.com Order Number 1330000099 Was Received',
    'Date: Tue, 17 Nov 2026 07:22:05 -0800',
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="b9"',
    '',
    '--b9', 'Content-Type: text/plain; charset=utf-8', '', plain,
    '--b9', 'Content-Type: text/html; charset=utf-8', '', html,
    '--b9--', '',
  ].join('\r\n');
  const r = await parseRawOrderEmail(raw, 'k-costco', { shared: true });
  assert.ok(r);
  assert.equal(r.platform, 'Costco');
  assert.equal(r.orderNumber, '1330000099');
  assert.equal(r.cost, 420);
  assert.equal(r.itemDescription, 'Brand 65" Class TV (x5)');
});

test('buying group mail is never read as an order, even when it names a store, an order and a cancel', async () => {
  const cases = [
    { alias: 'noreply+support=buyinggroup.com@alias.example.test', sender: 'support@buyinggroup.com',
      subject: 'Here is your RECEIPT - Receipt r-1234567890 from Buying Group',
      text: 'We have received your order.> Tracking #:> 1Z999AA10123456784> Qty:> 2> Commitment:> cm-1234567890> Price:> $199.99' },
    { alias: 'deals+no-reply=mail.bfmr.com@alias.example.test', sender: 'no-reply@mail.bfmr.com',
      subject: 'Your reservation for the Amazon order was cancelled',
      text: `Your reservation was cancelled. Amazon Order # ${ORDER}` },
    { alias: 'hello+team=bigskybuyers.com@alias.example.test', sender: 'team@bigskybuyers.com',
      subject: 'Walmart order shipped: check in your package',
      text: 'Order # 2000123456789 shipped. Tracking 1Z999AA10123456784' },
  ];
  for (const c of cases) {
    const plain = head('Nov 17, 2026, 08:55', c.alias, c.subject) + `\n> ${c.text}`;
    const html = headHtml('Nov 17, 2026, 08:55', c.alias, c.subject) + '<blockquote>' + banner(c.sender) + lines([c.text]) + '</blockquote>';
    const r = await parseRawOrderEmail(tutaForward(c.subject, plain, html), 'g1', { shared: true, envelopeTo: 'sam@orders.example.test' });
    assert.equal(r, null, c.sender);
  }
});

test('a store address that only mentions a group domain is still read', async () => {
  const subject = 'Ordered: "Widget"';
  const alias = 'amazon+auto-confirm=amazon.com@alias.example.test';
  const plain = head('Nov 13, 2026, 22:30', alias, subject) + `\n> Order #> ${ORDER}> Ship to buyinggroup.com warehouse> Grand Total: $50.00`;
  const html = headHtml('Nov 13, 2026, 22:30', alias, subject) + '<blockquote>' + banner('auto-confirm@amazon.com')
    + lines([`Order # ${ORDER}`, 'Ship to buyinggroup.com warehouse', 'Grand Total: $50.00']) + '</blockquote>';
  const r = await parseRawOrderEmail(tutaForward(subject, plain, html), 'g2', { shared: true, envelopeTo: 'sam@orders.example.test' });
  assert.ok(r);
  assert.equal(r.platform, 'Amazon');
  assert.equal(r.orderNumber, ORDER);
});

test('Walmart cancellation: the item comes from the product image text, whole title and quantity', async () => {
  const html = '<html><body><p>Your delivery was canceled</p><p>Order number: 2000000-1000001</p>'
    + '<img alt="Walmart home page" src="https://img.example.test/a.png">'
    + '<img alt="quantity 2 item Acme Laptop 14 inch 2K Display Silver" src="https://img.example.test/p.png">'
    + '<p>Temporary hold released $458.00</p></body></html>';
  const raw = ['From: Walmart.com <help@walmart.com>', 'To: sam@orders.example.test', 'Subject: Canceled: delivery of Acme Laptop 14 inch... +1 item',
    'Date: Thu, 19 Nov 2026 09:00:00 -0800', 'MIME-Version: 1.0', 'Content-Type: text/html; charset=utf-8', '', html, ''].join('\r\n');
  const r = await parseRawOrderEmail(raw, 'k', { shared: true });
  assert.ok(r);
  assert.equal(r.kind, 'cancelled');
  assert.equal(r.itemDescription, 'Acme Laptop 14 inch 2K Display Silver (x2)');
});

test('Walmart delivered mail carries product images only: no delivery photo is read', async () => {
  const html = '<html><body><p>Your package arrived</p><p>Order #2000000-1000001</p><img alt="store delivery illustrator" src="https://img.example.test/s.png">'
    + '<img alt="quantity 1 item Widget Pro" src="https://img.example.test/p.png"></body></html>';
  const raw = ['From: Walmart.com <help@walmart.com>', 'To: sam@orders.example.test', 'Subject: Delivered: Widget Pro',
    'Date: Thu, 19 Nov 2026 09:00:00 -0800', 'MIME-Version: 1.0', 'Content-Type: text/html; charset=utf-8', '', html, ''].join('\r\n');
  const r = await parseRawOrderEmail(raw, 'k', { shared: true });
  assert.ok(r);
  assert.equal(r.itemDescription, 'Widget Pro');
  assert.equal(r.kind, 'delivered');
  assert.deepEqual(r.trackingNumbers, []);
});

test('multi-order Amazon email: HTML carrier links are not added to the main order', async () => {
  const A1 = '111-0000001-0000001';
  const A2 = '111-0000002-0000002';
  const html = '<html><body>'
    + `<div>1 items: Electronics</div><div>Order # ${A1}</div>`
    + `<div>3 items: Toys</div><div>Order # ${A2}</div>`
    + '<a href="https://www.example.com/progress-tracker/package?trackingId=TBA000000000009">Track package</a></body></html>';
  const raw = ['From: Amazon <shipment-tracking@amazon.com>', 'To: sam@orders.example.test', 'Subject: Shipped 4 items: Electronics, Toys',
    'Date: Thu, 19 Nov 2026 09:00:00 -0800', 'MIME-Version: 1.0', 'Content-Type: text/html; charset=utf-8', '', html, ''].join('\r\n');
  const r = await parseRawOrderEmail(raw, 'k', { shared: true });
  assert.ok(r);
  assert.equal(r.extraOrders?.length, 1);
  assert.deepEqual(r.trackingNumbers, []);
  assert.deepEqual(r.extraOrders![0].trackingNumbers, []);
});

test('single-order Amazon email: HTML carrier links still add tracking', async () => {
  const html = '<html><body><div>2 items: Electronics</div><div>Order # 111-0000001-0000001</div>'
    + '<a href="https://www.example.com/progress-tracker/package?trackingId=TBA000000000009">Track package</a></body></html>';
  const raw = ['From: Amazon <shipment-tracking@amazon.com>', 'To: sam@orders.example.test', 'Subject: Shipped: Electronics',
    'Date: Thu, 19 Nov 2026 09:00:00 -0800', 'MIME-Version: 1.0', 'Content-Type: text/html; charset=utf-8', '', html, ''].join('\r\n');
  const r = await parseRawOrderEmail(raw, 'k', { shared: true });
  assert.ok(r);
  assert.equal(r.extraOrders, undefined);
  assert.deepEqual(r.trackingNumbers, ['TBA000000000009']);
});

test('Amazon box for two orders that prints one order number: the Track package link gives the other', async () => {
  const A1 = '111-0000001-0000001';
  const A2 = '111-0000002-0000002';
  const mail = (linked: string) => {
    const track = `https://www.amazon.com/progress-tracker/package?_encoding=UTF8&orderId=${linked}&packageIndex=0&shipmentId=Xx1&vt=NOTIFICATIONS`;
    const html = '<html><body><div>Arriving tomorrow</div><div>5 items: 2 Wearable Technology, 3 Fitness Technology</div>'
      + `<div>Order # ${A1}</div><a href="https://www.amazon.com/gp/r.html?C=X&amp;U=${encodeURIComponent(track)}&amp;H=Y">Track package</a><div>Total $657.97</div></body></html>`;
    return ['From: Amazon <shipment-tracking@amazon.com>', 'To: sam@orders.example.test', 'Subject: Shipped 5 items: Wearable Technology, Fitness Technology',
      'Date: Thu, 19 Nov 2026 09:00:00 -0800', 'MIME-Version: 1.0', 'Content-Type: text/html; charset=utf-8', '', html, ''].join('\r\n');
  };
  const r = await parseRawOrderEmail(mail(A2), 'k', { shared: true });
  assert.ok(r);
  assert.equal(r.orderNumber, A1);
  assert.deepEqual(r.extraOrders, [{ orderNumber: A2, itemDescription: '', trackingNumbers: [] }]);
  assert.equal(r.boxUnits, 5);
  assert.deepEqual([r.itemDescription, r.cost, r.trackingNumbers], ['', 0, []]);
  const single = await parseRawOrderEmail(mail(A1), 'k', { shared: true });
  assert.equal(single?.extraOrders, undefined);
  assert.equal(single?.boxUnits, undefined);
});

test('multi-order Amazon email: a split HTML part wins over a plain part with tracking and no headings', async () => {
  const A1 = '111-0000001-0000001';
  const A2 = '111-0000002-0000002';
  const plain = ['Your packages have shipped.', `Order # ${A1}`, 'Track package: TBA000000000001', `Order # ${A2}`, 'Track package: TBA000000000002'].join('\n');
  const html = '<html><body>'
    + `<div>1 items: Electronics</div><div>Order # ${A1}</div>`
    + `<div>3 items: Toys</div><div>Order # ${A2}</div></body></html>`;
  const raw = ['From: Amazon <shipment-tracking@amazon.com>', 'To: sam@orders.example.test', 'Subject: Shipped 4 items: Electronics, Toys',
    'Date: Thu, 19 Nov 2026 09:00:00 -0800', 'MIME-Version: 1.0', 'Content-Type: multipart/alternative; boundary="b1"', '',
    '--b1', 'Content-Type: text/plain; charset=utf-8', '', plain,
    '--b1', 'Content-Type: text/html; charset=utf-8', '', html, '--b1--', ''].join('\r\n');
  const r = await parseRawOrderEmail(raw, 'k', { shared: true });
  assert.ok(r);
  assert.equal(r.orderNumber, A1);
  assert.equal(r.extraOrders?.length, 1);
  assert.equal(r.extraOrders![0].orderNumber, A2);
  assert.deepEqual(r.trackingNumbers, []);
  assert.deepEqual(r.extraOrders![0].trackingNumbers, []);
});

test('a BuyingGroup price-change notice (HTML in its text part) comes back as a price change', async () => {
  const raw = [
    'From: BuyingGroup <support@buyinggroup.com>',
    'To: sam@orders.example.test',
    'Subject: Commitment Price Change Scheduled',
    'Date: Mon, 23 Nov 2026 03:05:10 +0000',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    '',
    '<html><body><p>Price change scheduled on: CM-1000000001,<br>New price will be: 599.00<br>New comission will be: 2.00<br>On Nov. 23, 2026, 4 a.m..</p></body></html>',
    '',
  ].join('\r\n');
  const r = await parseRawOrderEmail(raw, 'k-bgprice', { shared: true, bgReceipts: true });
  assert.ok(r);
  assert.equal(r.platform, 'BuyingGroup');
  assert.equal(r.kind, 'other');
  assert.deepEqual(r.bgPriceChange, { commitmentId: 'CM-1000000001', price: 599, commission: 2, when: 'Nov. 23, 2026, 4 a.m.', effectiveAt: '2026-11-23T04:00:00.000Z' });
  // Without bgReceipts the caller didn't ask for BuyingGroup notices: it stays in the inbox.
  assert.equal(await parseRawOrderEmail(raw, 'k-bgprice2', { shared: true }), null);
});

// --- Amazon undeliverable packages are cancels, not returns (synthetic) ---

const amazonMail = (subject: string, text: string) => [
  'From: Amazon <auto-confirm@amazon.com>', 'To: sam@orders.example.test', `Subject: ${subject}`,
  'Date: Sun, 15 Nov 2026 14:02:15 -0800', 'Message-ID: <amz-1@amazon.example.test>', 'MIME-Version: 1.0',
  'Content-Type: text/plain; charset=utf-8', '', text, '',
].join('\r\n');

test('an undeliverable-package refund carries a cancel and no return event', async () => {
  const r = await parseRawOrderEmail(amazonMail('Refund issued for Example Widget Pro...',
    "We're sorry to inform you that your package is being returned to us by the carrier and couldn't be delivered. We've issued your refund.\nOrder # 111-0000000-0000000\nRefund total: $20.58"), 'u1');
  assert.ok(r);
  assert.equal(r.kind, 'cancelled');
  assert.equal(r.amazonReturnEvent, undefined);
  assert.equal(r.cancel?.undeliverable, true);
  assert.equal(r.cancel?.amount, 20.58);
  assert.equal(r.orderNumber, '111-0000000-0000000');

  const und = await parseRawOrderEmail(amazonMail('Undeliverable: "Example Widget Pro..."', 'Your package cannot be delivered\nUndeliverable\nOrder # 111-0000000-0000000'), 'u2');
  assert.equal(und?.kind, 'cancelled');
  assert.equal(und?.itemDescription, 'Example Widget Pro');
  assert.equal(und?.amazonReturnEvent, undefined);
});

test('a normal Amazon return refund (with an RMA link) still yields a refunded return event', async () => {
  const link = 'https://www.amazon.com/spr/returns/prep?rmaId=QxTestAbcRRMA&orderId=111-0000000-0000000';
  for (const subject of ['Refund issued for your return of Example Widget', 'Advance refund issued for Example Widget']) {
    const r = await parseRawOrderEmail(amazonMail(subject, `Your refund was issued for the item you returned. View (${link}) Order # 111-0000000-0000000 Refund total: $20.58`), 'n1');
    assert.equal(r?.kind, 'refund');
    assert.equal(r?.amazonReturnEvent?.kind, 'refunded');
    assert.equal(r?.amazonReturnEvent?.rmaId, 'QxTestAbcRRMA');
    assert.equal(r?.cancel, undefined);
  }
});

test('an Uber gift receipt carries its redeem link non-enumerably and masks it in the snippet', async () => {
  const id = '00000000-0000-4000-8000-000000000000';
  const link = `https://www.uber.com/gifts/redeem?transactionId=${id}&productType=giftcard&nocache=true`;
  const raw = ['From: Uber Receipts <noreply@uber.com>', 'To: sam@orders.example.test', 'Subject: Uber: Your receipt',
    'Date: Thu, 03 Dec 2026 14:06:00 -0800', 'Message-ID: <u1@uber.example.test>', 'Content-Type: text/plain; charset=utf-8', '',
    'Dec 3, 2026 , 2:05 PM', 'Thanks for your One4all Retail Therapy gift card purchase, Sam!',
    'Total $170.00', 'Gift card amount $200.00', 'Product name One4all Retail Therapy eGift', `Redeem: ${link}`, ''].join('\r\n');
  const r = await parseRawOrderEmail(raw, 'u1');
  assert.equal(r?.orderNumber, 'UBER-20261203-1405');
  assert.equal(r?.uberRedeemLink, `https://www.uber.com/gifts/redeem?transactionId=${id}&productType=giftcard`);
  assert.ok(!JSON.stringify(r).includes(id), 'link not in JSON');
  assert.ok(!r?.rawSnippet.includes(id), 'link not in snippet');
});

test('the separate Uber gift email is kept for its redeem link when the inbox drops non-orders', async () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const link = `https://www.uber.com/gifts/redeem?transactionId=${id}&amp;productType=giftcard&amp;nocache=true`;
  const raw = ['From: Uber <uber@uber.com>', 'To: sam@orders.example.test', 'Subject: Sam has sent you a gift.',
    'Date: Mon, 14 Dec 2026 16:46:56 +0000', 'Message-ID: <g1@uber.example.test>', 'Content-Type: text/html; charset=utf-8', '',
    `<p>Click below to redeem</p><a href="${link}">Redeem gift</a>`, ''].join('\r\n');
  const r = await parseRawOrderEmail(raw, 'g1', { shared: true, noise: true });
  assert.equal(r?.orderNumber, '');
  assert.equal(r?.uberRedeemLink, `https://www.uber.com/gifts/redeem?transactionId=${id}&productType=giftcard`);
  assert.equal(r?.date, '2026-12-14T16:46:56.000Z');
  assert.ok(!JSON.stringify(r).includes(id), 'link not in JSON');
});

test('Amazon eGift mail keeps its gc/n link non-enumerably and masks it in the snippet', async () => {
  const id = 'TESTID0001';
  const raw = ['From: Amazon Gift Cards <gc@gift-cards.amazon.com>', 'To: sam@orders.example.test', 'Subject: Alex Sent You a Gift Card for Chipotle',
    'Date: Mon, 14 Dec 2026 18:00:00 +0000', 'Message-ID: <a1@amazon.example.test>', 'Content-Type: text/plain; charset=utf-8', '',
    `Great News! Alex sent you a $50.00 gift card for Chipotle https://www.amazon.com/gc/n/${id}`, ''].join('\r\n');
  const r = await parseRawOrderEmail(raw, 'a1', { shared: true, noise: true });
  assert.deepEqual(r?.amazonGift, { kind: 'gift', brand: 'Chipotle', amount: 50, link: `https://www.amazon.com/gc/n/${id}`, at: '2026-12-14T18:00:00.000Z' });
  assert.ok(!JSON.stringify(r).includes(id), 'link not in JSON');
  assert.ok(!r?.rawSnippet.includes(id), 'link not in snippet');
});

test('Amazon "your <w> order <n> has been canceled" is a cancellation the store states (issue #577)', async () => {
  // Hand-built from the subject shape and an existing Amazon cancel fixture (the stored sample was not reachable).
  const [, , subj, , ...rest] = readFileSync(new URL('./fixtures/escalations/bcd45000e446-triage-amazon-bcd45000.txt', import.meta.url), 'utf8').split('\n');
  const subject = subj.replace(/^Subject:\s*/, '').replace(/<n>/g, '111-0000000-0000000').replace(/<w>/g, 'prime');
  const raw = ['From: Amazon.com <order-update@amazon.com>', 'To: sam@orders.example.test', `Subject: ${subject}`, 'Date: Mon, 14 Dec 2026 10:00:00 +0000',
    'Message-ID: <m577@x.test>', 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', '', rest.join('\n'), ''].join('\r\n');
  const r = await parseRawOrderEmail(raw, 'k577', { noise: true });
  assert.equal(r?.kind, 'cancelled');
  assert.notEqual(r?.cancel?.confirmed, false);
});
