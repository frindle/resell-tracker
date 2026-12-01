import { test } from 'node:test';
import assert from 'node:assert/strict';
import { savePendingCards, type PendingCard } from './pendingCardSave.ts';

const a: PendingCard = { merchant: 'TestStore', value: '25', cardNumber: '0000111122223333', pin: '1111' };
const b: PendingCard = { merchant: 'TestStore', value: '50', cardNumber: '4444555566667777', pin: '2222' };
const c: PendingCard = { merchant: 'OtherStore', value: '10', cardNumber: '8888999900001111', pin: '' };

test('all saved: nothing is kept', async () => {
  const r = await savePendingCards([a, b], async () => ({ ok: true, status: 200 }));
  assert.deepEqual(r.failed, []);
});

test('failed and thrown cards are returned with their numbers and PINs intact', async () => {
  const r = await savePendingCards([a, b, c], async card => {
    if (card === a) return { ok: false, status: 500 };
    if (card === b) throw new Error('network');
    return { ok: true, status: 200 };
  });
  assert.deepEqual(r.failed, [a, b]);
});
