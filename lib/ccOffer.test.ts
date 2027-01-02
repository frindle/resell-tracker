import { test } from 'node:test';
import assert from 'node:assert/strict';
import { offerFor, offerReservationId, offersPicked } from './ccOffer.ts';

const offers = [{ reservation: { id: 753927, seller: { id: 1 } } }, { reservation: { id: 753953, seller: { id: 1 } } }];

test('offerFor picks the reservation the user chose, not the first one CC lists', () => {
  assert.equal(offerFor(offers, 753953)?.reservation?.id, 753953);
  assert.equal(offerFor(offers, 753927)?.reservation?.id, 753927);
});

test('offerFor falls back to the first offer when the chosen one is not listed, and handles none', () => {
  assert.equal(offerFor(offers, 1)?.reservation?.id, 753927);
  assert.equal(offerFor([], 1), undefined);
  assert.equal(offerFor(undefined, 1), undefined);
  assert.equal(offerFor([{ reservation: { id: '753953' } }], 753953)?.reservation?.id, '753953', 'a string id still matches');
});

test('offerReservationId records where the cards actually went', () => {
  assert.equal(offerReservationId(offers[0], 753953), 753927);
  assert.equal(offerReservationId({ reservation: {} }, 753953), 753953);
  assert.equal(offerReservationId(undefined, 753953), 753953);
});

test('an automatic submit takes only the picked reservation at the agreed rate', () => {
  const g = (...ids: number[]) => ({ offers: ids.map(id => ({ reservation: { id, rate: 0.9 } })) });
  assert.equal(offersPicked([g(7, 8), g(8)], 8, 0.9), true);
  assert.equal(offersPicked([g(7, 8), g(7)], 8, 0.9), false, 'one group without it');
  assert.equal(offersPicked([g(8)], 8, 0.91), false, 'another rate');
  assert.equal(offersPicked([{ offers: [{ reservation: { id: 8 } }] }], 8, 0.9), true, 'no rate in the offer: the reservation itself was just checked');
  assert.equal(offersPicked([], 8, 0.9), false);
  assert.equal(offersPicked([{ offers: null }], 8, 0.9), false);
});
