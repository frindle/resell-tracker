import test from 'node:test';
import assert from 'node:assert/strict';

import { parseSse } from './sseParse.ts';

test('a chunk split mid-event keeps the partial for the next call', () => {
  const a = parseSse('data: {"progress":{"done":0}}\n\ndata: {"resu');
  assert.deepEqual(a.events, [{ progress: { done: 0 } }]);
  assert.equal(a.rest, 'data: {"resu');
  const b = parseSse(a.rest + 'lt":{"ok":1}}\n\n');
  assert.deepEqual(b.events, [{ result: { ok: 1 } }]);
  assert.equal(b.rest, '');
});

test('a heartbeat comment is ignored', () => {
  assert.deepEqual(parseSse(': ping\n\ndata: {"a":1}\n\n: ping\n\n'), { events: [{ a: 1 }], rest: '' });
});

test('several events in one chunk all come back, in order', () => {
  assert.deepEqual(parseSse('data: {"n":1}\n\ndata: {"n":2}\n\ndata: {"n":3}\n\n').events, [{ n: 1 }, { n: 2 }, { n: 3 }]);
});
