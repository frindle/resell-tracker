import test from 'node:test';
import assert from 'node:assert/strict';
import { isWalmartSender, walmartCodeFromRaw, findWalmartCode, parseSince, type FindCodeDeps } from './walmartEmailCodeCore.ts';

function mime(from: string, subject: string, body: string): string {
  return [
    `From: ${from}`,
    'To: sam@orders.example.test',
    `Subject: ${subject}`,
    'Date: Sun, 15 Nov 2026 20:00:00 +0000',
    'Message-ID: <w1@mail.example.test>',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    '',
    body,
  ].join('\r\n');
}

const WM = 'Walmart <help@walmart.com>';
const CODE_MAIL = mime(WM, 'Your Walmart sign-in code', 'Your one-time code is 482913. It expires in 10 minutes.');

test('isWalmartSender matches walmart.com and subdomains only', () => {
  assert.ok(isWalmartSender(['help@walmart.com']));
  assert.ok(isWalmartSender(['no-reply@email.walmart.com']));
  assert.ok(!isWalmartSender(['help@walmart.com.evil.test']));
  assert.ok(!isWalmartSender(['walmart.com@phish.test']));
});

test('walmartCodeFromRaw reads a sign-in code, ignores other senders and order mail', async () => {
  assert.equal(await walmartCodeFromRaw(CODE_MAIL), '482913');
  assert.equal(await walmartCodeFromRaw(mime('Shop <a@shop.example.test>', 'Your sign-in code', 'Your code is 123456')), null);
  assert.equal(await walmartCodeFromRaw(mime(WM, 'Your order has shipped', 'Order total 123456 items shipped')), null);
});

test('walmartCodeFromRaw reads a code through an addy.io reverse alias', async () => {
  const via = 'Walmart <help+noreply=walmart.com@alias.example.test>';
  assert.equal(await walmartCodeFromRaw(mime(via, 'Sign in code', 'Your verification code: 905112')), '905112');
});

const T = Date.parse('2026-11-15T20:00:00Z');
function deps(msgs: { id: string; at: number; raw: string; to?: string }[], over: Partial<FindCodeDeps> = {}) {
  const removed: string[] = [];
  const d: FindCodeDeps = {
    since: T,
    inboxAddresses: [],
    list: async () => msgs.map(m => ({ id: m.id, to: m.to ?? 'sam@orders.example.test', receivedAt: new Date(m.at).toISOString() })),
    raw: async id => Buffer.from(msgs.find(m => m.id === id)!.raw),
    remove: async ids => { removed.push(...ids); },
    used: new Set(),
    ...over,
  };
  return { d, removed };
}

test('findWalmartCode returns the newest code received after the send time', async () => {
  const { d, removed } = deps([
    { id: 'a', at: T + 5_000, raw: mime(WM, 'Your sign-in code', 'Your code is 111111') },
    { id: 'b', at: T + 20_000, raw: CODE_MAIL },
  ]);
  const got = await findWalmartCode(d);
  assert.equal(got?.code, '482913');
  assert.deepEqual(removed, ['b']);
});

test('findWalmartCode ignores a code older than the send time', async () => {
  const { d, removed } = deps([{ id: 'old', at: T - 60_000, raw: CODE_MAIL }]);
  assert.equal(await findWalmartCode(d), null);
  assert.deepEqual(removed, []);
});

test('findWalmartCode hands a code out once, even when deleting it fails', async () => {
  const { d } = deps([{ id: 'a', at: T + 1000, raw: CODE_MAIL }], { remove: async () => { throw new Error('boom'); } });
  assert.equal((await findWalmartCode(d))?.code, '482913');
  assert.equal(await findWalmartCode(d), null);
});

test('findWalmartCode skips mail not sent to the user and non-code mail', async () => {
  const { d } = deps([
    { id: 'x', at: T + 1000, raw: CODE_MAIL, to: 'other@elsewhere.example.test' },
    { id: 'y', at: T + 2000, raw: mime(WM, 'Your order shipped', 'Tracking 654321') },
  ], { inboxAddresses: ['orders.example.test'] });
  assert.equal(await findWalmartCode(d), null);
});

test('parseSince accepts epoch ms and ISO, rejects junk', () => {
  assert.equal(parseSince('1800000000000'), 1800000000000);
  assert.equal(parseSince('2026-11-15T20:00:00Z'), T);
  assert.ok(Number.isNaN(parseSince('soon')));
  assert.ok(Number.isNaN(parseSince(null)));
});
