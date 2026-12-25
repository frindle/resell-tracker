import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readLabel, keepPolling, pollDecision, nextPollStep, isCurrentGen, pollDelay, POLL_CAP_MS, fillBody, storedSuggestion } from './photoReadState.ts';

test('pending, pending, then done with nothing recognised says nothing found', () => {
  const seq = [
    { ocrStatus: 'pending' }, { ocrStatus: 'pending' },
    { ocrStatus: 'done', ocrKind: 'unknown', ocrStrength: 'none' },
  ].map(a => readLabel(a)?.text);
  assert.deepEqual(seq, ['reading…', 'reading…', 'read, nothing found']);
});

test('error status shows its stored message', () => {
  assert.equal(readLabel({ ocrStatus: 'error', ocrError: 'OCR read failed' })?.text, 'OCR read failed');
  assert.equal(readLabel({ ocrStatus: 'error', ocrError: null })?.tone, 'error');
});

test('a done read with a suggestion is not "nothing found"', () => {
  const s = { attachmentId: 1, cardNumber: 'TESTCODE0001', merchant: 'Acme', value: 25 };
  assert.equal(readLabel({ ocrStatus: 'done', ocrKind: 'unknown', ocrStrength: 'none', fillSuggestion: s }), null);
});

test('gave up while pending says still reading', () => {
  assert.equal(readLabel({ ocrStatus: 'pending' }, true)?.text, 'still reading, refresh later');
});

test('polling continues past 8 tries while pending, stops when done or at the cap', () => {
  const pending = [{ ocrStatus: 'pending' }, { ocrStatus: 'done' }];
  let elapsed = 0; let tries = 0;
  while (keepPolling(pending, elapsed)) { elapsed += pollDelay(tries); tries++; }
  assert.ok(tries > 8);
  assert.ok(elapsed >= POLL_CAP_MS);
  assert.equal(keepPolling([{ ocrStatus: 'done' }, { ocrStatus: 'error' }], 1000), false);
});

test('poll delay backs off to 15 s', () => {
  assert.deepEqual([0, 1, 2, 3, 9].map(pollDelay), [4000, 8000, 15000, 15000, 15000]);
});

test('Fill card body carries the suggestion id and card', () => {
  const s = { attachmentId: 42, cardNumber: 'TESTCODE0001', merchant: 'Acme', value: 25 };
  const b = fillBody(s);
  assert.equal(b.codes.length, 1);
  assert.equal(b.codes[0].attachmentId, 42);
  assert.equal(b.codes[0].cardNumber, 'TESTCODE0001');
  assert.equal(b.codes[0].merchant, 'Acme');
  assert.equal(b.codes[0].value, 25);
});

test('storedSuggestion skips codes the order already has and needs brand and value', () => {
  const defaults = { merchant: '', merchantFrom: null, value: 25, valueFrom: 'order' as const };
  const none = storedSuggestion(1, { texts: ['hello'], candidates: [] }, new Set(), defaults, ['Acme']);
  assert.equal(none, null);
});

test('storedSuggestion: the second card of one brand gets the brand; a serial is skipped', () => {
  // Made-up codes: two 16-character codes and a 19-digit card serial.
  const A = 'ABCD1234EFGH5678', B = 'WXYZ9876QRST4321', S = '6006491234567890123';
  const defaults = { merchant: '', merchantFrom: null, value: 25, valueFrom: 'order' as const };
  const read = { texts: ['DOORDASH', S, A, B], candidates: [S, A, B] };
  const fits = (code: string) => /^(?=.*[A-Z])[A-Z0-9]{16}$/.test(code);
  // without shapes, two codes on the photo: no brand for either (unchanged)
  assert.equal(storedSuggestion(1, read, new Set(), defaults, []), null);
  assert.deepEqual(storedSuggestion(1, read, new Set(), defaults, [], fits), { attachmentId: 1, cardNumber: A, merchant: 'DoorDash', value: 25 });
  assert.deepEqual(storedSuggestion(1, read, new Set([A]), defaults, [], fits), { attachmentId: 1, cardNumber: B, merchant: 'DoorDash', value: 25 });
  assert.equal(storedSuggestion(1, read, new Set([A, B]), defaults, [], fits), null);
  // a lone serial is not offered under the photo's brand
  assert.equal(storedSuggestion(1, { texts: ['DOORDASH', S], candidates: [S] }, new Set(), defaults, [], fits), null);
});

test('pollDecision: pending at the cap gives up', () => {
  assert.equal(pollDecision([{ ocrStatus: 'pending' }], POLL_CAP_MS), 'giveup');
  assert.equal(pollDecision(null, POLL_CAP_MS + 1), 'giveup');
});

test('pollDecision: nothing pending stops quietly, even past the cap', () => {
  assert.equal(pollDecision([{ ocrStatus: 'done' }], 1000), 'stop');
  assert.equal(pollDecision([], POLL_CAP_MS + 1), 'stop');
});

test('pollDecision: pending under the cap polls again, a failed load too', () => {
  assert.equal(pollDecision([{ ocrStatus: 'pending' }], POLL_CAP_MS - 1), 'poll');
  assert.equal(pollDecision(null, 0), 'poll');
});

test('isCurrentGen: a stale generation is ignored', () => {
  assert.equal(isCurrentGen(2, 2), true);
  assert.equal(isCurrentGen(1, 2), false);
});

const PEND = [{ ocrStatus: 'pending' }];
const DONE = [{ ocrStatus: 'done' }];

test('nextPollStep: stale gen neither sets nor continues, whatever the result', () => {
  for (const result of [null, PEND, DONE]) {
    assert.deepEqual(nextPollStep({ gen: 1, currentGen: 2, result, elapsedMs: 0 }), { set: false, decision: 'stop' });
  }
});

test('nextPollStep: null result (failed load) does not set and keeps polling', () => {
  assert.deepEqual(nextPollStep({ gen: 1, currentGen: 1, result: null, elapsedMs: 1000 }), { set: false, decision: 'poll' });
});

test('nextPollStep: null result at the cap gives up without setting', () => {
  assert.deepEqual(nextPollStep({ gen: 1, currentGen: 1, result: null, elapsedMs: POLL_CAP_MS }), { set: false, decision: 'giveup' });
});

test('nextPollStep: pending list sets and polls', () => {
  assert.deepEqual(nextPollStep({ gen: 1, currentGen: 1, result: PEND, elapsedMs: 0 }), { set: true, decision: 'poll' });
});

test('nextPollStep: pending list at the cap sets and gives up', () => {
  assert.deepEqual(nextPollStep({ gen: 1, currentGen: 1, result: PEND, elapsedMs: POLL_CAP_MS }), { set: true, decision: 'giveup' });
});

test('nextPollStep: finished list sets and stops; empty list sets and stops', () => {
  assert.deepEqual(nextPollStep({ gen: 1, currentGen: 1, result: DONE, elapsedMs: 0 }), { set: true, decision: 'stop' });
  assert.deepEqual(nextPollStep({ gen: 1, currentGen: 1, result: [], elapsedMs: 0 }), { set: true, decision: 'stop' });
});

test('storedSuggestion: a misread of a card on the order is not offered; a digit-only card close to it is', () => {
  const defaults = { merchant: '', merchantFrom: null, value: 25, valueFrom: 'order' as const };
  const offer = (code: string, saved: string) =>
    storedSuggestion(1, { texts: ['DOORDASH', code], candidates: [code] }, new Set([saved]), defaults, [])?.cardNumber ?? null;
  assert.equal(offer('A8CD12EF34GH56JK', 'ABCD12EF34GH56JK'), null);
  assert.equal(offer('WXYZ98QR76ST54UV', 'ABCD12EF34GH56JK'), 'WXYZ98QR76ST54UV');
  assert.equal(offer('6155123412341267', '6155123412341234'), '6155123412341267');
});
