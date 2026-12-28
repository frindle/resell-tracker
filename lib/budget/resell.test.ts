import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resellMemo } from './resell.ts';
import type { LedgerLineRow } from '../books/types.ts';

const line = (type: string, amountCents: number, business: string, extra: Partial<LedgerLineRow> = {}) =>
  ({ entryId: 1, date: '2026-11-10', entryMemo: '', source: 't', sourceKey: 'k', accountId: 1, code: '1', accountName: 'x', type, systemKey: null, business, amountCents, orderId: null, machineId: null, memo: '', ...extra }) as LedgerLineRow;

test('memo: profit per business, owner draws, contributions; other months ignored', () => {
  const m = resellMemo([
    line('income', -100000, 'resell'), line('expense', 30000, 'resell'),
    line('income', -60000, 'darkbloom'), line('cogs', 10000, 'darkbloom'),
    line('equity', 50000, 'shared', { systemKey: 'owner_draws' }),
    line('equity', -10000, 'shared', { systemKey: 'owner_contributions' }),
    line('income', -999999, 'resell', { date: '2026-10-31' }),
  ], '2026-11');
  assert.deepEqual(m, { profitCents: 120000, drawsCents: 50000, contributionsCents: 10000, byBusiness: [{ business: 'darkbloom', profitCents: 50000 }, { business: 'resell', profitCents: 70000 }] });
});

test('memo: a month with no lines is zeros', () => {
  assert.deepEqual(resellMemo([], '2026-11'), { profitCents: 0, drawsCents: 0, contributionsCents: 0, byBusiness: [] });
});
