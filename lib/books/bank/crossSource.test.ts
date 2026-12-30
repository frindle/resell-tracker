import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pairCrossSource, planIngest, type ExistingTxn } from './dedupe.ts';
import type { BankTxnIn } from './types.ts';

const stored = (o: Partial<ExistingTxn> & { id: number }): ExistingTxn => ({
  providerTxnId: `sf-${o.id}`, postedDate: '2026-12-01', pending: false, matchStatus: 'unmatched', amountCents: -2500,
  description: 'COSTCO WHSE #123', transactedDate: null, source: 'simplefin', ...o,
});
const row = (o: Partial<BankTxnIn> = {}): BankTxnIn => ({
  providerTxnId: 'fit:ABC1', postedDate: '2026-12-01', transactedDate: null, amountCents: -2500,
  description: 'Costco Whse  #123', payee: null, memo: null, pending: false, ...o,
});

test('two identical charges inside one source are both kept (never deduped within a source)', () => {
  const existing = [stored({ id: 1, source: 'ofx', providerTxnId: 'fit:A' })];
  const r = pairCrossSource(existing, [row({ providerTxnId: 'fit:B' }), row({ providerTxnId: 'fit:C' })], 'ofx');
  assert.equal(r.pairs.length, 0);
  assert.equal(r.rows.length, 2);
});

test('the same charge from OFX and SimpleFIN is paired: one real row, one stored duplicate', () => {
  const r = pairCrossSource([stored({ id: 1 })], [row()], 'ofx');
  assert.deepEqual(r.pairs.map(p => p.twinId), [1]);
  assert.equal(r.rows.length, 0);
  assert.equal(planIngest([stored({ id: 1 })], [row()], null).insert.length, 1); // the old behaviour: a second real row
});

test('two in OFX against one in SimpleFIN: one pairs off, the other is inserted', () => {
  const r = pairCrossSource([stored({ id: 1 })], [row({ providerTxnId: 'fit:A' }), row({ providerTxnId: 'fit:B' })], 'ofx');
  assert.equal(r.pairs.length, 1);
  assert.equal(r.rows.length, 1);
});

test('SimpleFIN arriving after OFX pairs against the unpaired OFX row', () => {
  const existing = [stored({ id: 1, source: 'ofx', providerTxnId: 'fit:ABC1' })];
  const r = pairCrossSource(existing, [row({ providerTxnId: 'sf-9' })], 'simplefin');
  assert.deepEqual(r.pairs.map(p => p.twinId), [1]);
});

test('an OFX row already paired (taken) is not paired a second time', () => {
  const existing = [stored({ id: 1, source: 'ofx', providerTxnId: 'fit:ABC1' })];
  const r = pairCrossSource(existing, [row({ providerTxnId: 'sf-9' })], 'simplefin', new Set([1]));
  assert.equal(r.pairs.length, 0);
  assert.equal(r.rows.length, 1);
});

test('the closest date is paired first', () => {
  const existing = [stored({ id: 1, postedDate: '2026-12-03' }), stored({ id: 2, postedDate: '2026-12-01' })];
  const r = pairCrossSource(existing, [row({ postedDate: '2026-12-02' }), row({ providerTxnId: 'fit:Z', postedDate: '2026-12-01' })], 'ofx');
  const byRow = new Map(r.pairs.map(p => [p.row.providerTxnId, p.twinId]));
  assert.equal(byRow.get('fit:Z'), 2);
  assert.equal(byRow.get('fit:ABC1'), 1);
});

test('within 3 days pairs (transaction date counts), 4 days does not', () => {
  assert.equal(pairCrossSource([stored({ id: 1 })], [row({ postedDate: '2026-12-04' })], 'ofx').pairs.length, 1);
  assert.equal(pairCrossSource([stored({ id: 1 })], [row({ postedDate: '2026-12-05' })], 'ofx').pairs.length, 0);
  assert.equal(pairCrossSource([stored({ id: 1 })], [row({ postedDate: '2026-12-08', transactedDate: '2026-12-02' })], 'ofx').pairs.length, 1);
});

test('description mismatch or different amount keeps both', () => {
  assert.equal(pairCrossSource([stored({ id: 1 })], [row({ description: 'Target' })], 'ofx').pairs.length, 0);
  assert.equal(pairCrossSource([stored({ id: 1 })], [row({ amountCents: -2501 })], 'ofx').pairs.length, 0);
});

test('a late feed row under another store name pairs with the file row that stood in for it', () => {
  const existing = [1, 2].map(id => stored({ id, source: 'ofx', description: 'Corner Shop' }));
  const late = (id: string, o: Partial<BankTxnIn> = {}) => row({ providerTxnId: id, description: 'Other Store', ...o });
  // Two stand-ins for two equal charges take two late rows; a third late row is a new charge.
  const r = pairCrossSource(existing, [late('sf-7'), late('sf-8'), late('sf-9')], 'simplefin');
  assert.deepEqual(r.pairs.map(p => p.twinId), [1, 2]);
  assert.deepEqual(r.rows.map(x => x.providerTxnId), ['sf-9']);
  // The right name wins, even on a later day.
  const named = pairCrossSource([existing[0]], [late('sf-7'), late('sf-8', { description: 'CORNER SHOP', postedDate: '2026-12-03' })], 'simplefin');
  assert.deepEqual(named.pairs.map(p => p.row.providerTxnId), ['sf-8']);
  assert.equal(pairCrossSource(existing, [late('sf-7', { postedDate: '2026-12-05' })], 'simplefin').pairs.length, 0);
  assert.equal(pairCrossSource(existing, [late('sf-7', { amountCents: -2501 })], 'simplefin').pairs.length, 0);
});

test('pending rows and rows whose id is already stored are never paired', () => {
  assert.equal(pairCrossSource([stored({ id: 1, pending: true })], [row()], 'ofx').pairs.length, 0);
  assert.equal(pairCrossSource([stored({ id: 1, providerTxnId: 'fit:ABC1' })], [row()], 'ofx').pairs.length, 0);
});
