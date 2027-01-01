// Gains from trades. All data is made up; the expected figures are worked out by hand.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gainsOf, type Trade } from './taxGains.ts';

const t = (type: string, day: string, units: number, amount: number, more: Partial<Trade> = {}): Trade => ({ type, day, symbol: 'ABC', kind: 'stock', units, amount, usd: true, ...more });
const held = (n: number, s = 'ABC') => new Map([[s, n]]);

test('the oldest shares go first, and more than a year makes it long-term', () => {
  // 10 at $10 and 10 at $20; 15 sold at $30: 10 x $20 long, 5 x $10 short.
  const trades = [t('SELL', '2027-02-01', -15, 450), t('BUY', '2026-06-01', 10, -200), t('BUY', '2025-06-01', 10, -100)];
  const g = gainsOf(trades, held(5), 2027);
  assert.deepEqual([g.longCents, g.shortCents, g.unsure], [20_000, 5_000, []]);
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
  const only = (trades: Trade[], h: Map<string, number>) => { const g = gainsOf(trades, h, 2027); assert.deepEqual([g.shortCents, g.longCents], [0, 0]); return g.unsure.map(u => u.proceedsCents); };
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

test('lowest tax first: short losses, long losses, then long gains before short gains', () => {
  const buys = [t('BUY', '2025-01-02', 1, -10), t('BUY', '2025-01-03', 1, -130), t('BUY', '2027-01-04', 1, -60), t('BUY', '2027-01-05', 1, -150), t('BUY', '2027-01-06', 1, -110)];
  const g = (n: number) => { const x = gainsOf([...buys, t('SELL', '2027-02-01', -n, 100 * n)], held(5 - n), 2027, true); return [x.shortCents, x.longCents]; };
  assert.deepEqual([g(1), g(2), g(3), g(4), g(5)], [[-5_000, 0], [-6_000, 0], [-6_000, -3_000], [-6_000, 6_000], [-2_000, 6_000]]);
});
