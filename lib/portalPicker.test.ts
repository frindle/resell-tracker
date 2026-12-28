import test from 'node:test';
import assert from 'node:assert/strict';
import { bestPortal, clickUrlBody, compareRates, goHref, isFlatRate, merchantForHost, parseClickUrl, portalOptions, rateValue, type PortalRateRow } from './portalPicker.ts';

const r = (id: number, merchant: string, portal: string, rate: string, category = '', clickUrl: string | null = null): PortalRateRow =>
  ({ id, merchant, category, portal, rate, clickUrl });

test('rateValue in dollars and points', () => {
  assert.equal(rateValue('TopCashback', '4%', 200), '$8.00');
  assert.equal(rateValue('Rakuten', '5', 200), '1,000 pts');
  assert.equal(rateValue('TopCashback', 'Excluded', 200), null);
  assert.equal(rateValue('TopCashback', '4%', null), null);
});

test('rateValue: miles per dollar are points; a one-time amount or "up to" has no value on a deal', () => {
  assert.equal(rateValue('Airline', '10 mi./$', 200), '2,000 pts');
  assert.equal(rateValue('Bank', '10% (5 pt./$)', 200), '$20.00');
  for (const rate of ['8500 mi.', '$8', 'Up to 10%']) assert.equal(rateValue('Airline', rate, 200), null);
});

test('compareRates: set rates, then "up to", then one-time amounts, then none', () => {
  const best = ['12 mi./$', '10% (15%*)', '9 (2) mi./$', '5', '.5%', 'Up to 10%', 'up to 4 mi./$', '8,500 mi.', 'up to 600 pt.', '$8 ($10*)', 'Up to $5', '0%'];
  assert.deepEqual([...best].reverse().sort(compareRates), best);
  assert.ok(compareRates('Excluded', '$1') > 0);
  assert.deepEqual(best.filter(isFlatRate), ['8,500 mi.', 'up to 600 pt.', '$8 ($10*)', 'Up to $5']);
});

test('a one-time mileage offer is not the best rate', () => {
  const rates = [r(1, 'Best Buy', 'Airline', '8500 mi.'), r(2, 'Best Buy', 'Bank', 'Up to 10%'), r(3, 'Best Buy', 'TopCashback', '1%')];
  assert.deepEqual(portalOptions(rates, { merchant: 'Best Buy' }).map(o => o.portal), ['TopCashback', 'Bank', 'Airline']);
});

test('merchantForHost matches names after dropping punctuation', () => {
  const ms = ['Best Buy', 'Walmart', "Lowe's", 'Amazon'];
  assert.equal(merchantForHost('www.bestbuy.com', ms), 'Best Buy');
  assert.equal(merchantForHost('walmart.com', ms), 'Walmart');
  assert.equal(merchantForHost('www.lowes.com', ms), "Lowe's");
  assert.equal(merchantForHost('smile.amazon.com', ms), 'Amazon');
  assert.equal(merchantForHost('shop.example.com', ms), null);
  assert.equal(merchantForHost(null, ms), null);
  assert.equal(merchantForHost('amazon.co.uk', ms), 'Amazon');
  // lookalike hosts are not the merchant
  assert.equal(merchantForHost('bestbuy-deals.example', ms), null);
  assert.equal(merchantForHost('bestbuyfake.com', ms), null);
  assert.equal(merchantForHost('amazonia.com', ms), null);
});

test('best first, excluded last, points between, ignored hidden', () => {
  const rates = [
    r(1, 'Best Buy', 'Rakuten', '2'),
    r(2, 'Best Buy', 'TopCashback', '3%'),
    r(3, 'Best Buy', 'BeFrugal', '5%'),
    r(4, 'Best Buy', 'Capital One', 'Excluded'),
    r(5, 'Best Buy', 'Ignored', '9%'),
    r(6, 'Walmart', 'Other', '9%'),
  ];
  const o = portalOptions(rates, { merchant: 'best buy', ignored: ['ignored'], dealValue: 100 });
  assert.deepEqual(o.map(x => x.portal), ['BeFrugal', 'TopCashback', 'Rakuten', 'Capital One']);
  assert.equal(o[0].value, '$5.00');
  assert.equal(o[2].value, '200 pts');
  assert.equal(o[3].excluded, true);
});

test('a category row beats the all-categories row for the same portal; other categories drop out', () => {
  const rates = [
    r(1, 'Target', 'TopCashback', '1%'),
    r(2, 'Target', 'TopCashback', '6%', 'Electronics'),
    r(3, 'Target', 'BeFrugal', '8%', 'Toys'),
  ];
  const e = portalOptions(rates, { merchant: 'Target', category: 'electronics' });
  assert.deepEqual(e.map(x => [x.portal, x.rate]), [['TopCashback', '6%']]);
  const none = portalOptions(rates, { merchant: 'Target' });
  assert.deepEqual(none.map(x => [x.portal, x.rate]), [['TopCashback', '1%']]);
});

test('clickUrl comes from any category row of that merchant and portal', () => {
  const rates = [r(1, 'Target', 'TopCashback', '1%'), r(2, 'Target', 'TopCashback', '6%', 'Electronics', 'https://portal.example/target')];
  assert.equal(portalOptions(rates, { merchant: 'Target' })[0].clickUrl, 'https://portal.example/target');
  assert.equal(portalOptions([r(1, 'Target', 'X', '1%')], { merchant: 'Target' })[0].clickUrl, null);
});

test('no merchant, no options', () => {
  assert.deepEqual(portalOptions([r(1, 'A', 'B', '1%')], { merchant: '' }), []);
});

test('parseClickUrl accepts http(s), clears on blank, rejects the rest', () => {
  assert.equal(parseClickUrl('https://portal.example/stores/target'), 'https://portal.example/stores/target');
  assert.equal(parseClickUrl('  '), '');
  assert.equal(parseClickUrl('javascript:alert(1)'), null);
  assert.equal(parseClickUrl('portal.example'), null);
  assert.equal(parseClickUrl(5), null);
});

test('goHref builds the contract the extension also uses', () => {
  const h = goHref({ url: 'https://a.example/p?x=1&y=2', src: 'bfmr', merchant: 'Best Buy', value: '12.5' });
  const q = new URL(h, 'https://t.example').searchParams;
  assert.equal(q.get('url'), 'https://a.example/p?x=1&y=2');
  assert.equal(q.get('src'), 'bfmr');
  assert.equal(q.get('merchant'), 'Best Buy');
  assert.equal(q.get('value'), '12.5');
  assert.equal(goHref({ url: 'https://a.example' }), '/go?url=https%3A%2F%2Fa.example');
});

test('each option carries its own merchant spelling and the PUT sends it', () => {
  const rates = [r(1, 'BestBuy', 'TopCashback', '3%', '', 'https://tcb.example/bb'), r(2, 'Best Buy', 'Rakuten', '2')];
  const o = portalOptions(rates, { merchant: 'Best Buy' });
  assert.deepEqual(o.map(x => [x.portal, x.merchant]).sort(), [['Rakuten', 'Best Buy'], ['TopCashback', 'BestBuy']]);
  const tcb = o.find(x => x.portal === 'TopCashback')!;
  assert.deepEqual(clickUrlBody(tcb, 'https://x.example/'), { merchant: 'BestBuy', portal: 'TopCashback', clickUrl: 'https://x.example/' });
});

test('srcDealLabel: known groups, unknown src, and ext (a direct merchant visit) has no deal label', async () => {
  const { srcDealLabel } = await import('./portalPicker.ts');
  assert.equal(srcDealLabel('bfmr'), 'BFMR deal.');
  assert.equal(srcDealLabel('cok'), 'Cash Out Kings deal.');
  assert.equal(srcDealLabel('other'), 'other deal.');
  assert.equal(srcDealLabel('ext'), null);
  assert.equal(srcDealLabel('EXT'), null);
  assert.equal(srcDealLabel(''), null);
});

test('portalOptions drops rows older than the merchant latest refresh, keeps their saved link, and carries ratesAt', () => {
  const t = (d: string) => Date.parse(d);
  const rows: PortalRateRow[] = [
    { id: 1, merchant: 'Best Buy', category: '', portal: 'Rakuten', rate: '9%', clickUrl: 'https://p.example/r', ratesAt: '2026-06-01T00:00:00Z' },
    { id: 2, merchant: 'Best Buy', category: '', portal: 'Rebates', rate: '3%', ratesAt: '2026-12-03T00:00:00Z' },
    { id: 3, merchant: 'Best Buy', category: '', portal: 'TopCashback', rate: '2%', ratesAt: '2026-12-03T00:00:10Z' },
    { id: 4, merchant: 'Best Buy', category: '', portal: 'Old', rate: '7%', ratesAt: null },
  ];
  const o = portalOptions(rows, { merchant: 'Best Buy' });
  assert.deepEqual(o.map(x => x.portal), ['Rebates', 'TopCashback']);
  assert.equal(o[0].ratesAt, t('2026-12-03T00:00:00Z'));
  // A merchant with no dated row at all keeps every row.
  assert.equal(portalOptions([rows[3]], { merchant: 'Best Buy' }).length, 1);
});

const bulk = (id: number, portal: string, rate: string, ratesAt: string): PortalRateRow => ({ id, merchant: 'Best Buy', category: '', portal, rate, ratesAt });
const hand = (id: number, portal: string, rate: string, ratesAt: string): PortalRateRow => ({ ...bulk(id, portal, rate, ratesAt), manual: true });

test('a manual add after an old bulk refresh leaves the bulk portals offered', () => {
  const o = portalOptions([bulk(1, 'Rebates', '3%', '2026-06-01T00:00:00Z'), bulk(2, 'TopCashback', '2%', '2026-06-01T00:00:00Z'), hand(3, 'Mine', '9%', '2026-12-03T00:00:00Z')], { merchant: 'Best Buy' });
  assert.deepEqual(o.map(x => x.portal).sort(), ['Mine', 'Rebates', 'TopCashback']);
});

test('an old manual row for a portal not in a newer bulk refresh is still offered, with its own age', () => {
  const o = portalOptions([hand(1, 'Mine', '9%', '2026-06-01T00:00:00Z'), bulk(2, 'Rebates', '3%', '2026-12-03T00:00:00Z')], { merchant: 'Best Buy' });
  assert.deepEqual(o.map(x => x.portal), ['Mine', 'Rebates']);
  assert.equal(o[0].ratesAt, Date.parse('2026-06-01T00:00:00Z'));
});

test('a bulk row not in the latest refresh is still dropped, manual rows present or not', () => {
  const o = portalOptions([bulk(1, 'Gone', '9%', '2026-06-01T00:00:00Z'), bulk(2, 'Rebates', '3%', '2026-12-03T00:00:00Z'), hand(3, 'Mine', '1%', '2026-12-04T00:00:00Z')], { merchant: 'Best Buy' });
  assert.deepEqual(o.map(x => x.portal).sort(), ['Mine', 'Rebates']);
});

test('a deal link shows the best portal that is not ignored', () => {
  const rates = [r(1, 'Best Buy', 'TopCashback', '1%'), r(2, 'Best Buy', 'BeFrugal', '5%'), r(3, 'Best Buy', 'Ignored', '9%'), r(4, 'Walmart', 'Other', 'Excluded')];
  assert.equal(bestPortal(rates, 'best buy', ['ignored'])?.portal, 'BeFrugal');
  assert.equal(bestPortal(rates, 'best buy', ['ignored', 'BeFrugal'])?.portal, 'TopCashback');
  assert.equal(bestPortal(rates, 'Walmart')?.excluded, true);
  assert.equal(bestPortal(rates, 'Target'), null);
});
