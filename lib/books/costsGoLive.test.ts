import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from './memoryStore.ts';
import { type CostForBooks, reconcileCosts } from './costs.ts';

const U = 1;
const GO = '2027-01-01';
const NOW = new Date('2027-02-11T20:00:00Z');
const cost = (id: number, date: string, bankId: number): CostForBooks => ({
  id, business: 'resell', date, amountCents: 5000, category: 'supplies', vendor: 'Example',
  purpose: null, businessPct: 100, paidFromAccountId: bankId, voidedAt: null,
});

test('a cost dated before go-live is not posted (the opening balance already includes it)', async () => {
  const s = new MemoryStore();
  const bank = s.addAccount(U, { code: '1000', name: 'Checking', type: 'asset', business: 'shared' });
  const r = await reconcileCosts(s, U, [cost(1, '2026-11-15', bank.id)], NOW, GO);
  assert.equal(r.posted, 0);
  assert.equal(s.balance(U, 'exp_supplies_postage'), 0);
});

test('a cost on or after go-live still posts', async () => {
  const s = new MemoryStore();
  const bank = s.addAccount(U, { code: '1000', name: 'Checking', type: 'asset', business: 'shared' });
  const r = await reconcileCosts(s, U, [cost(1, GO, bank.id), cost(2, '2027-02-02', bank.id)], NOW, GO);
  assert.equal(r.posted, 2);
  assert.equal(s.balance(U, 'exp_supplies_postage'), 10000);
});

test('a pre-go-live cost that was already posted keeps its entry: posted totals do not move', async () => {
  const s = new MemoryStore();
  const bank = s.addAccount(U, { code: '1000', name: 'Checking', type: 'asset', business: 'shared' });
  const old = cost(1, '2026-11-15', bank.id);
  // Posted by the earlier behaviour (go-live far in the past).
  await reconcileCosts(s, U, [old], NOW, '2020-01-01');
  assert.equal(s.balance(U, 'exp_supplies_postage'), 5000);
  const r = await reconcileCosts(s, U, [old], NOW, GO);
  assert.deepEqual([r.posted, r.reversed], [0, 0]);
  assert.equal(s.balance(U, 'exp_supplies_postage'), 5000);
});
