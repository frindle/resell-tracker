import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alertBanner, channelHealth, checkHealth, START_GRACE_MS } from './alertHealthCore.ts';

const NOW = new Date('2026-06-20T19:00:00Z');
const h = (n: number) => new Date(NOW.getTime() - n * 3600_000);
const rec = (ok: Date | null, bad: Date | null, lastError: string | null = null) => ({ lastSuccessAt: ok, lastFailureAt: bad, lastError });
const good = checkHealth('money', { name: 'money', lastRunAt: h(1), lastOkAt: h(1), lastError: null }, NOW, 1e9);

test('a channel works when its last try did', () => {
  assert.equal(channelHealth('pushover', 'ready', rec(h(1), h(2))).working, true);
  assert.equal(channelHealth('pushover', 'ready', rec(h(2), h(1), 'token is invalid')).working, false);
  assert.match(channelHealth('pushover', 'ready', rec(h(2), h(1), 'token is invalid')).fix!, /token is invalid/);
  assert.equal(channelHealth('pushover', 'ready', null).working, null);
  assert.equal(channelHealth('pushover', 'off', rec(h(1), null)).working, false);
  assert.match(channelHealth('pushover', 'unreadable', null).fix!, /EXTENSION_DATA_KEY/);
});

test('banner: only when every channel is dead, or a check is stale', () => {
  const off = channelHealth('pushover', 'off', null), dead = channelHealth('digest', 'off', null), ok = channelHealth('digest', 'ready', rec(h(1), null));
  assert.equal(alertBanner([off, ok], [good]), null);
  const b = alertBanner([off, dead], [good])!;
  assert.equal(b.title, 'Alerts cannot reach you');
  assert.equal(b.lines.length, 2);
  const stale = checkHealth('money', { name: 'money', lastRunAt: h(1), lastOkAt: h(25), lastError: 'boom' }, NOW, 1e9);
  const s = alertBanner([ok], [stale], 'This copy does not run them.')!;
  assert.match(s.lines.join(' '), /Money missing check: last finished .* Pacific \(boom\)\. This copy/);
});

test('a check that never ran gets a grace after the start', () => {
  assert.equal(checkHealth('money', null, NOW, START_GRACE_MS - 1).stale, false);
  assert.equal(checkHealth('money', null, NOW, START_GRACE_MS + 1).stale, true);
});
