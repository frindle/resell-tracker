// csv.ts: made-up data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCsvText, guessColumns, parseAmount, parseDate, normalizeRows, guessKind } from './csv.ts';

test('quoted fields, newlines inside quotes, "" escapes, BOM, CRLF, trailing empty lines', () => {
  const t = '﻿a,b,c\r\n"Acme, Inc","line1\nline2",-$1,234.56\r\n"say ""hi""",x,y\r\n\r\n\r\n';
  assert.deepEqual(parseCsvText(t), [['a', 'b', 'c'], ['Acme, Inc', 'line1\nline2', '-$1', '234.56'], ['say "hi"', 'x', 'y']]);
  assert.deepEqual(parseCsvText('"Acme, Inc","line1\nline2","-$1,234.56"')[0], ['Acme, Inc', 'line1\nline2', '-$1,234.56']);
});

test('the delimiter is the most frequent of comma, semicolon, tab on the first line outside quotes', () => {
  assert.deepEqual(parseCsvText('a;b;c\n1;2;3'), [['a', 'b', 'c'], ['1', '2', '3']]);
  assert.deepEqual(parseCsvText('a\tb\tc\n1\t2\t3'), [['a', 'b', 'c'], ['1', '2', '3']]);
  assert.deepEqual(parseCsvText('"a,b,c";d\n1;2'), [['a,b,c', 'd'], ['1', '2']]);
});

test('amounts', () => {
  const cases: [string, number | null][] = [['$1,234.56', 123456], ['(12.50)', -1250], ['12.50-', -1250], ['−12.50', -1250], ['-12.5', -1250], ['-$3.00', -300], ['1.234,56', null], ['', null], ['abc', null], ['7', 700], ['(0.00)', 0]];
  for (const [s, c] of cases) assert.equal(parseAmount(s), c, s);
});

test('dates', () => {
  assert.equal(parseDate('2026-03-04', 'mdy'), '2026-03-04');
  assert.equal(parseDate('3/4/2026', 'mdy'), '2026-03-04');
  assert.equal(parseDate('3/4/2026', 'dmy'), '2026-04-03');
  assert.equal(parseDate('3-4-26', 'mdy'), '2026-03-04');
  assert.equal(parseDate('2/30/2026', 'mdy'), null);
  assert.equal(parseDate('13/01/2026', 'mdy'), null);
  assert.equal(parseDate('x', 'mdy'), null);
});

test('the Origin header maps by itself and ignores Subcategory, Tags and Notes', () => {
  const h = ['Date', 'Description', 'Statement description', 'Type', 'Category', 'Subcategory', 'Amount', 'Account', 'Tags', 'Notes'];
  assert.deepEqual(guessColumns(h), { date: 0, desc: 1, stmt: 2, type: 3, category: 4, amount: 6, account: 7, group: null, debit: null, credit: null });
});

test('other files: merchant beats description, debit/credit, a lone original description', () => {
  const m = guessColumns(['Transaction Date', 'Merchant', 'Description', 'Category Group', 'Category', 'Withdrawal', 'Deposit']);
  assert.equal(m.date, 0); assert.equal(m.desc, 1); assert.equal(m.stmt, null); assert.equal(m.group, 3); assert.equal(m.category, 4); assert.equal(m.debit, 5); assert.equal(m.credit, 6);
  assert.deepEqual([guessColumns(['Date', 'Original Description', 'Amount']).desc, guessColumns(['Date', 'Original Description', 'Amount']).stmt], [1, null]);
});

const origin = [
  ['Date', 'Description', 'Statement description', 'Type', 'Category', 'Subcategory', 'Amount', 'Account', 'Tags', 'Notes'],
  ['2026-03-01', 'Acme Cafe', 'ACME CAFE 12', 'Expense', 'Dining', '', '-4.50', 'Checking (1111)', '', 'note one'],
  ['2026-03-02', 'Acme Pay', 'ACME PAY', 'Income', 'Paycheck', '', '1000.00', 'Savings (2222)', '', ''],
  ['2026-03-03', 'Acme Cafe', 'ACME CAFE 12', 'Expense', 'Dining', '', '-5.00', 'Checking (1111)', '', ''],
];

test('Origin rows: account becomes an opaque token, Notes never travel', () => {
  const r = normalizeRows(origin.slice(1), guessColumns(origin[0]));
  assert.deepEqual(r.rows.map(x => [x.date, x.amountCents, x.account, x.category]), [['2026-03-01', -450, 'a0', 'Dining'], ['2026-03-02', 100000, 'a1', 'Paycheck'], ['2026-03-03', -500, 'a0', 'Dining']]);
  assert.equal(JSON.stringify(r).includes('1111'), false);
  assert.equal(JSON.stringify(r).includes('note one'), false);
  assert.equal(r.dateOrder, 'ymd'); assert.equal(r.dateAmbiguous, false); assert.equal(r.rejected, 0);
});

test('the type column sets a sign only when the amount has none', () => {
  const map = guessColumns(['Date', 'Description', 'Category', 'Type', 'Amount']);
  const r = normalizeRows([['2026-03-01', 'A', 'X', 'Debit', '5.00'], ['2026-03-01', 'B', 'X', 'Credit', '5.00'], ['2026-03-01', 'C', 'X', 'Debit', '-5.00']], map);
  assert.deepEqual(r.rows.map(x => x.amountCents), [-500, 500, -500]);
});

test('debit and credit columns', () => {
  const map = guessColumns(['Date', 'Description', 'Category', 'Debit', 'Credit']);
  const r = normalizeRows([['2026-03-01', 'A', 'X', '5.00', ''], ['2026-03-02', 'B', 'X', '', '7.00'], ['2026-03-03', 'C', 'X', '', '']], map);
  assert.deepEqual(r.rows.map(x => x.amountCents), [-500, 700]);
  assert.equal(r.rejected, 1);
});

test('date order: a part above 12 decides, otherwise mdy and ambiguous, and an override wins', () => {
  const map = guessColumns(['Date', 'Description', 'Category', 'Amount']);
  const t = (...d: string[]) => d.map(x => [x, 'A', 'X', '1.00']);
  const dmy = normalizeRows(t('01/02/26', '13/02/26'), map);
  assert.deepEqual([dmy.dateOrder, dmy.dateAmbiguous, dmy.rows[0].date], ['dmy', false, '2026-02-01']);
  assert.equal(normalizeRows(t('01/02/26', '02/13/26'), map).dateOrder, 'mdy');
  const amb = normalizeRows(t('01/02/26', '03/04/26'), map);
  assert.deepEqual([amb.dateOrder, amb.dateAmbiguous], ['mdy', true]);
  const over = normalizeRows(t('01/02/26', '03/04/26'), map, { dateOrder: 'dmy' });
  assert.deepEqual([over.dateOrder, over.dateAmbiguous, over.rows[0].date], ['dmy', false, '2026-02-01']);
});

test('rejected rows: unparseable date or amount, or no category and no description', () => {
  const map = guessColumns(['Date', 'Description', 'Category', 'Amount']);
  const r = normalizeRows([['2026-03-01', 'A', 'X', '1.00'], ['nope', 'A', 'X', '1.00'], ['2026-03-01', 'A', 'X', 'abc'], ['2026-03-01', '', '', '1.00']], map);
  assert.equal(r.rows.length, 1); assert.equal(r.rejected, 3);
});

test('a file without Date and Amount still gives store rows', () => {
  const r = normalizeRows([['Acme Cafe', 'Dining']], guessColumns(['Description', 'Category']));
  assert.deepEqual(r.rows, [{ date: null, amountCents: null, desc: 'Acme Cafe', stmt: null, category: 'Dining', group: null, account: null }]);
});

test('guessKind', () => {
  for (const n of ['Transfer', 'Credit Card Payment', 'Payments', 'Reselling', 'Side Business']) assert.equal(guessKind(n, [-1]), 'excluded', n);
  for (const n of ['Paycheck', 'Interest', 'Bonus']) assert.equal(guessKind(n, [-1]), 'income', n);
  assert.equal(guessKind('Odd jobs', [5, 6, 7, -1, 8]), 'income');
  assert.equal(guessKind('Odd jobs', [5, 6, -7]), 'spending');
  assert.equal(guessKind('Dining', [-1, -2, -3]), 'spending');
});

test('a quote inside an unquoted cell is text, not the start of a quoted cell', () => {
  assert.deepEqual(parseCsvText('a,b\nPizza 12" Large,5\nnext,6\n'), [['a', 'b'], ['Pizza 12" Large', '5'], ['next', '6']]);
});
