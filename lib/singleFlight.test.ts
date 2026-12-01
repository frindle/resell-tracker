import test from 'node:test';
import assert from 'node:assert/strict';
import { createKeyedGuard, createSharedFlight } from './singleFlight.ts';

const tick = () => new Promise<void>(r => setTimeout(r, 5));

test('a second submit for the same reservation while one runs is refused, not run (finding 63)', async () => {
  const guarded = createKeyedGuard<number>();
  let posts = 0;
  const submit = () => guarded(7, async () => { posts++; await tick(); return 'posted'; }, () => 'busy');
  const [a, b] = await Promise.all([submit(), submit()]);
  assert.deepEqual([a, b].sort(), ['busy', 'posted']);
  assert.equal(posts, 1, 'BFMR is POSTed once');
  assert.equal(await submit(), 'posted', 'free again once the first finished');
  // different reservations do not block each other
  const [c, d] = await Promise.all([
    guarded(1, async () => { await tick(); return 'x'; }, () => 'busy'),
    guarded(2, async () => { await tick(); return 'y'; }, () => 'busy'),
  ]);
  assert.deepEqual([c, d], ['x', 'y']);
});

test('the guard is released when the run throws', async () => {
  const guarded = createKeyedGuard<number>();
  await assert.rejects(guarded(1, async () => { throw new Error('boom'); }, () => 'busy'));
  assert.equal(await guarded(1, async () => 'ok', () => 'busy'), 'ok');
});

test('shared flight: concurrent callers share one run (finding 68)', async () => {
  const shared = createSharedFlight<number>();
  let runs = 0;
  const refresh = () => shared(1, async () => { runs++; await tick(); return `token${runs}`; });
  const [a, b] = await Promise.all([refresh(), refresh()]);
  assert.equal(runs, 1);
  assert.equal(a, b);
  assert.equal(await refresh(), 'token2', 'a later call runs again');
});
