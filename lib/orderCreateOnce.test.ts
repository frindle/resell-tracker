import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOrderOnce, serializeOrderImports } from './orderCreateOnce.ts';

const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

test('concurrent creates of the same order number insert once', async () => {
  const table: { orderNumber: string }[] = [];
  const find = (n: string) => async () => { await wait(2); return table.find(o => o.orderNumber === n) ?? null; };
  const create = (n: string) => async () => { await wait(2); const o = { orderNumber: n }; table.push(o); return o; };
  const results = await Promise.all([
    createOrderOnce(find('TEST-0001'), create('TEST-0001')),
    createOrderOnce(find('TEST-0001'), create('TEST-0001')),
    createOrderOnce(find('TEST-0001'), create('TEST-0001')),
  ]);
  assert.equal(table.length, 1);
  assert.equal(results.filter(r => r.created).length, 1);
});

test('overlapping import passes run one at a time', async () => {
  const log: string[] = [];
  const pass = (name: string) => serializeOrderImports(async () => {
    log.push(`${name} start`); await wait(5); log.push(`${name} end`);
  });
  await Promise.all([pass('a'), pass('b')]);
  assert.deepEqual(log, ['a start', 'a end', 'b start', 'b end']);
});
