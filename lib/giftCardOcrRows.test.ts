import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCodeRows, offeredReads } from './giftCardOcrRows.ts';

const card = (id: number, cardNumber: string) => ({ id, merchant: 'Acme', value: 25, cardNumber, pin: null });
const cand = (pin: string) => ({ pin, agreement: 2, variants: ['a', 'b'] });
const sug = (pin: string, attachmentId: number, leftOut: 'receipt' | 'shape' | null = null) => ({ ...cand(pin), attachmentId, region: null, leftOut });

const cards = [card(1, 'AB12CD34EF56GH78'), card(2, 'ZZ99YY88XX77WW66'), card(3, 'QQ11WW22EE33RR44')];

test('exact and near-miss saved codes are saved; new, left-out and unseen are told apart', () => {
  const { rows, unseen } = buildCodeRows({
    cards,
    images: [
      { attachmentId: 10, candidates: [cand('AB12 CD34 EF56 GH78'), cand('ZZ99YY88XX77WW6G'), cand('NN55MM66LL77KK88'), cand('RECEIPT00112233X9')] },
      // The same new code on a second photo is one row.
      { attachmentId: 11, candidates: [cand('NN55MM66LL77KK88')] },
    ],
    suggestions: [sug('NN55MM66LL77KK88', 10), sug('ZZ99YY88XX77WW6G', 10)],
    leftOut: [sug('RECEIPT00112233X9', 10, 'receipt')],
  });
  assert.deepEqual(rows.map(r => [r.n, r.status]), [[1, 'saved'], [2, 'saved'], [3, 'new'], [4, 'other']]);
  assert.equal(rows[0].diff, 0);
  assert.equal(rows[1].diff, 1);
  assert.equal(rows[1].card?.id, 2);
  assert.equal(rows[3].reason, 'receipt');
  assert.deepEqual(unseen.map(c => c.id), [3]);
});

test('two reads of one saved card are one row, keeping the closer read', () => {
  const { rows } = buildCodeRows({
    cards,
    images: [{ attachmentId: 10, candidates: [cand('A812CD34EF56GH7B'), cand('AB12CD34EF56GH78'), cand('A812CD34EF56GH78')] }],
    suggestions: [],
  });
  assert.deepEqual(rows.map(r => [r.n, r.status, r.card?.id, r.diff, r.key]), [[1, 'saved', 1, 0, 'AB12CD34EF56GH78']]);
});

test('offeredReads: a left-out read on a photo showing a saved card is offered; wording, the card number and other photos are not', () => {
  const offered = offeredReads({
    cards: [card(1, 'AB12CD34EF56GH78')],
    images: [
      { attachmentId: 10, candidates: [cand('A812CD34EF56GH78'), cand('NN55MM66LL77KK88X'), cand('TOLLFREE18005551234'), cand('1234567812345678')] },
      { attachmentId: 11, candidates: [cand('PP99OO88II77UU66Y')] },
    ],
    suggestions: [sug('SS11TT22UU33VV44', 12)],
    leftOut: [sug('A812CD34EF56GH78', 10, 'shape'), sug('NN55MM66LL77KK88X', 10, 'shape'), sug('TOLLFREE18005551234', 10, 'shape'), sug('1234567812345678', 10, 'shape'), sug('PP99OO88II77UU66Y', 11, 'shape')],
  });
  assert.deepEqual(offered.map(s => s.pin), ['SS11TT22UU33VV44', 'NN55MM66LL77KK88X']);
});
