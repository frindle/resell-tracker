import test from 'node:test';
import assert from 'node:assert/strict';
import { runPlanPayload, queueRunPlan, type RunPlanDeps } from './planRunQueue.ts';

test('payload sorts input keys so equal requests match', () => {
  assert.equal(runPlanPayload('p', { b: 1, a: 'x' }), '{"plan":"p","inputs":{"a":"x","b":1}}');
  assert.equal(runPlanPayload('p', { a: 'x', b: 1 }), runPlanPayload('p', { b: 1, a: 'x' }));
});

test('payload refuses a bad plan name, input key, non-finite number or huge text', () => {
  assert.equal(runPlanPayload('bad name', {}), null);
  assert.equal(runPlanPayload('p', { 'bad key': 1 }), null);
  assert.equal(runPlanPayload('p', { a: Infinity }), null);
  assert.equal(runPlanPayload('p', { a: 'x'.repeat(2001) }), null);
});

test('queues once, then reports a duplicate; an invalid request creates nothing', async () => {
  const made: string[] = [];
  const deps: RunPlanDeps = {
    hasCommand: async p => made.includes(p),
    createCommand: async p => { made.push(p); },
  };
  assert.equal(await queueRunPlan('p', { a: 1 }, 'amazon', deps), 'queued');
  assert.equal(await queueRunPlan('p', { a: 1 }, 'amazon', deps), 'duplicate');
  assert.equal(await queueRunPlan('bad name', {}, 'amazon', deps), 'invalid');
  assert.equal(made.length, 1);
});
