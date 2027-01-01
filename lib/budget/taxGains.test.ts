// Gains from trades. All data is made up; the expected figures are worked out by hand.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addHeld, gainsOf, startPositions, type Position, type Trade } from './taxGains.ts';

const t = (type: string, day: string, units: number, amount: number, more: Partial<Trade> = {}): Trade => ({ type, day, symbol: 'ABC', kind: 'stock', units, amount, usd: true, ...more });
const held = (units: number, cost: number | null = units ? null : 0): Map<string, Position> => new Map([['ABC', { units, cost }]]);

test('the cost of what is left tells which shares went, and more than a year makes it long-term', () => {
  // 10 at $10 and 10 at $20; 15 sold at $30: 10 x $20 long, 5 x $10 short.
  const trades = [t('SELL', '2027-02-01', -15, 450), t('BUY', '2026-06-01', 10, -200), t('BUY', '2025-06-01', 10, -100)];
  const g = (left: number | null) => { const x = gainsOf(trades, held(5, left), 2027); return [x.longCents, x.shortCents, x.unsure.length]; };
  assert.deepEqual(g(100), [20_000, 5_000, 0]);
  // The $20 shares went first instead: 5 x $20 long, 10 x $10 short.
  assert.deepEqual(g(50), [10_000, 10_000, 0]);
  assert.deepEqual([g(75), g(null)], [[0, 0, 1], [0, 0, 1]], 'a cost no order explains, or none at all, is not guessed');
});

test('exactly one year is short-term, one day more is long-term', () => {
  const g = (sold: string) => gainsOf([t('BUY', '2026-03-10', 1, -100), t('SELL', sold, -1, 150)], held(0), 2027);
  assert.deepEqual([g('2027-03-10').shortCents, g('2027-03-10').longCents], [5_000, 0]);
  assert.deepEqual([g('2027-03-11').shortCents, g('2027-03-11').longCents], [0, 5_000]);
});

test('an earlier year\'s sale uses up its shares but is not counted', () => {
  const g = gainsOf([t('BUY', '2025-01-02', 1, -10), t('BUY', '2026-12-01', 1, -50), t('SELL', '2026-12-31', -1, 60), t('SELL', '2027-01-04', -1, 70)], held(0), 2027);
  assert.deepEqual([g.shortCents, g.longCents], [2_000, 0]);
});

test('reinvested dividends are both income and a purchase; a loss is negative', () => {
  const g = gainsOf([t('BUY', '2027-01-05', 10, -100), t('DIVIDEND', '2027-02-01', 0, 5), t('REI', '2027-02-01', 1, -5), t('SELL', '2027-03-01', -11, 88)], held(0), 2027);
  assert.deepEqual([g.dividendsCents, g.shortCents, g.unsure], [500, -1_700, []]);
});

test('a sale is listed, not guessed, when the shares do not add up', () => {
  const sale = t('SELL', '2027-02-01', -5, 500), buy = t('BUY', '2026-06-01', 10, -200);
  const only = (trades: Trade[], h: Map<string, Position>) => { const g = gainsOf(trades, h, 2027); assert.deepEqual([g.shortCents, g.longCents], [0, 0]); return g.unsure.map(u => u.proceedsCents); };
  assert.deepEqual(only([sale], held(0)), [50_000], 'no purchase at all');
  assert.deepEqual(only([buy, sale], held(25)), [50_000], 'older shares than the history shows would be sold first');
  assert.deepEqual(only([buy, t('SPLIT', '2026-09-01', 0, 0), sale], held(5)), [50_000], 'a split changes what each share cost');
  assert.deepEqual(only([buy, { ...sale, usd: false }], held(5)), [50_000], 'not in dollars');
  assert.deepEqual(only([{ ...sale, symbol: null }], held(0)), [50_000], 'the feed could not name it');
  assert.deepEqual(only([t('BUY_TO_OPEN', '2027-01-05', 1, -300, { kind: 'option' }), t('SELL_TO_CLOSE', '2027-02-01', -1, 500, { kind: 'option' })], held(0)), [50_000], 'options');
});

test('one symbol in doubt does not stop another, and a money market fund has no gain', () => {
  const g = gainsOf([t('SELL', '2027-02-01', -5, 500, { symbol: 'OLD' }), t('BUY', '2027-01-05', 2, -20), t('SELL', '2027-02-01', -2, 30), t('SELL', '2027-02-02', -900, 900, { symbol: 'MMFXX' }),
    t('INTEREST', '2027-02-03', 0, 1.25, { symbol: null }), t('INTEREST', '2026-12-31', 0, 9, { symbol: null }), t('CAPITAL_GAINS_LONG', '2027-02-03', 0, 7), t('CAPITAL_GAINS_SHORT', '2027-02-03', 0, 3)], new Map(), 2027);
  assert.deepEqual(g, { shortCents: 1_000, longCents: 700, dividendsCents: 300, interestCents: 125, unsure: [{ day: '2027-02-01', symbol: 'OLD', proceedsCents: 50_000 }] });
});

test('lowest tax first is recognised: short losses, long losses, then long gains before short gains', () => {
  const buys = [t('BUY', '2025-01-02', 1, -10), t('BUY', '2025-01-03', 1, -130), t('BUY', '2027-01-04', 1, -60), t('BUY', '2027-01-05', 1, -150), t('BUY', '2027-01-06', 1, -110)];
  const g = (n: number, left: number) => { const x = gainsOf([...buys, t('SELL', '2027-02-01', -n, 100 * n)], held(5 - n, left), 2027); return [x.shortCents, x.longCents]; };
  assert.deepEqual([g(1, 310), g(2, 200), g(3, 70), g(4, 60), g(5, 0)], [[-5_000, 0], [-6_000, 0], [-6_000, -3_000], [-6_000, 6_000], [-2_000, 6_000]]);
});

test('with the cost at the start of the year, the gain is right whichever shares were sold', () => {
  // 10 each at $10, $20 and $30 (cost $600). An automatic sale of 10 at $30 picked the middle lot, which no order of sale explains: $400 is left.
  const buys = [t('BUY', '2024-01-02', 10, -100), t('BUY', '2024-02-02', 10, -200), t('BUY', '2024-03-02', 10, -300)], sale = t('SELL', '2027-02-01', -10, 300);
  const g = (trades: Trade[], now: Map<string, Position>, start: Map<string, Position> | null) => { const x = gainsOf(trades, now, 2027, start); return [x.shortCents, x.longCents, x.unsure.length]; };
  assert.deepEqual(g([...buys, sale], held(20, 400), null), [0, 0, 1], 'without it the sale is listed');
  assert.deepEqual(g([...buys, sale], held(20, 400), held(30, 600)), [0, 10_000, 0]);
  assert.deepEqual(g([sale], held(20, 400), held(30, 600)), [0, 10_000, 0], 'the purchases can be older than the list');
  assert.deepEqual(g([t('SELL', '2027-02-01', -30, 900)], new Map(), held(30, 600)), [0, 30_000, 0], 'all of it sold');
  // Bought 10 more at $40 this year: $1,000 in all. $640 left means what was sold cost $360, a $60 loss. Which shares is unclear, so it counts as short-term.
  assert.deepEqual(g([sale, t('BUY', '2027-01-20', 10, -400)], held(30, 640), held(30, 600)), [-6_000, 0, 0]);
  // A wash sale: the broker moved $50 of the loss into the shares that are left.
  assert.deepEqual(g([t('BUY', '2027-01-05', 1, -100), t('SELL', '2027-02-01', -1, 50), t('BUY', '2027-02-02', 1, -50)], held(1, 100), new Map()), [0, 0, 0]);
  assert.deepEqual(g([sale], held(25, 400), held(30, 600)), [0, 0, 1], 'shares that do not add up');
  assert.deepEqual(g([sale, t('SPLIT', '2027-01-10', 0, 0)], held(20, 400), held(30, 600)), [0, 0, 1], 'a split this year');
  assert.deepEqual(g([sale], held(20, 400), held(30, null)), [0, 0, 1], 'a start without a cost');
});

test('the start of the year follows the broker until the first trading day, then only the cost of what was not traded', () => {
  const at = (old: Map<string, Position> | null, now: Map<string, Position>, trades: Trade[], today: string) => startPositions(old, now, trades, 2027, today, '2027-01-04');
  assert.deepEqual(at(null, held(10, 100), [], '2026-12-31'), held(10, 100));
  assert.deepEqual(at(held(10, 100), held(12, 130), [], '2027-01-02'), held(12, 130), 'a late figure');
  assert.deepEqual(at(held(10, 100), new Map(), [], '2027-01-02'), new Map());
  assert.equal(at(null, held(10, 100), [], '2027-01-04'), null, 'linked too late to know');
  assert.deepEqual(at(held(10, 100), held(4, 40), [], '2027-01-05'), held(10, 100), 'a sale the trade list does not show yet');
  assert.deepEqual(at(held(10, null), held(10, 100), [], '2027-01-05'), held(10, 100), 'a cost that came late');
  assert.deepEqual(at(held(10, 100), held(10, 190), [t('SELL', '2027-01-04', -5, 60), t('BUY', '2027-01-05', 5, -140)], '2027-01-06'), held(10, 100), 'traded, back to the same count');
});

test('holding lines of one symbol add up, and one without a cost leaves the whole without one', () => {
  const sum = (...lines: [number, number | null][]) => { const m = new Map<string, Position>(); for (const [u, c] of lines) addHeld(m, 'ABC', u, c); return m; };
  assert.deepEqual([sum([1, 10], [2, 30]), sum([1, 10], [2, null]), sum([2, null], [1, 10]), sum([1, 0])], [held(3, 40), held(3), held(3), held(1)]);
});
