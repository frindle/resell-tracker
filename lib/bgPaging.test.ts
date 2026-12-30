import test from 'node:test';
import assert from 'node:assert/strict';
import { bgPageAll } from './bgPaging.ts';

const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ receipt_id: i + 1 }));
const id = (r: { receipt_id: number }) => String(r.receipt_id);

test('BG ignores page_size (25/page): all 60 rows fetched, not just the first 25', async () => {
  const all = rows(60);
  const calls: number[] = [];
  const out = await bgPageAll(async (p) => { calls.push(p); return { payload: { receipts: all.slice((p - 1) * 25, p * 25), pages: 3 } }; }, 'receipts', id);
  assert.equal(out.length, 60);
  assert.deepEqual(calls, [1, 2, 3]);
});
test('no pages field: continues past a short page until empty', async () => {
  const all = rows(30);
  const out = await bgPageAll(async (p) => ({ payload: { orders: all.slice((p - 1) * 25, p * 25) } }), 'orders', id);
  assert.equal(out.length, 30);
});
test('endpoint ignoring page (repeats page 1) stops instead of looping', async () => {
  let n = 0;
  const out = await bgPageAll(async () => { n++; return { payload: { receipts: rows(25) } }; }, 'receipts', id);
  assert.equal(out.length, 25);
  assert.equal(n, 2);
});
test('a page repeated before BG\'s reported last page throws (BG ignored the page key), not a partial list', async () => {
  await assert.rejects(bgPageAll(async () => ({ payload: { receipts: rows(25), pages: 3 } }), 'receipts', id), /stalled: page 2 of 3/);
  await assert.rejects(bgPageAll(async () => ({ payload: { items: rows(25), pagination: { total_pages: 3 } } }), 'items', id), /stalled: page 2 of 3/);
});
test('pagination.total_pages ends paging like pages does', async () => {
  const all = rows(50);
  const calls: number[] = [];
  const out = await bgPageAll(async (p) => { calls.push(p); return { payload: { items: all.slice((p - 1) * 25, p * 25), pagination: { total_pages: 2 } } }; }, 'items', id);
  assert.equal(out.length, 50);
  assert.deepEqual(calls, [1, 2]);
});
test('hitting maxPages with more pages left throws instead of returning a partial list', async () => {
  const all = rows(100);
  const fetch = async (p: number) => ({ payload: { receipts: all.slice((p - 1) * 25, p * 25), pages: 4 } });
  await assert.rejects(bgPageAll(fetch, 'receipts', id, 3), /stopped at 3 pages/);
  // the last page being the cap is fine: nothing is left
  assert.equal((await bgPageAll(fetch, 'receipts', id, 4)).length, 100);
  // no `pages` field and still full pages at the cap: more may be left
  await assert.rejects(bgPageAll(async (p) => ({ payload: { receipts: all.slice((p - 1) * 25, p * 25) } }), 'receipts', id, 2), /stopped at 2 pages/);
});
test('empty first page and legacy shapes', async () => {
  assert.deepEqual(await bgPageAll(async () => ({ payload: { receipts: [] } }), 'receipts', id), []);
  assert.equal((await bgPageAll(async (p) => (p === 1 ? rows(3) : []), 'receipts', id)).length, 3);
  assert.equal((await bgPageAll(async (p) => ({ results: p === 1 ? rows(2) : [] }), 'receipts', id)).length, 2);
});

test('a list BG renamed to `items` is still read; the name asked for comes first', async () => {
  assert.deepEqual(await bgPageAll(async (p) => ({ payload: { items: p === 1 ? rows(2) : [] } }), 'activities', id), rows(2));
  assert.deepEqual(await bgPageAll(async (p) => ({ payload: { receipts: p === 1 ? rows(1) : [], items: rows(3) } }), 'receipts', id), rows(1));
});

test('bgListForm sends paging as multipart form fields, not JSON', async () => {
  const { bgListForm } = await import('./bgPaging.ts');
  const f = bgListForm(2, 25);
  assert.ok(f instanceof FormData);
  assert.equal(f.get('page'), '2');
  assert.equal(f.get('page_num'), '2'); // the commitment list reads only page_num
  assert.equal(f.get('page_size'), '25');
  // fetch must derive a multipart Content-Type from it (BG ignores JSON paging)
  const ct = new Request('http://x', { method: 'POST', body: f }).headers.get('content-type') ?? '';
  assert.match(ct, /^multipart\/form-data; boundary=/);
});
