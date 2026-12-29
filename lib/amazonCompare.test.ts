import test from 'node:test';
import assert from 'node:assert/strict';
import { compareOrder, type ExistingOrder } from './amazonCompare.ts';
import { ingestPage, type IngestDeps, type ImportRowLike } from './amazonIngest.ts';
import type { ParsedOrder, ParsedPage } from './amazonPageParse.ts';

const page = (o: Partial<ParsedOrder> = {}): ParsedOrder => ({
  orderNumber: '111-2222222-3333331', orderDate: '2026-11-10', cost: 54.3, itemDescription: 'Widget',
  shippingAddress: '100 Example St, Testville, ZZ 00000', trackingNumbers: ['TBA123456789012'],
  paymentLast4: '1234', paymentRatePercent: 6, taxAmount: 3.8, trackUrls: [], ...o,
});
const stored = (o: Partial<ExistingOrder> = {}): ExistingOrder => ({
  id: 1, orderNumber: '111-2222222-3333331', orderDate: new Date('2026-11-10T00:00:00Z'), cost: 54.3,
  itemDescription: 'Widget', shippingAddress: '100 Example St, Testville, ZZ 00000', trackingNumbers: 'TBA123456789012',
  taxAmount: 3.8, cardId: 7, cardLast4s: ['1234'], noRushBonusPercent: null, locked: false, cancelled: false,
  userEditedFields: null, hasPhoto: true, ...o,
});
const ctx = { savedCardLast4s: new Set(['1234']) };

test('a store-card order moved onto card 1 (5% plus its bonus) is not flagged as being on the wrong card', () => {
  const a = compareOrder(page({ paymentRatePercent: 6, noRushBonusPercent: 1 }), stored({ cardId: 1, cardLast4s: ['1234'], noRushBonusPercent: 1 }), ctx);
  assert.equal(a.action, 'unchanged');
  assert.equal(a.discrepancies.length, 0);
  assert.equal(a.changes.length, 0);
});
test('create when not stored', () => {
  assert.equal(compareOrder(page(), null, ctx).action, 'create');
});
test('page without cost cannot be created: incomplete', () => {
  assert.equal(compareOrder(page({ cost: undefined }), null, ctx).action, 'incomplete');
});
test('fill only blank fields', () => {
  const a = compareOrder(page(), stored({ trackingNumbers: null, taxAmount: null, cardId: null }), ctx);
  assert.equal(a.action, 'fill');
  assert.deepEqual(a.changes.map(c => c.field).sort(), ['cardId', 'taxAmount', 'trackingNumbers']);
  assert.equal(a.discrepancies.length, 0);
});
test('differing stored values are discrepancies, never changes', () => {
  const a = compareOrder(page({ cost: 60, shippingAddress: '9 Other Rd, Elsewhere, ZZ 11111', paymentLast4: '9999', trackingNumbers: ['TBA999999999999'] }), stored(), ctx);
  assert.equal(a.action, 'unchanged');
  assert.deepEqual(a.discrepancies.map(d => d.field).sort(), ['card', 'cost', 'shippingAddress', 'trackingNumbers']);
});
test('locked orders are left alone', () => {
  const a = compareOrder(page(), stored({ locked: true, trackingNumbers: null }), ctx);
  assert.equal(a.action, 'locked'); assert.equal(a.changes.length, 0);
});
test('user-edited fields are not filled', () => {
  const a = compareOrder(page(), stored({ trackingNumbers: null, userEditedFields: JSON.stringify(['trackingNumbers']) }), ctx);
  assert.equal(a.changes.some(c => c.field === 'trackingNumbers'), false);
});

function makeDeps(apply: boolean, existing: ExistingOrder | null) {
  const calls = { imported: [] as ImportRowLike[][], logs: 0, failures: 0 };
  const deps: IngestDeps = {
    applyMode: apply, now: new Date('2026-11-14T12:00:00Z'),
    loadExisting: async () => new Map(existing ? [['11122222223333331', existing]] : []),
    savedCardLast4s: async () => new Set(['1234']),
    importRows: async rows => { calls.imported.push(rows); },
    writeLog: async e => { calls.logs += e.length; },
    saveFailure: async () => { calls.failures++; },
  };
  return { deps, calls };
}
const parsed = (orders: ParsedOrder[], kind: ParsedPage['kind'] = 'detail'): ParsedPage => ({ kind, blocked: false, orders });

test('compare-only writes nothing but the log', async () => {
  const { deps, calls } = makeDeps(false, null);
  const s = await ingestPage(parsed([page()]), deps);
  assert.equal(s.mode, 'compare'); assert.equal(s.created, 1);
  assert.equal(calls.imported.length, 0);
  assert.equal(calls.logs, 1);
});
test('a page that says cancelled cancels the open order it belongs to, and nothing else', async () => {
  const run = async (apply: boolean, tracking: boolean, existing: ExistingOrder | null) => {
    const { deps, calls } = makeDeps(apply, existing);
    await ingestPage(parsed([page({ cancelled: true })]), { ...deps, fillTracking: tracking });
    return calls.imported.flat().filter(r => r.cancelled).length;
  };
  assert.equal(await run(true, false, stored()), 1);
  assert.equal(await run(false, true, stored()), 1);
  assert.equal(await run(false, false, stored()), 0); // compare only
  assert.equal(await run(true, true, stored({ cancelled: true })), 0);
  assert.equal(await run(true, true, stored({ locked: true })), 0);
  assert.equal(await run(true, true, null), 0);
});
test('apply mode sends one import row through the import path', async () => {
  const { deps, calls } = makeDeps(true, null);
  await ingestPage(parsed([page()]), deps);
  assert.equal(calls.imported.length, 1);
  assert.equal(calls.imported[0][0].platform, 'Amazon');
  assert.equal(calls.imported[0][0].cost, 54.3);
});
test('apply fill sends only blank fields plus stored cost/date', async () => {
  const { deps, calls } = makeDeps(true, stored({ trackingNumbers: null }));
  await ingestPage(parsed([page()]), deps);
  const row = calls.imported[0][0];
  assert.deepEqual(row.trackingNumbers, ['TBA123456789012']);
  assert.equal(row.shippingAddress, undefined);
});
test('blocked page: nothing parsed, nothing written', async () => {
  const { deps, calls } = makeDeps(true, null);
  const s = await ingestPage({ kind: 'orders', blocked: true, orders: [] }, deps);
  assert.equal(s.blocked, true); assert.equal(calls.logs, 0); assert.equal(calls.imported.length, 0);
});
test('parse failure is saved, not imported', async () => {
  const { deps, calls } = makeDeps(true, null);
  const s = await ingestPage({ kind: 'detail', blocked: false, orders: [], parseFailed: true }, deps);
  assert.equal(s.parseFailed, true); assert.equal(calls.failures, 1);
});
test('list page reports needs and window', async () => {
  const { deps } = makeDeps(false, null);
  const s = await ingestPage({ ...parsed([page({ detailUrl: 'https://www.amazon.com/x' })], 'orders'), oldestDate: '2026-10-01', nextUrl: 'https://www.amazon.com/next' }, deps);
  assert.equal(s.list?.reachedWindow, true);
  assert.equal(s.list?.needs.length, 1);
  assert.equal(s.list?.allComplete, false);
});

test('a detail page of an order without tracking returns its Track package links (at most 3)', async () => {
  const links = ['https://www.amazon.com/progress-tracker/package?a=1', 'https://www.amazon.com/progress-tracker/package?a=2', 'https://www.amazon.com/progress-tracker/package?a=3', 'https://www.amazon.com/progress-tracker/package?a=4'];
  const { deps } = makeDeps(false, stored({ trackingNumbers: null }));
  const s = await ingestPage(parsed([page({ trackingNumbers: [], trackUrls: links })]), deps);
  assert.deepEqual(s.detail?.trackUrls, links.slice(0, 3));
  const done = await ingestPage(parsed([page({ trackingNumbers: [], trackUrls: links })]), makeDeps(false, stored({ trackingNumbers: '1Z999' })).deps);
  assert.deepEqual(done.detail?.trackUrls, []);
  const list = await ingestPage(parsed([page({ trackUrls: links })], 'orders'), deps);
  assert.equal(list.detail, undefined);
});

test('compare mode with fillTracking saves only a blank tracking number, never creates', async () => {
  const { deps, calls } = makeDeps(false, stored({ trackingNumbers: null, taxAmount: null }));
  deps.fillTracking = true;
  await ingestPage(parsed([page({ trackingNumbers: ['1Z999AA10123456784'] })], 'tracking'), deps);
  assert.equal(calls.imported.length, 1);
  const row = calls.imported[0][0];
  assert.deepEqual(row.trackingNumbers, ['1Z999AA10123456784']);
  assert.equal(row.taxAmount, undefined);
  assert.equal(row.paymentLast4, undefined);

  const fresh = makeDeps(false, null);
  fresh.deps.fillTracking = true;
  await ingestPage(parsed([page()]), fresh.deps);
  assert.equal(fresh.calls.imported.length, 0);

  const has = makeDeps(false, stored({ trackingNumbers: 'TBA000000000001' }));
  has.deps.fillTracking = true;
  await ingestPage(parsed([page({ trackingNumbers: ['1Z999AA10123456784'] })], 'tracking'), has.deps);
  assert.equal(has.calls.imported.length, 0);
});

test('address format difference is not a discrepancy; real conflicts are', () => {
  const full = '100 Example St, Testville, ZZ 00000';
  assert.equal(compareOrder(page({ shippingAddress: full }), stored({ shippingAddress: 'Pat Example - Testville, ZZ' }), ctx).discrepancies.length, 0);
  assert.equal(compareOrder(page({ shippingAddress: full }), stored({ shippingAddress: 'Pat Example - Elsewhere, ZZ' }), ctx).discrepancies.length, 1);
  assert.equal(compareOrder(page({ shippingAddress: full }), stored({ shippingAddress: 'Pat Example - Testville, YY' }), ctx).discrepancies.length, 1);
  assert.equal(compareOrder(page({ shippingAddress: full }), stored({ shippingAddress: '9 Other Rd, Testville, ZZ 11111' }), ctx).discrepancies.length, 1);
});
test('a category placeholder name is replaced by the page title, never by another placeholder', () => {
  const a = compareOrder(page({ itemDescription: 'Fitness Tracker Band' }), stored({ itemDescription: 'Wearable Technology (1 items)' }), ctx);
  assert.equal(a.action, 'fill');
  assert.deepEqual(a.changes, [{ field: 'itemDescription', from: 'Wearable Technology (1 items)', to: 'Fitness Tracker Band' }]);
  const b = compareOrder(page({ itemDescription: 'Electronics (2 items)' }), stored({ itemDescription: 'Wearable Technology (1 items)' }), ctx);
  assert.equal(b.changes.length, 0);
  const c = compareOrder(page({ itemDescription: 'Fitness Tracker Band' }),
    stored({ itemDescription: 'Wearable Technology (1 items)', userEditedFields: '["itemDescription"]' }), ctx);
  assert.equal(c.changes.length, 0);
});
test('a card changed on the order page to a saved card is taken, unless the card was hand-edited', () => {
  const both = { savedCardLast4s: new Set(['1234', '5678']) };
  const a = compareOrder(page({ paymentLast4: '5678' }), stored(), both);
  assert.equal(a.changes.some(c => c.field === 'cardId'), true);
  assert.equal(a.discrepancies.some(d => d.field === 'card'), false);
  const b = compareOrder(page({ paymentLast4: '5678' }), stored({ userEditedFields: JSON.stringify(['cardId']) }), both);
  assert.equal(b.changes.some(c => c.field === 'cardId'), false);
  assert.equal(b.discrepancies.some(d => d.field === 'card'), true);
});

test('a cost discrepancy is handed to reportMoneyMismatch, and the stored cost is still not overwritten', async () => {
  const { deps, calls } = makeDeps(true, stored({ cost: 10 }));
  const seen: string[] = [];
  deps.reportMoneyMismatch = (e, ds) => { seen.push(`${e.id}:${ds.map(d => d.field).join(',')}`); };
  await ingestPage(parsed([page({ cost: 50 })]), deps);
  assert.deepEqual(seen, ['1:cost']);
  assert.equal(calls.imported.flat().some(r => r.cost === 50), false);
});
