import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runBacktest, selectBacktestRows, type BacktestDeps } from './triageBacktest.ts';
import type { PromptJob, PromptJobRequest } from './promptJobs.ts';

const d = (n: number) => new Date(2026, 11, n);
const rows = [
  { id: 1, messageId: 'm1', recommend: 'ignore', createdAt: d(1) },
  { id: 2, messageId: 'm2', recommend: 'review', createdAt: d(2) },
  { id: 3, messageId: 'm3', recommend: 'ingest', createdAt: d(3) },
  { id: 4, messageId: 'm4', recommend: 'review', createdAt: d(4) },
  { id: 5, messageId: 'm5', recommend: 'ignore', createdAt: d(5) },
];

function fakes(opts: { gone?: string[] } = {}) {
  const submitted: PromptJobRequest[] = [];
  const job = (id: string): PromptJob => ({
    id, status: 'done', lane: 'anthropic', model: 'claude-x', escalated: true, escalation: 'used', error: null,
    result: { category: 'bill', recommend: 'ingest', reason: 'Acme Corp invoice for Pat Example', fields: { amount: '12.00' }, shadow: { model: 'haiku-x', ok: true, value: 'review', agrees: false } },
  });
  const deps: BacktestDeps = {
    fetchRaw: async id => (opts.gone?.includes(id) ? null : Buffer.from('raw')),
    prepare: async () => ({ req: { app: 'resell', ref: 'triage:zzz', system: 's', text: 'Subject: Invoice for Pat Example', json: true } }),
    submit: async r => { submitted.push(r); return { id: `job-${submitted.length}` }; },
    get: async id => job(id),
    sleep: async () => {},
    now: () => Date.now(),
  };
  return { deps, submitted };
}

test('selection: review rows first (newest first), then the newest others, capped', () => {
  assert.deepEqual(selectBacktestRows(rows, 10).map(r => r.id), [4, 2, 5, 3, 1]);
  assert.deepEqual(selectBacktestRows(rows, 3).map(r => r.id), [4, 2, 5]);
});

test('every job uses a bt: ref, the paid fallback and paid_now', async () => {
  const { deps, submitted } = fakes();
  const out = await runBacktest(rows, deps, { limit: 2 });
  assert.deepEqual(submitted.map(r => r.ref), ['bt:4', 'bt:2']);
  assert.ok(submitted.every(r => r.fallback === 'paid' && r.paid_now === true));
  assert.equal(out.sent, 2);
  assert.equal(out.answered, 2);
});

test('unavailable messages are counted and skipped', async () => {
  const { deps, submitted } = fakes({ gone: ['m4'] });
  const out = await runBacktest(rows, deps, { limit: 2 });
  assert.equal(out.unavailable, 1);
  assert.deepEqual(submitted.map(r => r.ref), ['bt:2']);
});

test('output has enums and ids only: no subject, reason or fields', async () => {
  const { deps } = fakes();
  const out = await runBacktest(rows, deps);
  const text = JSON.stringify(out);
  for (const bad of ['Pat Example', 'Acme', 'Invoice', 'amount', '12.00', 'm1', 'claude-x', 'haiku-x']) assert.ok(!text.includes(bad), bad);
  const l = out.lines.find(x => x.id === 2)!;
  assert.deepEqual(l, { id: 2, original: 'review', primary: { recommend: 'ingest', category: 'bill' }, escalation: 'used', shadow: 'review', agrees: false, outcome: 'answered' });
});

test('a job that never finishes counts as timeout', async () => {
  const { deps } = fakes();
  let t = 0;
  const out = await runBacktest(rows, { ...deps, now: () => (t += 1000), get: async id => ({ id, status: 'running', lane: null, model: null, result: null, error: null, escalated: false, escalation: null }) }, { limit: 1, timeoutMs: 5000, pollMs: 1 });
  assert.equal(out.timeout, 1);
});

test('read-only: neither the module nor the route writes to the database', () => {
  for (const f of ['./triageBacktest.ts', '../app/api/inbox-triage/backtest/route.ts']) {
    const src = readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.ok(!/\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\(/.test(src), f);
  }
});
