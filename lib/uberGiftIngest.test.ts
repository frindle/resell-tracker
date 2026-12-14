import test from 'node:test';
import assert from 'node:assert/strict';
import { extractUberRedeemLink, ingestUberLinks, uberOrderNumbersBefore, type UberIngestDeps } from './uberGiftIngest.ts';

const ID = '00000000-0000-4000-8000-000000000000';
const NORM = `https://www.uber.com/gifts/redeem?transactionId=${ID}&productType=giftcard`;
const RAW = `https://www.uber.com/gifts/redeem?transactionId=${ID}&productType=giftcard&nocache=true`;

test('extracts the link from html href (&amp;) or text', () => {
  assert.equal(extractUberRedeemLink(`<a href="${RAW.replace(/&/g, '&amp;')}">Redeem</a>`), NORM);
  assert.equal(extractUberRedeemLink('nothing', `Open it: ${RAW}).`), NORM);
  assert.equal(extractUberRedeemLink('https://www.uber.com/gifts/redeem?transactionId=nope', 'https://evil.test/gifts/redeem?transactionId=' + ID), null);
});

function mk(opts: { orders?: { id: number; userId: number | null }[]; status?: string; open?: boolean } = {}) {
  const log: string[] = [];
  const deps: UberIngestDeps = {
    findUberOrders: async () => opts.orders ?? [{ id: 5, userId: 1 }],
    storeLink: async () => { log.push('store'); return { id: 9, status: opts.status ?? 'pending' }; },
    hasOpenScrape: async () => !!opts.open,
    queueScrape: async (id) => { log.push(`queue:${id}`); },
  };
  return { deps, log };
}
const item = [{ orderNumbers: ['UBER-20260101-1200'], link: NORM }];

test('stores the link and queues once', async () => {
  const { deps, log } = mk();
  assert.deepEqual(await ingestUberLinks(item, deps), { seen: 1, noMatch: 0, queued: 1, skipped: 0, failed: 0 });
  assert.deepEqual(log, ['store', 'queue:5']);
});

test('no queue when captured, failed, already open, or the order is not exactly one', async () => {
  for (const o of [{ status: 'captured' }, { status: 'failed' }, { open: true }]) {
    const { deps, log } = mk(o);
    assert.equal((await ingestUberLinks(item, deps)).skipped, 1);
    assert.ok(!log.some(l => l.startsWith('queue')));
  }
  for (const orders of [[], [{ id: 1, userId: 1 }, { id: 2, userId: 1 }]]) {
    assert.equal((await ingestUberLinks(item, mk({ orders }).deps)).noMatch, 1);
  }
  assert.equal((await ingestUberLinks(item, mk().deps, { userId: 2 })).noMatch, 1);
});

test('a failing dependency is counted, not thrown or echoed', async () => {
  const { deps } = mk();
  deps.storeLink = async () => { throw new Error(NORM); };
  assert.equal((await ingestUberLinks(item, deps)).failed, 1);
});

test('a gift email names the receipt minutes in Pacific time, newest first', () => {
  const n = uberOrderNumbersBefore(new Date('2026-12-14T16:46:56Z'));
  assert.equal(n.length, 16);
  assert.equal(n[0], 'UBER-20261214-0846');
  assert.equal(n[15], 'UBER-20261214-0831');
  // crosses midnight Pacific into the previous day
  assert.deepEqual(uberOrderNumbersBefore(new Date('2026-12-15T08:00:30Z'), 1), ['UBER-20261215-0000', 'UBER-20261214-2359']);
  assert.deepEqual(uberOrderNumbersBefore(new Date('nope')), []);
});

test('no order numbers means no lookup and no match', async () => {
  const { deps, log } = mk();
  deps.findUberOrders = async () => { throw new Error('should not look up'); };
  assert.equal((await ingestUberLinks([{ orderNumbers: [], link: NORM }], deps)).noMatch, 1);
  assert.deepEqual(log, []);
});
