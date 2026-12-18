import test from 'node:test';
import assert from 'node:assert/strict';
import { makeCardPicker, type PickerCard } from './importCard.ts';

const card = (id: number, rewardsRate: number, last4 = '4242'): PickerCard => ({ id, last4, rewardsRate, excludeShippingFromCashback: false, rateHistory: [], lastFours: [] });
const row = { orderDate: '2026-11-05', cost: 100, shippingCost: 0 };

test('with the store card folded into one record, the import picks card 1 plus the scraped bonus', () => {
  const p = makeCardPicker([card(1, 5)]);
  const r = { ...row, paymentLast4: '4242', paymentRatePercent: 7, noRushBonusPercent: 2 };
  const id = p.resolveCardId(r);
  assert.equal(id, 1);
  assert.equal(p.bonusFor(r, id), 2);
  assert.equal(p.cashbackFor(r, id), 7);
});

test('no scraped bonus: the extra over the card rate in the scraped rate is the bonus; at the card rate there is none', () => {
  const p = makeCardPicker([card(1, 5)]);
  assert.equal(p.bonusFor({ ...row, paymentLast4: '4242', paymentRatePercent: 6 }, 1), 1);
  assert.equal(p.bonusFor({ ...row, paymentLast4: '4242', paymentRatePercent: 5 }, 1), undefined);
  assert.equal(p.cashbackFor({ ...row, paymentLast4: '4242', paymentRatePercent: 6 }, 1), 6);
});

test('an unknown last4 and an explicit card id', () => {
  const p = makeCardPicker([card(1, 5)]);
  assert.equal(p.resolveCardId({ ...row, paymentLast4: '0000' }), null);
  assert.equal(p.resolveCardId({ ...row, cardId: '9', paymentLast4: '4242' }), 9);
});

test('several records on one last4 still resolve by the scraped rate', () => {
  const p = makeCardPicker([card(7, 5), card(8, 6)]);
  assert.equal(p.resolveCardId({ ...row, paymentLast4: '4242', paymentRatePercent: 6 }), 8);
  assert.equal(p.resolveCardId({ ...row, paymentLast4: '4242' }), null);
});

test('a promo on a non-store card is not a No-Rush bonus; a re-sync only writes the bonus on an empty store-card field', () => {
  const p = makeCardPicker([card(1, 5), card(9, 2, '1111')]);
  assert.equal(p.bonusFor({ ...row, paymentLast4: '1111', paymentRatePercent: 5 }, 9), undefined);
  assert.equal(p.mayWriteBonus(9, null), false);
  assert.equal(p.mayWriteBonus(1, 2), false);
  assert.equal(p.mayWriteBonus(1, null), true);
});

test('before the retire, card 1 still wins over its siblings on the same last4', () => {
  const p = makeCardPicker([card(1, 5), card(3, 6), card(4, 7), card(20, 8)]);
  assert.equal(p.resolveCardId({ ...row, paymentLast4: '4242', paymentRatePercent: 8, noRushBonusPercent: 3 }), 1);
});

test('bonusFields: a new store-card order takes the bonus with delayedShipping; a re-sync only fills an empty store-card field', () => {
  const p = makeCardPicker([card(1, 5), card(9, 2, '1111')]);
  const r = { ...row, paymentLast4: '4242', paymentRatePercent: 7, noRushBonusPercent: 2 };
  assert.deepEqual(p.bonusFields(r, 1), { delayedShipping: true, noRushBonusPercent: 2 });
  assert.deepEqual(p.bonusFields(r, 1, { noRushBonusPercent: null }), { delayedShipping: true, noRushBonusPercent: 2 });
  assert.deepEqual(p.bonusFields(r, 1, { noRushBonusPercent: 1 }), {});
  assert.deepEqual(p.bonusFields({ ...row, paymentLast4: '1111', paymentRatePercent: 5 }, 9, { noRushBonusPercent: null }), {});
});

test('resync: a card-1 order whose No-Rush bonus gets filled later is refigured with it, unless the cash back was typed', () => {
  const p = makeCardPicker([card(1, 5)]);
  const existing = { cardId: 1, orderDate: new Date('2026-11-05'), cost: 100, shippingCost: 0, insuranceCost: 0, cashbackAmount: 5, noRushBonusPercent: null, delayedShipping: false };
  const r = { ...row, paymentLast4: '4242', noRushBonusPercent: 3 };
  const f = p.resync(existing, r, null, false, new Map());
  assert.equal(f.cashbackAmount, 8);
  assert.deepEqual(f.bonus, { delayedShipping: true, noRushBonusPercent: 3 });
  assert.equal(p.resync(existing, r, null, true, new Map()).cashbackAmount, 5);
  assert.equal(p.resync({ ...existing, noRushBonusPercent: 3, delayedShipping: true, cashbackAmount: 8 }, r, null, false, new Map()).cashbackAmount, 8);
});
