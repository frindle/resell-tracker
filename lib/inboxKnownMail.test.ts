import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyKnownMail, knownMailReason } from './inboxKnownMail.ts';

// Synthetic mails: made-up ids, brands and text.
const at = new Date('2026-12-10T18:00:00Z');
const mail = (subject: string, body: string) => classifyKnownMail({ subject, body, receivedAt: at });

test('BuyingGroup tracking deadline notice is informational', () => {
  const k = mail('Action Required: Tracking Upload Deadline Now Active', 'Deal: DL-900001 — Example Widget You have 12 hours remaining.');
  assert.equal(k?.type, 'bg_tracking');
  assert.match(knownMailReason(k!), /informational/);
});

test('CardCenter status and comment mail', () => {
  const s = mail('Reservation declined', 'CardCenter has declined your reservation: ID: 4242 Brand: Example Mart Value: $75.00 Quantity: 3 Rate: 80.00%');
  assert.equal(s?.type === 'cc_status' && s.event.status, 'declined');
  const c = mail('New comment on Example Mart 1x$75.00 to CardCenter', 'Staff commented on Example Mart 1x$75.00 to CardCenter: > hello View Reservation CardCenter');
  assert.equal(c?.type, 'cc_comment');
  assert.match(knownMailReason(c!), /informational/);
});

test('CardCenter status mail that never names CardCenter is still known by its wording', () => {
  const s = mail('Reservation declined', 'Team has declined your reservation. ID: 77 Brand: Example Mart Value: $50.00 Quantity: 2 Payment terms: 3 days');
  assert.equal(s?.type === 'cc_status' && s.event.status, 'declined');
  assert.equal(mail('Reservation declined', 'Bistro has declined your reservation for 2 guests.'), null);
});

test('a reservation subject from a sender that is not CardCenter is left alone', () => {
  assert.equal(mail('Reservation declined', 'Your table reservation was declined. ID: 5 Brand: Bistro Value: $5.00'), null);
});

test('Amazon Subscribe & Save cancellation: ignored, rule phrase has no digits', () => {
  const k = mail('Your Subscribe & Save subscription has been canceled', 'Amazon: your subscription was canceled.');
  assert.equal(k?.type, 'ignore');
  assert.equal(k?.type === 'ignore' && k.ruleSubject, 'Subscribe & Save subscription has been canceled');
  assert.equal(mail('Subscribe & Save: your delivery shipped', 'Amazon: shipped'), null);
  assert.equal(mail('Your Subscribe & Save subscription has been canceled', 'Amazon refund of $4.00'), null);
});

test('account change and sign-in code notices with no amounts', () => {
  const a = mail('Your account information was changed', 'Test Buyer, a change was made to your account.');
  assert.equal(a?.type === 'ignore' && a.category, 'account');
  assert.equal(a?.type === 'ignore' && a.ruleSubject, 'account information was changed');
  const c = mail('Your sign-in code', 'Use this code to sign in: 000000');
  assert.equal(c?.type, 'ignore');
});

test('an account notice that carries money, an order or a refund is not ignored', () => {
  assert.equal(mail('Your account information was changed', 'Your refund of $12.00 is on its way.'), null);
  assert.equal(mail('Your password was changed', 'Order #123 was updated too.'), null);
  assert.equal(mail('Welcome to the store', 'Thanks for joining.'), null);
});
