// importPlan.ts: made-up stores, amounts and categories only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planImport } from './importPlan.ts';
import { storeKey } from './storeKey.ts';
import type { CatKind, CategoryRow, CsvRowIn, ImportCandidate } from './types.ts';

const cand = (txnId: number, amountCents: number, postedDate: string, desc: string, o: Partial<ImportCandidate> = {}): ImportCandidate =>
  ({ txnId, accountId: 1, postedDate, transactedDate: null, amountCents, countedCents: amountCents, undecided: false, desc, key: storeKey(desc), userAssigned: false, ...o });
const row = (date: string | null, amountCents: number | null, desc: string, category: string, o: Partial<CsvRowIn> = {}): CsvRowIn =>
  ({ date, amountCents, desc, stmt: null, category, group: null, account: null, ...o });
const cat = (id: number, name: string, kind: CatKind = 'spending', aliases: string[] = []): CategoryRow =>
  ({ id, groupName: 'Test', name, kind, sort: id, rolloverFrom: null, archived: false, aliases });
const CATS = [cat(1, 'Groceries'), cat(2, 'Gifts'), cat(3, 'Dining'), cat(4, 'Transfer', 'excluded')];
const plan = (o: Partial<Parameters<typeof planImport>[0]>) =>
  planImport({ flip: null, candidates: [], firstFeedDate: null, categories: CATS, rules: [], kindOverrides: {}, csv: [], ...o });

const D = '2026-03-10';
const part = (cents: number, category: string, o: Partial<CsvRowIn> = {}) => row(D, cents, 'Orbit Market', category, { stmt: 'ORBIT MARKET', account: 'a0', ...o });

test('sign: outflows written positive in the file vote for a flip; an explicit flip:false matches nothing', () => {
  const amounts = [1000, 1050, 1100, 1150, 1200, 1250, 1300, 1350, 1400];
  const csv = [...amounts.map((a, k) => row(D, a, 'Orbit Cafe', 'Dining', { account: `a${k}` })), row(D, -1500, 'Orbit Cafe', 'Dining', { account: 'a9' })];   // own accounts: one same-day group would be too big and set aside
  const candidates = [...amounts.map((a, k) => cand(k + 1, -a, D, 'ORBIT CAFE 3')), cand(20, -1500, D, 'ORBIT CAFE 3')];
  const p = plan({ csv, candidates });
  assert.deepEqual([p.flip, p.flipAuto, p.vote], [true, true, { same: 1, opposite: 9 }]);
  const off = plan({ csv, candidates, flip: false });
  assert.deepEqual([off.flip, off.flipAuto], [false, false]);
  assert.deepEqual(off.unmatched, [0, 1, 2, 3, 4, 5, 6, 7, 8]);
});

test('a plain match, counted by the text that matched', () => {
  const p = plan({
    csv: [row(D, -450, 'Orbit Cafe', 'Dining', { stmt: 'ORBIT CAFE 3' }), row('2026-03-11', -975, 'Quill Books', 'Gifts')],
    candidates: [cand(1, -450, D, 'ORBIT CAFE 3'), cand(2, -975, '2026-03-12', 'QUILL BOOKS 8')],
  });
  assert.deepEqual(p.matches, [{ csvIndex: 0, txnId: 1, categoryName: 'Dining' }, { csvIndex: 1, txnId: 2, categoryName: 'Gifts' }]);
  assert.deepEqual(p.matchedBy, { statement: 1, description: 1 });
  assert.deepEqual(plan({ csv: [row(D, -450, 'Orbit Cafe', 'Dining')], candidates: [cand(1, -450, D, 'ORBIT CAFE 3')] }), plan({ csv: [row(D, -450, 'Orbit Cafe', 'Dining')], candidates: [cand(1, -450, D, 'ORBIT CAFE 3')] }));
});

test('store guard: a different store with a round amount is never guessed; an odd amount alone in the window is', () => {
  const round = plan({ csv: [row(D, -2000, 'Quill Books', 'Gifts')], candidates: [cand(1, -2000, D, 'ZETA FUEL 5')] });
  assert.deepEqual([round.matches, round.ambiguous], [[], [0]]);
  const odd = plan({ csv: [row(D, -2037, 'Quill Books', 'Gifts')], candidates: [cand(1, -2037, D, 'ZETA FUEL 5')] });
  assert.deepEqual(odd.matches, [{ csvIndex: 0, txnId: 1, categoryName: 'Gifts' }]);
});

test('two file rows, one tracker row: ambiguous, never applied', () => {
  const p = plan({ csv: [row(D, -450, 'Orbit Cafe', 'Dining'), row(D, -450, 'Orbit Cafe', 'Groceries')], candidates: [cand(1, -450, D, 'ORBIT CAFE 3')] });
  assert.deepEqual([p.matches, p.ambiguous], [[], [0, 1]]);
});

test('two rows, two tracker rows, one category: paired in order', () => {
  const p = plan({ csv: [row('2026-03-10', -450, 'Orbit Cafe', 'Dining'), row('2026-03-11', -450, 'Orbit Cafe', 'Dining')], candidates: [cand(7, -450, '2026-03-11', 'ORBIT CAFE 3'), cand(5, -450, '2026-03-10', 'ORBIT CAFE 3')] });
  assert.deepEqual(p.matches.map(m => [m.csvIndex, m.txnId]), [[0, 5], [1, 7]]);
});

test('a user-assigned row is skipped; rows older than the feed are set aside', () => {
  const p = plan({
    csv: [row(D, -450, 'Orbit Cafe', 'Dining'), row('2026-03-01', -900, 'Orbit Cafe', 'Dining'), row('2026-03-08', -1200, 'Orbit Cafe', 'Dining')],
    candidates: [cand(1, -450, D, 'ORBIT CAFE 3', { userAssigned: true }), cand(2, -1200, '2026-03-08', 'ORBIT CAFE 3')], firstFeedDate: '2026-03-08',
  });
  assert.deepEqual([p.skippedUser, p.beforeFeed, p.matches.map(m => m.txnId)], [[0], [1], [2]]);
});

test('the tracker wins: undecided, business and personal-vs-Reselling rows', () => {
  const one = (c: Partial<ImportCandidate>, category: string) => plan({ csv: [row(D, -4000, 'Orbit Cafe', category)], candidates: [cand(1, -4000, D, 'ORBIT CAFE 3', c)] });
  const undecided = one({ undecided: true, countedCents: 0 }, 'Groceries');
  assert.deepEqual(undecided.checkThese, [{ reason: 'undecided_row', csvIndexes: [0], txnId: 1 }]);
  assert.deepEqual(one({ undecided: true, countedCents: 0 }, 'Transfer').checkThese, []);
  assert.deepEqual(one({ countedCents: 0 }, 'Groceries').checkThese, [{ reason: 'tracker_conflict', csvIndexes: [0], txnId: 1 }]);
  const quiet = one({ countedCents: 0 }, 'Reselling');
  assert.deepEqual([quiet.checkThese, quiet.matches, quiet.unmatched], [[], [], []]);
  const conflict = one({}, 'Reselling');
  assert.deepEqual([conflict.checkThese, conflict.matches], [[{ reason: 'tracker_conflict', csvIndexes: [0], txnId: 1 }], []]);
  assert.equal(one({}, 'Transfer').matches.length, 1);   // a transfer is assigned normally
});

test('split, parts only', () => {
  const p = plan({ csv: [part(-3000, 'Groceries'), part(-2000, 'Gifts')], candidates: [cand(1, -5000, D, 'ORBIT MARKET 12')] });
  assert.deepEqual(p.splits, [{ csvIndexes: [0, 1], txnId: 1, parts: [{ categoryName: 'Groceries', cents: -3000 }, { categoryName: 'Gifts', cents: -2000 }] }]);
  assert.deepEqual([p.matches, p.unmatched, p.checkThese, p.newRules], [[], [], [], []]);   // a split teaches no rule
});

test('split, parts plus the original row: the original is dropped, never counted twice', () => {
  const p = plan({ csv: [part(-5000, 'Groceries'), part(-3000, 'Groceries'), part(-2000, 'Gifts')], candidates: [cand(1, -5000, D, 'ORBIT MARKET 12')] });
  assert.deepEqual(p.splits.map(s => s.csvIndexes), [[1, 2]]);
  assert.deepEqual([p.matches, p.unmatched, p.ambiguous], [[], [], []]);
});

test('two same-day charges at one store, one of them a split', () => {
  const p = plan({
    csv: [part(-4000, 'Dining'), part(-3000, 'Groceries'), part(-2000, 'Gifts')],
    candidates: [cand(1, -4000, D, 'ORBIT MARKET 9'), cand(2, -5000, D, 'ORBIT MARKET 12')],
  });
  assert.deepEqual(p.splits.map(s => [s.csvIndexes, s.txnId]), [[[1, 2], 2]]);
  assert.deepEqual(p.matches, [{ csvIndex: 0, txnId: 1, categoryName: 'Dining' }]);
});

test('two equal candidates for one split: listed, nothing applied', () => {
  const p = plan({ csv: [part(-3000, 'Groceries'), part(-2000, 'Gifts')], candidates: [cand(1, -5000, D, 'ORBIT MARKET 9'), cand(2, -5000, D, 'ORBIT MARKET 12')] });
  assert.deepEqual([p.splits, p.matches, p.checkThese], [[], [], [{ reason: 'ambiguous_split', csvIndexes: [0, 1], txnId: null }]]);
});

test('a part that alone equals another same-store charge days away is still a split', () => {
  const p = plan({ csv: [part(-3000, 'Groceries'), part(-2000, 'Gifts')], candidates: [cand(1, -5000, D, 'ORBIT MARKET 12'), cand(2, -3000, '2026-03-12', 'ORBIT MARKET 3')] });
  assert.deepEqual([p.splits.map(s => s.txnId), p.matches, p.unmatched], [[1], [], []]);
});

test('a split group whose rows each match a real charge is listed, not applied', () => {
  const p = plan({ csv: [part(-3000, 'Groceries'), part(-2000, 'Gifts')], candidates: [cand(1, -3000, D, 'ORBIT MARKET 1'), cand(2, -2000, D, 'ORBIT MARKET 2'), cand(3, -5000, D, 'ORBIT MARKET 3')] });
  assert.deepEqual([p.splits, p.matches, p.checkThese], [[], [], [{ reason: 'ambiguous_split', csvIndexes: [0, 1], txnId: 3 }]]);
});

test('a split group is listed when a single file row elsewhere (another account) is the whole charge', () => {
  const p = plan({ csv: [part(-3000, 'Groceries'), part(-2000, 'Gifts'), part(-5000, 'Dining', { account: 'a1' })], candidates: [cand(1, -5000, D, 'ORBIT MARKET 12')] });
  assert.deepEqual([p.splits, p.checkThese], [[], [{ reason: 'ambiguous_split', csvIndexes: [0, 1], txnId: 1 }]]);
});

test('a split on a row the tracker has not decided: check these, nothing marked', () => {
  const p = plan({ csv: [part(-3000, 'Groceries'), part(-2000, 'Gifts')], candidates: [cand(1, -5000, D, 'ORBIT MARKET 12', { undecided: true, countedCents: 0 })] });
  assert.deepEqual([p.splits, p.checkThese], [[], [{ reason: 'undecided_row', csvIndexes: [0, 1], txnId: 1 }]]);
});

test('a split refund', () => {
  const p = plan({ csv: [part(3000, 'Groceries'), part(2000, 'Gifts')], candidates: [cand(1, 5000, D, 'ORBIT MARKET 12')] });
  assert.deepEqual(p.splits.map(s => s.parts.map(x => x.cents)), [[3000, 2000]]);
});

test('a row the tracker already split: the personal part is kept when it fits, listed when it does not', () => {
  const csv = [part(-6000, 'Reselling'), part(-4000, 'Groceries')];
  const fit = plan({ csv, candidates: [cand(1, -10000, D, 'ORBIT MARKET 12', { countedCents: -4000 })] });
  assert.deepEqual(fit.splits, [{ csvIndexes: [0, 1], txnId: 1, parts: [{ categoryName: 'Groceries', cents: -4000 }] }]);
  const off = plan({ csv, candidates: [cand(1, -10000, D, 'ORBIT MARKET 12', { countedCents: -3000 })] });
  assert.deepEqual([off.splits, off.checkThese], [[], [{ reason: 'split_mismatch', csvIndexes: [0, 1], txnId: 1 }]]);
  const business = plan({ csv, candidates: [cand(1, -10000, D, 'ORBIT MARKET 12', { countedCents: 0 })] });
  assert.deepEqual(business.checkThese.map(c => c.reason), ['split_mismatch']);
});

test('a same-day group over the cap is listed', () => {
  const p = plan({ csv: Array.from({ length: 9 }, () => part(-100, 'Groceries')), candidates: [cand(1, -900, D, 'ORBIT MARKET 12')] });
  assert.deepEqual([p.checkThese.map(c => c.reason), p.splits, p.matches], [['too_big'], [], []]);
});

test('rules: 2/3 share, a tie learns nothing, user rules are kept, excluded needs every row, broad keys learn nothing', () => {
  const rows = (desc: string, ...cs: string[]) => cs.map(c => row(null, null, desc, c));
  const p = plan({
    csv: [
      ...rows('ORBIT MARKET 5', 'Groceries', 'Groceries', 'Groceries', 'Dining'),
      ...rows('Quill Books', 'Gifts', 'Gifts', 'Dining', 'Dining'),
      ...rows('Nimbus Gas', 'Groceries', 'Groceries'),
      ...rows('Zeta Fuel', 'Groceries', 'Groceries'),
      ...rows('Vega Bank', 'Transfer', 'Transfer', 'Groceries'),
      ...rows('Lyra Bank', 'Transfer', 'Transfer'),
      ...rows('COSTCO WHSE #12', 'Groceries', 'Groceries', 'Groceries'),
      ...rows('Solo Shop', 'Groceries'),
    ],
    rules: [{ key: storeKey('Nimbus Gas'), categoryId: 1, source: 'user' }, { key: storeKey('Zeta Fuel'), categoryId: 2, source: 'origin' }],
  });
  assert.deepEqual(p.newRules, [
    { key: storeKey('ORBIT MARKET 5'), categoryName: 'Groceries', rows: 4, share: 0.75 },
    { key: storeKey('Lyra Bank'), categoryName: 'Transfer', rows: 2, share: 1 },
  ]);
  assert.deepEqual(p.changedRules, [{ key: storeKey('Zeta Fuel'), categoryName: 'Groceries' }]);
  assert.equal(p.keptUserRules, 1);
  assert.equal(p.counts.unmatched, p.counts.csvRows);   // no date or amount: store rules only
});

test('categories: an alias reuses the existing one, a new one takes the file group and a guessed or chosen kind', () => {
  const p = plan({
    csv: [row(null, null, 'A', 'dining out', { group: null }), row(null, null, 'B', 'Odd Jobs', { group: 'Fun' }), row(null, null, 'C', 'Paycheck'), row(null, null, 'D', 'Side Gig')],
    categories: [cat(3, 'Dining', 'spending', ['dining out'])], kindOverrides: { 'side gig': 'income' },
  });
  assert.deepEqual(p.newCategories, [
    { name: 'Odd Jobs', group: 'Fun', kind: 'spending', rows: 1 },
    { name: 'Paycheck', group: 'Imported', kind: 'income', rows: 1 },
    { name: 'Side Gig', group: 'Imported', kind: 'income', rows: 1 },
  ]);
});

test('rows without a category are not counted anywhere', () => {
  const p = plan({ csv: [row(D, -450, 'Orbit Cafe', ''), row(D, -450, 'Orbit Cafe', 'Dining')], candidates: [cand(1, -450, D, 'ORBIT CAFE 3')] });
  assert.deepEqual([p.matches.map(m => m.csvIndex), p.unmatched, p.ambiguous], [[1], [], []]);
});

test('a split teaches no store rule, not even from the original full row of a parts-plus-original file', () => {
  const days = ['2026-03-10', '2026-03-20'];   // further apart than the matching window, or the two tracker rows would be ambiguous
  const csv = days.flatMap(d => [part(-600, 'Groceries', { date: d }), part(-400, 'Gifts', { date: d }), part(-1000, 'Groceries', { date: d })]);
  const p = plan({ csv, candidates: [cand(1, -1000, days[0], 'ORBIT MARKET 5'), cand(2, -1000, days[1], 'ORBIT MARKET 5')] });
  assert.equal(p.splits.length, 2);
  assert.deepEqual(p.newRules, []);
});

test('a category named like an Object.prototype member gets a plain kind', () => {
  const p = plan({ csv: [row(D, -100, 'Quill Books', 'Constructor')] });
  assert.equal(p.newCategories[0].kind, 'spending');
});
