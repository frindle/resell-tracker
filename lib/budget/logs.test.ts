// Budget code may log a status or error code, never a description, key, amount, name or cell.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import path from 'node:path';

const BAD = /desc|key|amount|name|cell/i;
const here = path.dirname(new URL(import.meta.url).pathname);

function files(dir: string, pick: (f: string) => boolean): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap(f => {
    const p = path.join(dir, f);
    return statSync(p).isDirectory() ? files(p, pick) : pick(f) ? [p] : [];
  });
}
const badLogs = (src: string) => (src.match(/console\.[a-z]+\([^;]*;/g) ?? []).filter(s => BAD.test(s));

test('the matcher catches a leaking log and passes a code-only one', () => {
  assert.equal(badLogs("console.warn('[budget] failed', row.desc);").length, 1);
  assert.equal(badLogs("console.error('[budget] failed', code);").length, 0);
});

test('no console call under lib/budget or app/api/budget mentions desc, key, amount, name or cell', () => {
  const all = [
    ...files(here, f => f.endsWith('.ts') && !f.endsWith('.test.ts')),
    ...files(path.join(here, '../../app/api/budget'), f => f === 'route.ts'),
  ];
  for (const f of all) assert.deepEqual(badLogs(readFileSync(f, 'utf8')), [], f);
});
