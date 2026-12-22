import test from 'node:test';
import assert from 'node:assert/strict';
import { syncAfterBfmrPayment, resetBfmrPaymentSyncForTest, BFMR_PAYMENT_SYNC_WINDOW_MS as W } from './bfmrPaymentSync.ts';

test('a burst of payment emails runs one sync; the next window runs another', async () => {
  resetBfmrPaymentSyncForTest();
  let n = 0;
  const sync = async () => { n++; };
  assert.equal(await syncAfterBfmrPayment(sync, 1_000_000), true);
  assert.equal(await syncAfterBfmrPayment(sync, 1_000_000 + 5), false);
  assert.equal(await syncAfterBfmrPayment(sync, 1_000_000 + W - 1), false);
  assert.equal(n, 1);
  assert.equal(await syncAfterBfmrPayment(sync, 1_000_000 + W), true);
  assert.equal(n, 2);
});

test('a failed sync still starts the window', async () => {
  resetBfmrPaymentSyncForTest();
  await assert.rejects(syncAfterBfmrPayment(async () => { throw new Error('x'); }, 2_000_000));
  assert.equal(await syncAfterBfmrPayment(async () => {}, 2_000_001), false);
});
