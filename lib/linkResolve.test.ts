import test from 'node:test';
import assert from 'node:assert/strict';
import { directLink, resolveDealLink } from './linkResolve.ts';

const SHORT = 'https://ftc.cash/SYNTH1';
const HOP = 'https://redirect.example/go?referrer=abc&url=' + encodeURIComponent('https://www.walmart.com/ip/123?utm_source=x&wmlspartner=y');
const never = async () => { throw new Error('network call'); };

test('ftc.cash shortlink resolves via its first redirect to the stripped merchant URL', async () => {
  const seen: string[] = [];
  const r = await resolveDealLink(SHORT, { firstRedirect: async u => { seen.push(u); return HOP; }, finalUrl: never });
  assert.equal(r, 'https://www.walmart.com/ip/123');
  assert.deepEqual(seen, [SHORT]);
});

test('ftc.cash with an unhelpful first hop falls back to following the chain', async () => {
  const r = await resolveDealLink(SHORT, { firstRedirect: async () => null, finalUrl: async () => 'https://www.target.com/p/x/-/A-1?afid=1' });
  assert.equal(r, 'https://www.target.com/p/x/-/A-1');
});

test('other hosts never use the first-hop path', async () => {
  const r = await resolveDealLink('https://short.example/a', { firstRedirect: never, finalUrl: async () => 'https://shop.example/p?utm_id=1&a=2' });
  assert.equal(r, 'https://shop.example/p?a=2');
});

test('directLink: a shortlink is looked up once, a failed lookup is tried again, other links are never requested', async () => {
  assert.equal(await directLink('https://www.amazon.com/dp/B0ABCDEFGH', { firstRedirect: never, finalUrl: never }), 'https://www.amazon.com/dp/B0ABCDEFGH');
  const down = async () => { throw new Error('down'); };
  assert.equal(await directLink(SHORT, { firstRedirect: down, finalUrl: down }), SHORT);
  assert.equal(await directLink(SHORT, { firstRedirect: async () => HOP, finalUrl: never }), 'https://www.walmart.com/ip/123');
  assert.equal(await directLink(SHORT, { firstRedirect: never, finalUrl: never }), 'https://www.walmart.com/ip/123');
});
