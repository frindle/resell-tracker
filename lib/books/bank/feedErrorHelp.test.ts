import test from 'node:test';
import assert from 'node:assert/strict';
import { bridgeOrigin, carryFirstSeen, feedErrorHelp, DEFAULT_BRIDGE, type HelpAccount } from './feedErrorHelp.ts';
import type { FeedError } from './types.ts';

const BRIDGE = 'https://bridge.example';
const NOW = new Date('2026-12-10T12:00:00Z');
const accts: HelpAccount[] = [{ providerAccountId: 'A1', name: 'Test Checking', last4: '1234', orgName: 'Test Bank' }];
const err = (o: Partial<FeedError>): FeedError => ({ code: 'act.missingdata', msg: 'Failed to get complete transaction set', connId: 'C1', accountId: 'A1', connName: 'Test Bank', ...o });
const ago = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString();

test('act.missingdata, new: says which account, tells to wait, no link', () => {
  const h = feedErrorHelp(err({ firstSeenAt: ago(1) }), accts, BRIDGE, NOW);
  assert.match(h.who, /Test Bank Test Checking ····1234/);
  assert.match(h.action, /try again later; the next sync retries this account on its own/);
  assert.equal(h.link, null);
  assert.equal(h.days, 1);
});
test('act.missingdata older than 3 days shows the reconnect link; 2 days does not', () => {
  const old = feedErrorHelp(err({ firstSeenAt: ago(4) }), accts, BRIDGE, NOW);
  assert.match(old.action, /Still failing after 4 days: sign in at SimpleFIN Bridge and reconnect Test Bank/);
  assert.equal(old.link?.url, BRIDGE);
  assert.equal(feedErrorHelp(err({ firstSeenAt: ago(2) }), accts, BRIDGE, NOW).link, null);
  assert.equal(feedErrorHelp(err({ firstSeenAt: ago(3) }), accts, BRIDGE, NOW).link?.url, BRIDGE);
});
test('an unknown act.xyz is handled like act.*', () => {
  const h = feedErrorHelp(err({ code: 'act.xyz', firstSeenAt: ago(0) }), accts, BRIDGE, NOW);
  assert.match(h.action, /try again later/);
  assert.equal(h.link, null);
  assert.ok(feedErrorHelp(err({ code: 'act.failed', firstSeenAt: ago(5) }), accts, BRIDGE, NOW).link);
});
test('con.auth: names the bank and links to the bridge at once', () => {
  const h = feedErrorHelp(err({ code: 'con.auth', accountId: null, firstSeenAt: ago(0) }), accts, BRIDGE, NOW);
  assert.equal(h.who, 'Test Bank');
  assert.equal(h.action, 'Sign in again for Test Bank at SimpleFIN Bridge.');
  assert.equal(h.link?.url, BRIDGE);
  const other = feedErrorHelp(err({ code: 'con.other', accountId: null }), accts, BRIDGE, NOW);
  assert.equal(other.link?.url, BRIDGE);
  assert.match(other.action, /Sign in again for Test Bank/);
});
test('gen.auth: new Setup Token link', () => {
  const h = feedErrorHelp(err({ code: 'gen.auth', accountId: null, connId: null, connName: null }), accts, BRIDGE, NOW);
  assert.match(h.action, /new Setup Token/);
  assert.match(h.action, /click Disconnect on this page/);
  assert.doesNotMatch(h.action, /below/);
  assert.equal(h.link?.url, `${BRIDGE}/simplefin/create`);
});
test('anything else shows the raw message and the bridge link', () => {
  const h = feedErrorHelp(err({ code: 'gen', msg: 'You are near the daily request limit', accountId: null, connId: null, connName: null }), accts, BRIDGE, NOW);
  assert.equal(h.meaning, 'You are near the daily request limit');
  assert.equal(h.link?.url, BRIDGE);
  assert.equal(h.who, 'a bank');
});
test('an account that is not stored reads as "an account"', () => {
  assert.match(feedErrorHelp(err({ accountId: 'ZZ', connName: null }), accts, BRIDGE, NOW).who, /^an account$/);
});
test('bridge link is origin only: no userinfo, no path', () => {
  assert.equal(bridgeOrigin('https://user:secret@bridge.example/simplefin/abc123'), 'https://bridge.example');
  assert.equal(bridgeOrigin('https://user:secret@bridge.example:8443/x?y=1'), 'https://bridge.example:8443');
  assert.doesNotMatch(bridgeOrigin('https://user:secret@bridge.example/simplefin'), /user|secret|simplefin/);
});
test('fallback bridge when no access URL is stored or it is unusable', () => {
  assert.equal(bridgeOrigin(null), DEFAULT_BRIDGE);
  assert.equal(bridgeOrigin(''), DEFAULT_BRIDGE);
  assert.equal(bridgeOrigin('not a url'), DEFAULT_BRIDGE);
  assert.equal(bridgeOrigin('javascript:alert(1)'), DEFAULT_BRIDGE);
});
test('firstSeenAt: kept across syncs, new for a new error, dropped when cleared', () => {
  const t1 = new Date('2026-12-01T00:00:00Z');
  const t2 = new Date('2026-12-03T00:00:00Z');
  const t3 = new Date('2026-12-05T00:00:00Z');
  const a = err({});
  const b = err({ code: 'con.auth', accountId: null });
  const s1 = carryFirstSeen([], [a], t1);
  assert.equal(s1[0].firstSeenAt, t1.toISOString());
  const s2 = carryFirstSeen(s1, [a, b], t2);
  assert.equal(s2.find(e => e.code === 'act.missingdata')!.firstSeenAt, t1.toISOString());
  assert.equal(s2.find(e => e.code === 'con.auth')!.firstSeenAt, t2.toISOString());
  const s3 = carryFirstSeen(s2, [b], t3);
  assert.equal(s3.length, 1);
  assert.equal(s3[0].firstSeenAt, t2.toISOString());
  const s4 = carryFirstSeen(s3, [a], t3); // a came back after being gone: a new first sighting
  assert.equal(s4[0].firstSeenAt, t3.toISOString());
});
test('errors stored before firstSeenAt existed get now, and show no since line until then', () => {
  assert.equal(carryFirstSeen([err({})], [err({})], NOW)[0].firstSeenAt, NOW.toISOString());
  const h = feedErrorHelp(err({}), accts, BRIDGE, NOW);
  assert.equal(h.since, null);
  assert.equal(h.days, null);
});
test('"since" is the Los Angeles day: 02:00 UTC is still the day before', () => {
  const h = feedErrorHelp(err({ firstSeenAt: '2026-11-12T02:00:00.000Z' }), accts, BRIDGE, NOW);
  assert.equal(h.since, '2026-11-11');
});
