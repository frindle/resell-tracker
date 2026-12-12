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
