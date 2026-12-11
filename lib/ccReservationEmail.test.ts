import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCcEmail } from './ccReservationEmail.ts';

// Synthetic: made-up reservation id, brands and amounts.
const DETAILS = 'ID: 4242 [link example.com] Brand: Example Mart Value: $75.00 Quantity: 3 Rate: 88.50% Payment Terms: 14 days Submission Terms: 2 days';

test('declined, approved and cancelled mails give the same fields', () => {
  for (const [subject, status, lead] of [
    ['Reservation declined', 'declined', 'CardCenter has declined your reservation [link example.com]:'],
    ['Reservation approved', 'approved', 'CardCenter has approved the following reservation [link example.com]:'],
    ['Reservation cancelled', 'cancelled', 'CardCenter has cancelled the following reservation:'],
    ['Reservation canceled', 'cancelled', 'CardCenter has canceled the following reservation:'],
  ] as const) {
    const r = parseCcEmail(subject, `CardCenter ${lead} ${DETAILS} CardCenter LLC - 1 Example St`);
    assert.deepEqual(r, { kind: 'status', status, reservationId: '4242', brand: 'Example Mart', value: 75, quantity: 3, rate: 0.885 });
  }
});

test('thousands separators and a missing field', () => {
  const r = parseCcEmail('Reservation declined', 'ID: 7 Brand: Test Brand Value: $1,500.00 Quantity: 1');
  assert.equal(r?.kind === 'status' && r.value, 1500);
  assert.equal(r?.kind === 'status' && r.rate, null);
});

test('comment mail: brand, quantity, value from the subject and the staff note from the body', () => {
  const body = 'Staff Person commented on Example Mart 2x$100.00 to CardCenter [link example.com]: > Please submit the cards soon. > Thank you! View Reservation [link example.com] CardCenter LLC - 1 Example St';
  const r = parseCcEmail('New comment on Example Mart 2x$100.00 to CardCenter', body);
  assert.deepEqual(r, { kind: 'comment', brand: 'Example Mart', quantity: 2, value: 100, comment: 'Please submit the cards soon. Thank you!' });
});

test('comment note is capped', () => {
  const body = `Staff commented on A 1x$5.00 to CardCenter: > ${'word '.repeat(400)} View Reservation`;
  const r = parseCcEmail('New comment on A 1x$5.00 to CardCenter', body);
  assert.equal(r?.kind === 'comment' && r.comment.length, 500);
});

test('other mail is not a CardCenter reservation mail', () => {
  assert.equal(parseCcEmail('Your payment has been sent', DETAILS), null);
  assert.equal(parseCcEmail('Reservation reminder', DETAILS), null);
});
