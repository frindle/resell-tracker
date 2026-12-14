import test from 'node:test';
import assert from 'node:assert/strict';
import { extractUberRedeemLink, ingestUberLinks, type UberIngestDeps } from './uberGiftIngest.ts';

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
const item = [{ orderNumber: 'UBER-20260101-1200', link: NORM }];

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
