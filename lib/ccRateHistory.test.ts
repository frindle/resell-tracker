import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

const hooks = `
const stubs = {
  '@/lib/db': 'export const getSetting = async () => null; export const upsertSetting = async () => {};',
  '@/lib/apiCallLog': 'export const loggedFetch = (_ctx, url, init) => globalThis.fetch(url, init);',
};
export async function resolve(specifier, context, next) {
  if (stubs[specifier]) return { url: 'data:text/javascript,' + encodeURIComponent(stubs[specifier]), shortCircuit: true };
  return next(specifier, context);
}
`;
register('data:text/javascript,' + encodeURIComponent(hooks));
const { fetchRateHistory } = await import('./ccRateHistory.ts');

const auth = { userId: 1, email: 'seller@example.invalid', password: 'x' };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

test('builds the query and returns items', async () => {
  const paths: string[] = [];
  const apiFetch = async (_u: number | null, _e: string, _p: string, path: string) => {
    paths.push(path);
    return json({ items: [{ id: 1, value: 100, rate: 0.9, startDate: '2026-09-25T02:48:31Z' }] });
  };
  const items = await fetchRateHistory(auth, 136, { start: '2026-10-14T04:00:00Z', end: '2026-11-15T05:00:00Z' }, { apiFetch });
  assert.deepEqual(paths, ['/Api/Rates?brand=136&activeDuring.start=2026-10-14T04:00:00Z&activeDuring.end=2026-11-15T05:00:00Z&pageSize=0']);
  assert.equal(items.length, 1);
});

test('follows paging while the reply says there is more', async () => {
  const paths: string[] = [];
  const apiFetch = async (_u: number | null, _e: string, _p: string, path: string) => {
    paths.push(path);
    return path.includes('page=2')
      ? json({ items: [{ id: 2, value: 100, rate: 0.8, startDate: '2026-01-01T00:00:00Z' }], hasMore: false })
      : json({ items: [{ id: 1, value: 100, rate: 0.9, startDate: '2026-02-01T00:00:00Z' }], hasMore: true });
  };
  const items = await fetchRateHistory(auth, 5, { end: '2026-03-01T00:00:00Z' }, { apiFetch });
  assert.equal(paths.length, 2);
  assert.ok(paths[1].endsWith('&page=2'));
  assert.deepEqual(items.map(i => i.id), [1, 2]);
});

test('a non-OK reply throws without leaking the body', async () => {
  const apiFetch = async () => new Response('secret-ish body', { status: 503 });
  await assert.rejects(fetchRateHistory(auth, 5, {}, { apiFetch }), (e: Error) => /503/.test(e.message) && !/secret-ish/.test(e.message));
});
