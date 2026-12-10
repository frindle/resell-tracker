import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAmazonReturnEmail } from './amazonReturnEmail.ts';

const CONTRACT = '11111111-2222-4333-8444-555555555555';
const PREP = `https://www.amazon.com/spr/returns/prep?contractId=${CONTRACT}&rmaId=QxTestAbcRRMA&orderId=111-0000001-0000002&ingress=prep_email&ref_=E_x`;
const BODY = `Hello, Your return request is confirmed. View return request (${PREP}) Drop off by Mon, Feb 1 Dropoff location Any UPS dropoff location Item(s) in your return request Example Headset 128GB Quantity: 1 Order # 111-0000001-0000002 Reason for return: Damaged Cancel return (https://www.amazon.com/x) Return label Print label (https://www.amazon.com/y) Return summary Refund subtotal $123.45 Return shipping FREE $0.00`;
const SUBJECT = 'Return request confirmed for Example Headset 128GB';

test('parses a return confirmation', () => {
  const r = parseAmazonReturnEmail({ subject: SUBJECT, body: BODY, receivedAt: new Date('2026-01-20T12:00:00Z') });
  assert.deepEqual(r, {
    orderNumber: '111-0000001-0000002',
    contractId: CONTRACT,
    rmaId: 'QxTestAbcRRMA',
    labelUrl: `https://www.amazon.com/spr/returns/label/${CONTRACT}?rmaId=QxTestAbcRRMA`,
    dropOffBy: '2026-02-01',
    carrier: 'UPS',
    reason: 'Damaged',
    refundSubtotal: 123.45,
    qrImageUrl: null,
  });
});

test('a drop-off day without a year rolls into next year when it has passed', () => {
  const r = parseAmazonReturnEmail({ subject: SUBJECT, body: BODY, receivedAt: new Date('2026-11-28T12:00:00Z') });
  assert.equal(r?.dropOffBy, '2027-02-01');
});

test('a drop-off day later in the same year stays in it, and the received day itself counts', () => {
  const later = BODY.replace('Mon, Feb 1', 'Fri, Dec 4');
  assert.equal(parseAmazonReturnEmail({ subject: SUBJECT, body: later, receivedAt: new Date('2026-11-28T12:00:00Z') })?.dropOffBy, '2026-12-04');
  const same = BODY.replace('Mon, Feb 1', 'Sat, Nov 28');
  assert.equal(parseAmazonReturnEmail({ subject: SUBJECT, body: same, receivedAt: new Date('2026-11-28T12:00:00Z') })?.dropOffBy, '2026-11-28');
});

test('an unreadable drop-off day or location is null', () => {
  const r = parseAmazonReturnEmail({
    subject: SUBJECT, receivedAt: new Date('2026-11-28T12:00:00Z'),
    body: BODY.replace('Drop off by Mon, Feb 1', 'Drop off soon').replace('Any UPS dropoff location', 'Any Kohl\'s store'),
  });
  assert.equal(r?.dropOffBy, null);
  assert.equal(r?.carrier, null);
});

test('reads the link out of the HTML when the text part has none', () => {
  const html = `<p>Return confirmed</p><a href="https://www.amazon.com/gp/r.html?C=ABC&amp;K=XYZ&amp;U=${encodeURIComponent(PREP)}&amp;A=Q">View return request</a>`;
  const r = parseAmazonReturnEmail({ subject: SUBJECT, body: '', html, receivedAt: new Date('2026-11-28T12:00:00Z') });
  assert.equal(r?.contractId, CONTRACT);
  assert.equal(r?.rmaId, 'QxTestAbcRRMA');
  assert.equal(r?.orderNumber, '111-0000001-0000002');
});

test('a non-return Amazon email is null', () => {
  assert.equal(parseAmazonReturnEmail({ subject: 'Your Amazon.com order has shipped', body: BODY, receivedAt: new Date('2026-11-28T12:00:00Z') }), null);
});

test('a return email without a contractId is null', () => {
  const body = BODY.replace(`contractId=${CONTRACT}&`, '');
  assert.equal(parseAmazonReturnEmail({ subject: SUBJECT, body, receivedAt: new Date('2026-11-28T12:00:00Z') }), null);
});
