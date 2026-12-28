import { test } from 'node:test';
import assert from 'node:assert/strict';
import { storeKey, isBroadKey } from './storeKey.ts';

test('the key drops processor prefixes, store numbers and places', () => {
  const golden: [string, string][] = [
    ['SQ *ACME CAFE 1234 PORTLAND OR', 'acme cafe'],
    ['ACME HARDWARE #0042 SEATTLE WA', 'acme hardware'],
    ['TST* ACME PIZZA 555-0100', 'acme pizza'],
    ['PAYPAL *ACME BOOKS', 'acme books'],
    ['Acme Coffee Roasters', 'acme coffee'],
    ['POS DEBIT ACME CAFE', 'acme cafe'],
    ['ACME BAKERY CA', 'acme bakery'],
    ['ACME TIRE 77 TUCSON AZ', 'acme tire'],
    ['SQ *ACME FLOWERS 8 BOISE ID', 'acme flowers'],
    ['', 'unknown'],
  ];
  for (const [desc, key] of golden) assert.equal(storeKey(desc), key, desc);
});

test('the same store keys the same however the bank writes it', () => {
  assert.equal(storeKey('SQ *ACME CAFE 1234 PORTLAND OR'), storeKey('ACME CAFE 99 SEATTLE WA'));
});

test('retailer names key to the retailer, and only those are broad', () => {
  assert.equal(storeKey('COSTCO WHSE #123'), 'costco');
  assert.equal(storeKey('AMZN Mktp US*AB1CD2'), 'amazon');
  for (const k of ['amazon', 'walmart', 'costco', 'best buy', 'target']) assert.equal(isBroadKey(k), true, k);
  assert.equal(isBroadKey('acme cafe'), false);
  assert.equal(isBroadKey('ach'), true);
  assert.equal(isBroadKey('unknown'), true);
});
