import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dropCrossSourceDuplicates, planIngest, type ExistingTxn } from './dedupe.ts';
import type { BankTxnIn } from './types.ts';

const stored = (o: Partial<ExistingTxn> & { id: number }): ExistingTxn => ({
  providerTxnId: `sf-${o.id}`, postedDate: '2026-12-01', pending: false, matchStatus: 'unmatched', amountCents: -2500,
  description: 'COSTCO WHSE #123', transactedDate: null, source: 'simplefin', ...o,
});
const ofx = (o: Partial<BankTxnIn> = {}): BankTxnIn => ({
  providerTxnId: 'fit:ABC1', postedDate: '2026-12-01', transactedDate: null, amountCents: -2500,
  description: 'Costco Whse  #123', payee: null, memo: null, pending: false, ...o,
});

test('the same charge from OFX and SimpleFIN is stored once', () => {
  const existing = [stored({ id: 1 })];
  const { rows, dropped } = dropCrossSourceDuplicates(existing, [ofx()], 'ofx');
  assert.equal(rows.length, 0);
  assert.equal(dropped.length, 1);
  assert.equal(planIngest(existing, rows, null).insert.length, 0);
});

test('without the cross-source check the plan would insert a duplicate (the old behaviour)', () => {
  assert.equal(planIngest([stored({ id: 1 })], [ofx()], null).insert.length, 1);
});

test('two real identical charges: one stored from SimpleFIN absorbs only one incoming row', () => {
  const { rows } = dropCrossSourceDuplicates([stored({ id: 1 })], [ofx({ providerTxnId: 'fit:A' }), ofx({ providerTxnId: 'fit:B' })], 'ofx');
  assert.equal(rows.length, 1);
});

test('different amount, date or description is not a duplicate', () => {
  const existing = [stored({ id: 1 })];
  const incoming = [ofx({ amountCents: -2501 }), ofx({ postedDate: '2026-12-02' }), ofx({ description: 'Target' })];
  assert.equal(dropCrossSourceDuplicates(existing, incoming, 'ofx').rows.length, 3);
});

test('rows from the same source, pending rows and already-stored ids are left to the normal plan', () => {
  assert.equal(dropCrossSourceDuplicates([stored({ id: 1, source: 'ofx' })], [ofx()], 'ofx').rows.length, 1);
  assert.equal(dropCrossSourceDuplicates([stored({ id: 1, pending: true })], [ofx()], 'ofx').rows.length, 1);
  assert.equal(dropCrossSourceDuplicates([stored({ id: 1, providerTxnId: 'fit:ABC1' })], [ofx()], 'ofx').rows.length, 1);
});

test('works the other way: a SimpleFIN sync after an OFX import', () => {
  const existing = [stored({ id: 1, source: 'ofx', providerTxnId: 'fit:ABC1' })];
  const sf = ofx({ providerTxnId: 'sf-9' });
  assert.equal(dropCrossSourceDuplicates(existing, [sf], 'simplefin').rows.length, 0);
});
