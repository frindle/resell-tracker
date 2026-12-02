import test from 'node:test';
import assert from 'node:assert/strict';
import { soleLinkLine, clampReturnsToLines } from './returnClamp.ts';

test('an order-level return lands on the order\'s only link line', () => {
  assert.deepEqual(soleLinkLine([{ bfmrLinkId: 271, commitmentLinkId: null }]), { bfmrLinkId: 271, commitmentLinkId: null });
  assert.deepEqual(soleLinkLine([{ bfmrLinkId: null, commitmentLinkId: 9 }]), { bfmrLinkId: null, commitmentLinkId: 9 });
});

test('with several lines, or only the order itself, it stays where it is', () => {
  assert.equal(soleLinkLine([{ bfmrLinkId: 1, commitmentLinkId: null }, { bfmrLinkId: 2, commitmentLinkId: null }]), null);
  assert.equal(soleLinkLine([{ bfmrLinkId: null, commitmentLinkId: null }]), null);
  assert.equal(soleLinkLine([]), null);
});

test('unplaced, the clamp drops it; placed, it counts', () => {
  const ret = [{ bfmrLinkId: null, commitmentLinkId: null, quantity: 1 }];
  const lines = [{ key: 'bfmr:271', quantity: 1 }];
  assert.deepEqual(clampReturnsToLines(ret, lines), []);
  const placed = ret.map(r => ({ ...r, ...soleLinkLine([{ bfmrLinkId: 271, commitmentLinkId: null }]) }));
  assert.deepEqual(clampReturnsToLines(placed, lines), [{ bfmrLinkId: 271, commitmentLinkId: null, quantity: 1 }]);
});
