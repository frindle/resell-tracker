import test from 'node:test';
import assert from 'node:assert/strict';
import { backfillRates, runRateBackfillGuarded, type RateBackfillDeps, type RateCard } from './ccRateBackfill.ts';
import type { CcRateItem } from './ccRateOn.ts';

const T1 = new Date('2026-08-10T12:00:00Z');
const T2 = new Date('2026-10-01T12:00:00Z');
const cards: RateCard[] = [
  { id: 1, merchant: 'Fake Mart', value: 100, ccSubmittedAt: T1, ccRate: null, ccRateSource: null },
  { id: 2, merchant: 'Fake Mart', value: 100, ccSubmittedAt: T2, ccRate: 0.5, ccRateSource: 'manual' },
  { id: 3, merchant: 'Fake Mart', value: 100, ccSubmittedAt: T2, ccRate: 0.99, ccRateSource: 'current' },
  { id: 4, merchant: 'Fake Mart', value: 100, ccSubmittedAt: T2, ccRate: 0.7, ccRateSource: null }, // legacy, treated as by hand
  { id: 5, merchant: 'Other Shop', value: 25, ccSubmittedAt: T1, ccRate: null, ccRateSource: null },
  { id: 6, merchant: 'Gone Brand', value: 25, ccSubmittedAt: T1, ccRate: null, ccRateSource: null },
  { id: 7, merchant: 'Fake Mart', value: 100, ccSubmittedAt: T1, ccRate: 0.9, ccRateSource: 'history' }, // already right
];
const hist: CcRateItem[] = [
  { id: 20, value: 100, rate: 0.92, startDate: '2026-09-25T02:48:31Z' },
  { id: 10, value: 100, rate: 0.9, startDate: '2026-08-02T14:10:05Z', endDate: '2026-09-25T02:48:31Z' },
  { id: 30, value: 25, rate: 0.8, startDate: '2026-01-01T00:00:00Z' },
];

function mk() {
  const calls = { fetch: [] as Array<{ brand: number; start?: string; end?: string }>, brandLookup: 0, writes: [] as Array<{ id: number; rate: number }> };
  const deps: RateBackfillDeps = {
    listCards: async () => cards,
    getAuth: async () => ({ userId: 1, email: 'seller@example.invalid', password: 'x' }),
    brandIds: async () => { calls.brandLookup++; return new Map([['fake mart', 136], ['other shop', 137]]); },
    fetchHistory: async (_a, brand, w) => { calls.fetch.push({ brand, ...w }); return brand === 136 ? hist.filter(h => h.value === 100) : hist.filter(h => h.value === 25); },
    applyRate: async (id, rate) => { calls.writes.push({ id, rate }); return true; },
  };
  return { calls, deps };
}

test('dry run: counts, no writes, one history call per brand', async () => {
  const { calls, deps } = mk();
  const r = await backfillRates(1, { dryRun: true }, deps);
  assert.equal(r.dryRun, true);
  assert.deepEqual(calls.writes, []);
  assert.equal(calls.fetch.length, 2); // Fake Mart, Other Shop; Gone Brand has no id
  assert.equal(r.wouldChange, 3); // cards 1, 3, 5
  assert.equal(r.unresolvedBrands, 1);
  assert.equal(r.skippedHandEntered, 2); // cards 2 and 4
  assert.equal(r.alreadyRight, 1);
  assert.equal(r.updated, undefined);
});

test('window is min..max record time of the brand, end exclusive', async () => {
  const { calls, deps } = mk();
  await backfillRates(1, { dryRun: true }, deps);
  const fm = calls.fetch.find(c => c.brand === 136)!;
  assert.equal(fm.start, '2026-08-10T12:00:00Z');
  assert.equal(fm.end, '2026-10-01T12:00:01Z');
});

test('apply writes history rates and never touches hand-entered ones', async () => {
  const { calls, deps } = mk();
  const r = await backfillRates(1, {}, deps);
  assert.deepEqual(calls.writes.sort((a, b) => a.id - b.id), [{ id: 1, rate: 0.9 }, { id: 3, rate: 0.92 }, { id: 5, rate: 0.8 }]);
  assert.equal(r.updated, 3);
  assert.ok(!calls.writes.some(w => w.id === 2 || w.id === 4 || w.id === 7));
});

test('a write the database refuses (rate entered meanwhile) is not counted', async () => {
  const { deps } = mk();
  deps.applyRate = async id => id !== 3;
  const r = await backfillRates(1, {}, deps);
  assert.equal(r.updated, 2);
  assert.equal(r.lostRace, 1);
});

test('one brand failing does not stop the others, and the error has no detail', async () => {
  const { deps } = mk();
  const orig = deps.fetchHistory;
  deps.fetchHistory = async (a, b, w) => { if (b === 136) throw new Error('boom token=abc'); return orig(a, b, w); };
  const r = await backfillRates(1, {}, deps);
  assert.equal(r.failedBrands, 1);
  assert.equal(r.updated, 1);
  assert.ok(!JSON.stringify(r).includes('abc'));
});

test('missing credentials: error, no calls', async () => {
  const { calls, deps } = mk();
  deps.getAuth = async () => null;
  const r = await backfillRates(1, {}, deps);
  assert.ok(r.error);
  assert.equal(calls.fetch.length, 0);
});

test('guard: a second apply while one runs is busy; dry runs are not blocked', async () => {
  const { deps } = mk();
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const slow: RateBackfillDeps = { ...deps, listCards: async () => { await gate; return cards; } };
  const first = runRateBackfillGuarded(1, {}, slow);
  assert.deepEqual(await runRateBackfillGuarded(1, {}, deps), { busy: true });
  const dry = await runRateBackfillGuarded(1, { dryRun: true }, deps);
  assert.ok('wouldChange' in dry);
  release();
  await first;
  assert.ok('updated' in (await runRateBackfillGuarded(1, {}, deps)));
});

import { brandIdFor, rateWriteWhere, reservationRateWhere, parseCcRateInput } from './ccRateBackfill.ts';

// Minimal evaluator for the flat where shapes above.
const matchRow = (w: Record<string, unknown>, row: { ccRate: number | null; ccRateSource: string | null }): boolean =>
  (w.OR as Array<Record<string, unknown>>).some(c => Object.entries(c).every(([k, v]) => {
    const val = row[k as 'ccRate' | 'ccRateSource'];
    if (v !== null && typeof v === 'object') return val !== null && val !== (v as { not: string }).not; // prisma not: excludes null
    return val === v;
  }));

test('applyRate where clause lets a corrected history rate through, never manual or reservation', () => {
  const w = rateWriteWhere(7);
  assert.equal(matchRow(w, { ccRate: 0.9, ccRateSource: 'history' }), true);
  assert.equal(matchRow(w, { ccRate: 0.9, ccRateSource: 'current' }), true);
  assert.equal(matchRow(w, { ccRate: null, ccRateSource: null }), true);
  assert.equal(matchRow(w, { ccRate: 0.9, ccRateSource: 'manual' }), false);
  assert.equal(matchRow(w, { ccRate: 0.9, ccRateSource: 'reservation' }), false);
  assert.equal(matchRow(w, { ccRate: 0.9, ccRateSource: null }), false);
});

test('brandIdFor: exact wins, unique substring resolves, ambiguous is unresolved', () => {
  const ids = new Map([['fake brand', 1], ['fake brand plus', 2], ['other shop', 3]]);
  assert.equal(brandIdFor('Fake Brand', ids), 1);
  assert.equal(brandIdFor('FAKE BRAND PLUS', ids), 2);
  assert.equal(brandIdFor('Other Shop Online', ids), 3);
  assert.equal(brandIdFor('Fake', ids), null); // matches two brands
});

test('brandIdFor ambiguity is counted as unresolved by the backfill', async () => {
  const { deps, calls } = mk();
  const amb: RateCard[] = [{ id: 40, merchant: 'Fake', value: 100, ccSubmittedAt: T1, ccRate: null, ccRateSource: null }];
  deps.listCards = async () => amb;
  deps.brandIds = async () => new Map([['fake mart', 136], ['fake shop', 137]]);
  const r = await backfillRates(1, {}, deps);
  assert.equal(r.unresolvedBrands, 1);
  assert.equal(calls.writes.length, 0);
});

test('reservation stamp where clause keeps a manual rate', () => {
  const w = reservationRateWhere([1, 2]);
  assert.equal(matchRow(w, { ccRate: 0.8, ccRateSource: 'manual' }), false);
  assert.equal(matchRow(w, { ccRate: null, ccRateSource: null }), true);
  assert.equal(matchRow(w, { ccRate: 0.8, ccRateSource: 'history' }), true);
});

test('parseCcRateInput rejects bad input instead of clearing, null clears', () => {
  assert.deepEqual(parseCcRateInput(null), { ok: true, value: null });
  assert.deepEqual(parseCcRateInput(0.93), { ok: true, value: 0.93 });
  for (const bad of [5, 0, -1, 'abc', '0.9', NaN, undefined]) assert.deepEqual(parseCcRateInput(bad), { ok: false });
});
