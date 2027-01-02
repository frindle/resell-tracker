import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideSubmit, planLink, resState, parseCcRes, sameRate, type PlanInput, type PlanCard } from './ccAutoSubmitPlan.ts';

const card = (id: number, over: Partial<PlanCard> = {}): PlanCard => ({ id, orderId: 7, submitted: false, review: false, cardNumber: `N${id}`, hasPhoto: true, ...over });
const base = (over: Partial<PlanInput> = {}): PlanInput => ({
  savedRate: 0.85, brand: 'Acme', value: 50, linkedCount: 2, orderId: 7, cards: [card(1), card(2)],
  order: { locked: false, cancelled: false, buyerName: 'CardCenter' },
  res: { status: 'Approved', expired: false, canSubmit: true, rate: 0.85, brand: 'Acme', value: 50, quantity: 2 },
  ...over,
});
const res = (o: Partial<NonNullable<PlanInput['res']>>) => base({ res: { ...base().res!, ...o } });
const hold = (reason: string) => ({ action: 'hold', reason });

test('all good submits', () => assert.deepEqual(decideSubmit(base()), { action: 'submit' }));
test('more quantity than cards still submits', () => assert.deepEqual(decideSubmit(res({ quantity: 5 })), { action: 'submit' }));
test('pending of any unknown word waits, no hold', () => {
  for (const status of ['Pending', 'Under review', 'Awaiting']) assert.deepEqual(decideSubmit(res({ status })), { action: 'wait' });
});
test('declined, cancelled, expired hold', () => {
  assert.deepEqual(decideSubmit(res({ status: 'Declined' })), hold('reservation_closed'));
  assert.deepEqual(decideSubmit(res({ status: 'Cancelled' })), hold('reservation_closed'));
  assert.deepEqual(decideSubmit(res({ expired: true })), hold('reservation_expired'));
  assert.deepEqual(decideSubmit(base({ res: null })), hold('reservation_missing'));
});
test('submitting not allowed holds', () => assert.deepEqual(decideSubmit(res({ canSubmit: false })), hold('submit_not_allowed')));
test('rate up and rate down both hold; 4 decimals compare', () => {
  assert.deepEqual(decideSubmit(res({ rate: 0.86 })), hold('rate_changed'));
  assert.deepEqual(decideSubmit(res({ rate: 0.84 })), hold('rate_changed'));
  assert.deepEqual(decideSubmit(res({ rate: 0.85004 })), { action: 'submit' });
  assert.deepEqual(decideSubmit(res({ rate: 0.8501 })), hold('rate_changed'));
  assert.ok(sameRate(0.1 + 0.2, 0.3));
});
test('no readable rate, saved or current, holds', () => {
  assert.deepEqual(decideSubmit(res({ rate: null })), hold('rate_unreadable'));
  assert.deepEqual(decideSubmit(base({ savedRate: null })), hold('rate_unreadable'));
});
test('brand, value, quantity', () => {
  assert.deepEqual(decideSubmit(res({ brand: 'Other' })), hold('brand_value_changed'));
  assert.deepEqual(decideSubmit(res({ value: 100 })), hold('brand_value_changed'));
  assert.deepEqual(decideSubmit(res({ quantity: 1 })), hold('quantity_short'));
  assert.deepEqual(decideSubmit(res({ quantity: null })), hold('quantity_short'));
});
test('cards', () => {
  assert.deepEqual(decideSubmit(base({ cards: [card(1)] })), hold('card_missing'));
  assert.deepEqual(decideSubmit(base({ cards: [card(1), card(2, { orderId: 8 })] })), hold('card_missing'));
  assert.deepEqual(decideSubmit(base({ cards: [card(1), card(2, { submitted: true })] })), hold('card_submitted'));
  assert.deepEqual(decideSubmit(base({ cards: [card(1, { submitted: true }), card(2, { submitted: true })] })), { action: 'done' });
  assert.deepEqual(decideSubmit(base({ cards: [card(1), card(2, { review: true })] })), hold('card_review'));
  assert.deepEqual(decideSubmit(base({ cards: [card(1), card(2, { cardNumber: ' n1' })] })), hold('duplicate_code'));
  assert.deepEqual(decideSubmit(base({ cards: [card(1), card(2, { hasPhoto: false })] })), hold('picture_missing'));
});
test('order', () => {
  assert.deepEqual(decideSubmit(base({ order: null })), hold('order_locked'));
  assert.deepEqual(decideSubmit(base({ order: { locked: true, cancelled: false, buyerName: 'CardCenter' } })), hold('order_locked'));
  assert.deepEqual(decideSubmit(base({ order: { locked: false, cancelled: true, buyerName: 'CardCenter' } })), hold('order_locked'));
  assert.deepEqual(decideSubmit(base({ order: { locked: false, cancelled: false, buyerName: 'BFMR' } })), hold('buyer_not_cardcenter'));
});
test('resState and parse', () => {
  assert.equal(resState({ status: 'approved', expired: false }), 'approved');
  assert.equal(resState({ status: 'Approved', expired: true }), 'final');
  assert.equal(parseCcRes({ status: 'Pending', brand: { name: 'A' }, value: 5, rate: 0 })?.rate, null);
  assert.equal(parseCcRes({ status: 'Pending' }), null);
});

const c = (id: number, orderId: number) => ({ id, orderId });
test('planLink: one order with exactly quantity links it', () => {
  assert.deepEqual(planLink(2, [c(1, 7), c(2, 7), c(3, 8)]), { kind: 'link', orderId: 7, cardIds: [1, 2] });
});
test('planLink: two orders each exactly quantity is unclear', () => {
  assert.deepEqual(planLink(1, [c(1, 7), c(2, 8)]), { kind: 'unclear', reason: 'pick_order' });
});
test('planLink: none or too few stays short', () => {
  assert.deepEqual(planLink(2, []), { kind: 'short' });
  assert.deepEqual(planLink(3, [c(1, 7), c(2, 8)]), { kind: 'short' });
});
test('planLink: exactly quantity over several orders, or too many in one, is not guessed', () => {
  assert.deepEqual(planLink(2, [c(1, 7), c(2, 8)]), { kind: 'unclear', reason: 'orders_span' });
  assert.deepEqual(planLink(1, [c(1, 7), c(2, 7), c(3, 7)]), { kind: 'unclear', reason: 'pick_order' });
});
