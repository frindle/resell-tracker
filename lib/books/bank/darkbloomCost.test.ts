import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bankEntryRef, cleanCostInput, buildBankEntry, parseEntries, candidateEntries, undoAction, receiptOwed, formRefusal } from './darkbloomCost.ts';

const row = { id: 9, postedDate: '2026-11-22', transactedDate: '2026-11-21', amountCents: -12345, description: 'ACME STORE', payee: null, bloomRev: 0 };

test('ref: per row, bumped after a void', () => {
  assert.equal(bankEntryRef(9, 0), 'resell:bank:9');
  assert.equal(bankEntryRef(9, 2), 'resell:bank:9:r2');
});

test('form input: category, machine only for hardware, description required', () => {
  assert.equal(cleanCostInput({ category: 'nope', description: 'x' }).ok, false);
  assert.equal(cleanCostInput({ category: 'supplies', description: '  ' }).ok, false);
  const a = cleanCostInput({ category: 'supplies', machineId: 'm1', description: ' cable ' });
  assert.deepEqual(a.ok && a.input, { category: 'supplies', machineId: null, description: 'cable' });
  const b = cleanCostInput({ category: 'hardware', machineId: 'm1', description: 'mini pc' });
  assert.equal(b.ok && b.input.machineId, 'm1');
});

test('entry body: row date and amount, fixed ref', () => {
  const e = buildBankEntry({ ...row, bloomRev: 1 }, { category: 'hardware', machineId: 'm1', description: 'mini pc' });
  assert.equal(e.date, '2026-11-22');
  assert.equal(e.amount_cents, 12345);
  assert.equal(e.ref, 'resell:bank:9:r1');
  assert.equal(e.machine_id, 'm1');
  assert.equal(e.vendor, 'ACME STORE');
});

test('candidates: same amount and date, not already carried', () => {
  const es = parseEntries({ entries: [
    { id: 1, kind: 'cost', date: '2026-11-22', amount_cents: 12345 }, { id: 2, kind: 'cost', date: '2026-11-21', amount_cents: 12345 },
    { id: 3, kind: 'cost', date: '2026-11-22', amount_cents: 1 }, { id: 4, kind: 'cost', date: '2026-11-22', amount_cents: 12345 }, { bad: 1 },
  ] })!;
  assert.deepEqual(candidateEntries(es, row, new Set([4])).map(e => e.id), [1, 2]);
  assert.equal(parseEntries({ error: 'x' }), null);
});

test('undo voids only what the tracker posted', () => {
  assert.equal(undoAction({ bloomEntryId: null, bloomLinked: false }), 'none');
  assert.equal(undoAction({ bloomEntryId: 5, bloomLinked: false }), 'void');
  assert.equal(undoAction({ bloomEntryId: 5, bloomLinked: true }), 'forget');
});

test('receipt owed only on a posted entry with a stored file not yet sent', () => {
  const s = { bloomEntryId: 5, bloomLinked: false, bloomReceiptDone: false, bloomReceiptFile: 'f' };
  assert.equal(receiptOwed(s), true);
  assert.equal(receiptOwed({ ...s, bloomReceiptDone: true }), false);
  assert.equal(receiptOwed({ ...s, bloomLinked: true }), false);
});

test('form refused for an order-linked Darkbloom suggestion or a row that already has an entry', () => {
  assert.match(formRefusal({ amountCents: -1, suggestionKind: 'darkbloom_cost', suggestionOrderIds: [3], bloomEntryId: null })!, /#3/);
  assert.match(formRefusal({ amountCents: -1, suggestionKind: null, suggestionOrderIds: [], bloomEntryId: 8 })!, /already/);
  assert.equal(formRefusal({ amountCents: -1, suggestionKind: null, suggestionOrderIds: [], bloomEntryId: null }), null);
});
