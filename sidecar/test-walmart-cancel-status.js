'use strict';
// The order page's own group statuses decide a cancel: every group cancelled gives cancelled: true;
// a returned or refunded group, or a mix, does not.
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.TRACKER_URL = process.env.TRACKER_URL || 'http://127.0.0.1:9';
process.env.TRACKER_USER_ID = process.env.TRACKER_USER_ID || '1';
try { require.resolve('playwright-core'); } catch (_) {
  const Module = require('module');
  const origLoad = Module._load;
  Module._load = function (request, ...rest) {
    if (request === 'playwright-core') return { chromium: {} };
    return origLoad.call(this, request, ...rest);
  };
}

const { walmartRowFromDetail } = require('./src/walmart');
const detail = groupStatuses => ({ tracking: [], itemDescription: 'Thing', address: '1 Test St', cost: 12.5, pageOrderIds: ['100000000000001'], groupStatuses });
const row = s => walmartRowFromDetail('100000000000001', detail(s));

test('all groups cancelled: the row is a cancel', () => {
  assert.equal(row(['CANCELLED', 'CANCELED']).cancelled, true);
  assert.equal(row(['CANCEL']).cancelled, true);
});
test('a returned group among cancelled ones is not a cancel', () => {
  assert.equal(row(['CANCELLED', 'RETURN']).cancelled, undefined);
});
test('all returned or refunded: not a cancel', () => {
  assert.equal(row(['RETURN', 'REFUND']).cancelled, undefined);
  assert.equal(row(['REFUNDED']).cancelled, undefined);
});
test('no group statuses: not a cancel', () => {
  assert.equal(row([]).cancelled, undefined);
  assert.equal(row(undefined).cancelled, undefined);
});

const { pageStatusOf } = require('./src/walmart');
test('pageStatusOf reports the normalized status words and isDelivered, nothing else', () => {
  assert.deepEqual(pageStatusOf({ groupStatuses: [' delivered ', 'Cancelled', 'odd status 12!'], isDelivered: true, cost: 9, address: '1 Test St' }), { groupStatuses: ['DELIVERED', 'CANCELLED', 'OTHER'], isDelivered: true });
  assert.deepEqual(pageStatusOf(null), { groupStatuses: [], isDelivered: false });
});

// The page's own words for a group still on its way go to the import as expectedText; delivered and cancelled groups give none.
const { extractDetailInBrowser } = require('./src/walmart');
async function detailOf(groups) {
  const prev = global.document;
  const nd = { props: { pageProps: { initialData: { data: { order: { id: '100000000000001', groups_1: groups } } } } } };
  global.document = {
    documentElement: { outerHTML: '<html></html>' },
    querySelector: sel => (sel === '#__NEXT_DATA__' ? { textContent: JSON.stringify(nd) } : null),
    querySelectorAll: () => [],
  };
  try { return await extractDetailInBrowser(); } finally { global.document = prev; }
}
const msg = (statusType, ...texts) => ({ status: { statusType, message: { parts: texts.map(text => ({ text })) } }, items: [] });

test('expectedText: only groups not delivered, cancelled, returned or refunded; capped; absent from the row when empty', async () => {
  const d = await detailOf([msg('DELIVERED', 'Delivered Thu, Dec 10, 11:18am'), msg('SHIPPED', 'Arriving', 'Mon, Dec 28'), msg('CANCELLED', 'Canceled'), msg('RETURN', 'Returned')]);
  assert.equal(d.expectedText, 'Arriving Mon, Dec 28');
  assert.equal(walmartRowFromDetail('100000000000001', d).expectedText, 'Arriving Mon, Dec 28');
  assert.equal((await detailOf([msg('SHIPPED', 'x'.repeat(500))])).expectedText.length, 200);
  const gone = await detailOf([msg('DELIVERED', 'Delivered Thu, Dec 10, 11:18am')]);
  assert.equal(gone.expectedText, '');
  assert.equal('expectedText' in walmartRowFromDetail('100000000000001', gone), false);
});
test('expectedText: a delayed group with no date gives its text, which the import reads no date from', async () => {
  assert.equal((await detailOf([msg('DELAYED', 'Delayed, check back for updates')])).expectedText, 'Delayed, check back for updates');
});
