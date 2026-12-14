import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCodeRows } from './giftCardOcrRows.ts';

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
