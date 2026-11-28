import test from 'node:test';
import assert from 'node:assert/strict';
import { parseWalmartReturnLabel, pickReturnRowForLabel, orderDigits } from './walmartReturnLabel.ts';
import { parseRawOrderEmail } from './emailMessage.ts';

// Synthetic numbers and addresses only. The two FedEx numbers pass the 12-digit check.
const FEDEX = '781234567011';
const FEDEX2 = '781234567022';
const ORDER = '200012345678901';

const body = (extra: string) => `Hi Sam,\n\nYour return label is ready. Print it or show the QR code at a drop-off point.\n\nReturn for order #${ORDER}\n${extra}\n\nQuestions? Visit walmart.com/help.`;

test('reads the FedEx tracking from a return-label email, in plain digits or 4-4-4 groups', () => {
  for (const t of [FEDEX, '7812 3456 7011']) {
    const r = parseWalmartReturnLabel({ platform: 'Walmart', subject: 'Your return label is ready', body: body(`FedEx tracking number: ${t}`), orderNumber: ORDER });
    assert.deepEqual(r, { orderNumber: ORDER, trackingNumbers: [FEDEX] });
  }
});

test('reads the number from a FedEx tracking link', () => {
  const r = parseWalmartReturnLabel({
    platform: 'Walmart', subject: 'Print your return label', body: body('Track it with FedEx'),
    html: `<a href="https://www.fedex.com/fedextrack/?trknbr=${FEDEX}">Track</a>`, orderNumber: ORDER,
  });
  assert.deepEqual(r?.trackingNumbers, [FEDEX]);
});

test('never takes the order number for tracking', () => {
  const r = parseWalmartReturnLabel({ platform: 'Walmart', subject: 'Your return label', body: body(`FedEx order ${ORDER}`), orderNumber: ORDER });
  assert.equal(r, null);
});

test('not a return label: other platforms, order and shipping mail, refund notices, no FedEx number', () => {
  const ok = body(`FedEx tracking number: ${FEDEX}`);
  assert.equal(parseWalmartReturnLabel({ platform: 'Amazon', subject: 'Your return label', body: ok }), null);
  assert.equal(parseWalmartReturnLabel({ platform: 'Walmart', subject: 'Your order has shipped', body: `FedEx tracking number: ${FEDEX}`, orderNumber: ORDER }), null);
  assert.equal(parseWalmartReturnLabel({ platform: 'Walmart', subject: 'Refund issued for your return', body: ok }), null);
  assert.equal(parseWalmartReturnLabel({ platform: 'Walmart', subject: 'Your return label', body: body('No carrier details yet') }), null);
});

test('picks the one open return row without tracking', () => {
  assert.deepEqual(pickReturnRowForLabel([{ id: 1, status: 'requested', returnTracking: null }], [FEDEX]), { id: 1, tracking: FEDEX });
  // A refunded row and a row that has its number are not candidates.
  assert.deepEqual(pickReturnRowForLabel([
    { id: 1, status: 'refunded', returnTracking: null }, { id: 2, status: 'in_transit', returnTracking: FEDEX2 }, { id: 3, status: 'requested', returnTracking: null },
  ], [FEDEX]), { id: 3, tracking: FEDEX });
});

test('leaves ambiguous or already-filled rows alone', () => {
  const two = [{ id: 1, status: 'requested', returnTracking: null }, { id: 2, status: 'requested', returnTracking: null }];
  assert.equal(pickReturnRowForLabel(two, [FEDEX]), null);
  assert.equal(pickReturnRowForLabel([{ id: 1, status: 'requested', returnTracking: null }], [FEDEX, FEDEX2]), null);
  assert.equal(pickReturnRowForLabel([{ id: 1, status: 'requested', returnTracking: '7812 3456 7011' }], [FEDEX]), null);
  assert.equal(pickReturnRowForLabel([], [FEDEX]), null);
});

test('orderDigits ignores dashes', () => assert.equal(orderDigits('2000123-456789'), '2000123456789'));

test('a raw Walmart return-label message carries returnLabel and is not an order update', async () => {
  const raw = [
    'From: Walmart <help@walmart.example.test>', 'To: sam@orders.example.test', 'Subject: Your return label is ready',
    'Date: Sun, 15 Nov 2026 14:02:15 -0800', 'Message-ID: <rl-1@walmart.example.test>', 'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8', '', body(`FedEx tracking number: ${FEDEX}`),
  ].join('\r\n');
  const m = await parseRawOrderEmail(raw, 'k1', { shared: true });
  assert.equal(m?.platform, 'Walmart');
  assert.deepEqual(m?.returnLabel?.trackingNumbers, [FEDEX]);
  assert.equal(orderDigits(m?.returnLabel?.orderNumber), ORDER);
});

test('a FedEx return pickup confirmation (HTML only) carries the label tracking', async () => {
  const html = `<html><head><style>.x { color: #000; }</style></head><body><p>Pickup scheduled between 9am - 7pm.</p>
<h1>Your return pickup is scheduled</h1><p>Hi Sam, the return pickup you requested is scheduled for Tue, Dec 1.</p>
<ol><li>Repackage the items.</li><li>Print and attach the prepaid label at the end of this email.</li><li>FedEx will stop by during the scheduled window.</li></ol>
<p>Refund total $40.00</p><p>Order number 2000123-45678901</p><p>FedEx tracking number ${FEDEX}</p><p>Wireless Controller Qty: 2</p></body></html>`;
  const raw = [
    'From: Walmart <help@walmart.example.test>', 'To: sam@orders.example.test', 'Subject: Return pickup confirmation: Tue, Dec 1',
    'Date: Thu, 26 Nov 2026 13:32:00 -0800', 'Message-ID: <rp-1@walmart.example.test>', 'MIME-Version: 1.0',
    'Content-Type: text/html; charset=utf-8', '', html,
  ].join('\r\n');
  const m = await parseRawOrderEmail(raw, 'k2', { shared: true });
  assert.equal(m?.platform, 'Walmart');
  assert.deepEqual(m?.returnLabel?.trackingNumbers, [FEDEX]);
  assert.equal(orderDigits(m?.returnLabel?.orderNumber), '200012345678901');
  // The plain parser takes the subject alone too, and a pickup notice with no FedEx number stays null.
  assert.deepEqual(parseWalmartReturnLabel({ platform: 'Walmart', subject: 'Your return pickup is scheduled', body: `Order number 2000123-45678901\nFedEx tracking number ${FEDEX}`, orderNumber: '2000123-45678901' })?.trackingNumbers, [FEDEX]);
  assert.equal(parseWalmartReturnLabel({ platform: 'Walmart', subject: 'Return pickup confirmation', body: 'Pickup window Tue' }), null);
});

test('a pickup email with a document/pdf attachment lists the label PDF, not the inline image', async () => {
  const html = `<html><body><p>Print and attach the prepaid label at the end of this email.</p><p>Order number 2000123-45678901</p>
<p>FedEx tracking number ${FEDEX}</p><img src="cid:logo@example.test"></body></html>`;
  const pdf = Buffer.from('%PDF-1.4 test');
  const png = Buffer.from('not really a png');
  const raw = [
    'From: Walmart <help@walmart.example.test>', 'To: sam@orders.example.test', 'Subject: Return pickup confirmation: Tue, Dec 1',
    'Date: Thu, 26 Nov 2026 13:32:00 -0800', 'Message-ID: <rp-2@walmart.example.test>', 'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="b1"', '',
    '--b1', 'Content-Type: text/html; charset=utf-8', '', html,
    '--b1', 'Content-Type: image/png; name="logo.png"', 'Content-Transfer-Encoding: base64', 'Content-ID: <logo@example.test>',
    'Content-Disposition: inline; filename="logo.png"', '', png.toString('base64'),
    '--b1', 'Content-Type: document/pdf; name="3f2b8c1e-5d4a-4e7b-9a10-0c1d2e3f4a5b.pdf"', 'Content-Transfer-Encoding: base64',
    'Content-Disposition: attachment; filename="3f2b8c1e-5d4a-4e7b-9a10-0c1d2e3f4a5b.pdf"', '', pdf.toString('base64'),
    '--b1--', '',
  ].join('\r\n');
  const m = await parseRawOrderEmail(raw, 'k3', { shared: true });
  assert.deepEqual(m?.returnLabel?.trackingNumbers, [FEDEX]);
  assert.deepEqual(m?.returnLabel?.labelPdfs, [{ filename: '3f2b8c1e-5d4a-4e7b-9a10-0c1d2e3f4a5b.pdf', size: pdf.length }]);
});
