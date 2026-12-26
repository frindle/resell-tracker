import test from 'node:test';
import assert from 'node:assert/strict';
import { billDue, cashbackFor, groupItems, planBuys, type CardIn, type DealIn, type PlanInput } from './plan.ts';
import { groupHistory, groupOfBuyer, usualTax } from './history.ts';
import { DEFAULT_PREFS, type BuyTodayPrefs } from './prefs.ts';

const NOW = new Date('2026-12-09T18:00:00Z');
const DAY = 86_400_000;
const deal = (o: Partial<DealIn> = {}): DealIn => ({
  group: 'bfmr', id: 'kettle', title: 'Acme Kettle 1.7L Electric', upcs: ['012345678905'], models: [], asins: [], payout: 102,
  offers: [{ store: 'Walmart', url: 'https://shop.example/kettle', price: 100, inStock: true }], mustReserve: true, closed: false, openUnits: 0, limit: null, expires: null, href: '/bfmr/deals', ...o,
});
const card = (o: Partial<CardIn> = {}): CardIn => ({
  id: 1, name: 'Plain Visa', last4: null, milesProgram: null, rewardsRate: 2, basePointsPerDollar: null, rateHistory: [], merchantRates: [], recentSpend: 0,
  periodSpend: { month: {}, quarter: {}, year: {} }, ...o,
});
const prefs = (o: Partial<BuyTodayPrefs> = {}): BuyTodayPrefs => ({ ...DEFAULT_PREFS, saved: true, stores: { walmart: true, amazon: true, costco: true, target: true }, ...o });
const plan = (o: Partial<PlanInput> = {}) => planBuys({ now: NOW, deals: [deal()], prefs: prefs(), cards: [card()], portalRates: [], ignoredPortals: [], orders: [], cancels: [], owed: {}, history: {}, tax: {}, ...o });
const codes = (p: ReturnType<typeof plan>, i = 0) => p.blocked[i].reasons.map(r => r.code);

test('profit is payout less cost plus card and portal, for the units suggested', () => {
  const p = plan({ portalRates: [{ id: 1, merchant: 'Walmart', category: null, portal: 'CashPortal', rate: '1.5%' }, { id: 2, merchant: 'Walmart', category: null, portal: 'BigPortal', rate: '4%' }], ignoredPortals: ['bigportal'] });
  const r = p.rows[0];
  assert.deepEqual([r.quantity, r.store, r.groupName, r.portal?.name, r.profitEach, r.profitTotal], [2, 'Walmart', 'BFMR', 'CashPortal', 5.5, 11]);
  assert.equal(r.why, 'BFMR pays $102, $2 over cost; Plain Visa gives back $4 and CashPortal $3.');
  assert.ok(r.notes.includes('Reserve 2 at BFMR before you buy'));
  assert.equal(p.totalProfit, 11);
});

test('a portal that pays points is named but adds nothing to profit; a flat or excluded rate is never used', () => {
  const rate = (portal: string, r: string, id: number) => ({ id, merchant: 'Walmart', category: null, portal, rate: r });
  const p = plan({ portalRates: [rate('Rakuten', '3%', 1), rate('FlatPortal', '$5 flat', 2), rate('NoPortal', 'Excluded', 3)] }).rows[0];
  assert.deepEqual([p.portal, p.profitTotal], [{ name: 'Rakuten', rate: '3%', back: 0, points: true }, 8]);
});

test('a portal rate over a week old is named but not counted, and a fresh lower rate beats it', () => {
  const rate = (portal: string, r: string, id: number, days: number) => ({ id, merchant: 'Walmart', category: null, portal, rate: r, ratesAt: new Date(+NOW - days * 86_400_000) });
  const old = plan({ portalRates: [rate('OldPortal', '15%', 1, 186)] }).rows[0];
  assert.deepEqual([old.portal, old.profitTotal], [{ name: 'OldPortal', rate: '15%', back: 0, points: false }, 8]);
  assert.ok(old.notes.includes('The OldPortal rate is 186 days old, so it is not counted in the profit'));
  const both = plan({ portalRates: [rate('OldPortal', '15%', 1, 186), rate('FreshPortal', '1.5%', 2, 1)] }).rows[0];
  assert.deepEqual([both.portal?.name, both.profitTotal], ['FreshPortal', 11]);
});

test('the card that earns most at that store is picked, and a store card stays at its store', () => {
  const p = plan({ cards: [card({ id: 1, name: 'Amazon Store Card', rewardsRate: 5 }), card({ id: 2, name: 'Plain Visa', rewardsRate: 2 }), card({ id: 3, name: 'Old Visa', rewardsRate: 1 })] });
  assert.equal(p.rows[0].card.id, 2);
});

test('a dated card rate is used from its start day', () => {
  const rateHistory = [{ effectiveFrom: '0001-01-01', rewardsRate: 1, basePointsPerDollar: null }, { effectiveFrom: '2027-01-01', rewardsRate: 9, basePointsPerDollar: null }];
  assert.equal(plan({ cards: [card({ rewardsRate: 9, rateHistory })] }).rows[0].card.back, 2);
});

test('a spending cap lowers the rate past it', () => {
  const c = card({ rewardsRate: 5, periodSpend: { month: {}, quarter: { walmart: 1400 }, year: {} } });
  const p = prefs({ cards: { 1: { caps: [{ store: 'walmart', period: 'quarter', amount: 1500, rateAfter: 1 }] } } });
  assert.equal(cashbackFor(c, p, 'walmart', 300, NOW), 7); // 100 at 5%, 200 at 1%
  assert.equal(cashbackFor(c, p, 'target', 300, NOW), 15);
});

test('each thing that stops a purchase is named', () => {
  assert.deepEqual(codes(plan({ prefs: prefs({ stores: { walmart: false } }) })), ['store_off']);
  assert.deepEqual(codes(plan({ cards: [] })), ['no_card']);
  assert.deepEqual(codes(plan({ deals: [deal({ payout: 90 })] })), ['below_cost']);
  assert.deepEqual(codes(plan({ prefs: prefs({ minProfit: 10 }) })), ['low_profit']);
  assert.deepEqual(codes(plan({ deals: [deal({ offers: [{ ...deal().offers[0], inStock: false }] })] })), ['out_of_stock']);
  assert.deepEqual(codes(plan({ deals: [deal({ closed: true })] })), ['closed']);
  assert.deepEqual(codes(plan({ deals: [deal({ offers: [] })] })), ['no_link']);
  assert.deepEqual(codes(plan({ prefs: prefs({ cards: { 1: { creditLimit: 500 } } }), cards: [card({ recentSpend: 450 })] })), ['card_limit']);
});

test('Costco needs a membership; Executive adds Costco cash beside the profit, not in it', () => {
  const deals = [deal({ offers: [{ store: 'Costco', url: 'https://shop.example/k', price: 100, inStock: true }] })];
  assert.deepEqual(codes(plan({ deals })), ['membership']);
  assert.equal(plan({ deals, prefs: prefs({ costco: 'member' }) }).rows[0].costcoCash, 0);
  const r = plan({ deals, prefs: prefs({ costco: 'executive' }) }).rows[0];
  assert.deepEqual([r.costcoCash, r.profitTotal], [4, 8]);
});

test('units: reserved units, the group limit, the credit limit and the group cap all hold', () => {
  const q = (o: Partial<PlanInput>) => plan(o).rows[0]?.quantity;
  const many = prefs({ maxUnits: 10 });
  assert.equal(q({ prefs: many }), 10);
  assert.equal(q({ prefs: many, deals: [deal({ openUnits: 3, closed: true })] }), 3);
  assert.equal(q({ prefs: many, deals: [deal({ limit: 4 })] }), 4);
  assert.equal(q({ prefs: { ...many, cards: { 1: { creditLimit: 1000 } } }, cards: [card({ recentSpend: 350 })] }), 6);
  assert.equal(q({ prefs: { ...many, groupCaps: { bfmr: 1000 } }, owed: { bfmr: 480 } }), 5);
  assert.deepEqual(codes(plan({ prefs: { ...many, groupCaps: { bfmr: 1000 } }, owed: { bfmr: 950 } })), ['group_cap']);
});

test('what the list itself uses counts against the next line: Walmart slots, a group cap and a card limit', () => {
  const three = ['Kettle', 'Toaster', 'Blender'].map((n, i) => deal({ id: n, title: `Acme ${n} Model ${n}X`, upcs: [`01234567890${i}`], payout: 104 - i }));
  const p = plan({ deals: three });
  assert.deepEqual(p.rows.map(r => r.title), ['Acme Kettle Model KettleX', 'Acme Toaster Model ToasterX']);
  assert.match(p.blocked[0].reasons[0].text, /the list above uses them/);
  const capped = plan({ deals: three.map(d => ({ ...d, offers: [{ ...d.offers[0], store: 'Target' }] })), prefs: prefs({ groupCaps: { bfmr: 420 } }) });
  assert.equal(capped.rows.length, 2);
  assert.equal(capped.blocked[0].reasons[0].code, 'group_cap');
});

test('the same UPC at two groups goes to the better payer; one line, never split', () => {
  const p = plan({ deals: [deal(), deal({ group: 'bg', id: 'DL-1', payout: 105, offers: [], mustReserve: false, href: '/buyinggroup/deals' })] });
  assert.equal(p.rows.length, 1);
  assert.deepEqual([p.rows[0].groupName, p.rows[0].quantity, p.blocked.length], ['BuyingGroup', 2, 0]);
  assert.match(p.rows[0].why, /BFMR pays \$3 less/);
});

test('a deal with several UPCs is never sold to another group: its link may be for another colour', () => {
  const items = groupItems([deal({ upcs: ['012345678905', '012345678912'] }), deal({ group: 'bg', id: 'DL-1', payout: 150, offers: [], upcs: ['012345678905'] })]);
  const own = items.flatMap(i => i.choices).find(c => c.deal.group === 'bfmr')!;
  assert.deepEqual(own.exits.map(e => e.group), ['bfmr']);
});

test('a store cancel moves the item to "can\'t buy now", and warns about units already reserved', () => {
  const cancels = [{ orderId: 9, platform: 'Walmart', item: 'Acme Kettle 1.7L Electric', units: 2, by: 'store' as const, at: new Date(NOW.getTime() - DAY), exact: true, mine: true }];
  const p = plan({ cancels, deals: [deal({ openUnits: 2, expires: new Date(NOW.getTime() + 5 * DAY) })] });
  assert.equal(p.rows.length, 0);
  assert.deepEqual(p.blocked[0].reasons[0], { code: 'item_paused', text: 'Walmart cancelled this yesterday, paused until Friday', cancelOrderId: 9 });
  assert.match(p.atRisk[0].text, /2 reserved at BFMR may go unfilled: Walmart cancelled the order \(yesterday\)\. The reservation ends Monday\./);
  // A household member's cancel pauses the item but says nothing about reservations that are not this person's.
  const theirs = plan({ cancels: [{ ...cancels[0], mine: false }], deals: [deal({ openUnits: 2 })] });
  assert.deepEqual([theirs.blocked.length, theirs.atRisk.length], [1, 0]);
});

test('three store cancels pause every item there and are shown as a warning', () => {
  const cancels = [1, 2, 3].map(i => ({ orderId: i, platform: 'Walmart', item: `Thing ${i}`, units: 1, by: 'store' as const, at: new Date(NOW.getTime() - i * DAY), exact: true, mine: true }));
  const p = plan({ cancels });
  assert.deepEqual(codes(p), ['store_paused']);
  assert.equal(p.storePauses.length, 1);
});

test('history: unknown until there are five paid orders', () => {
  const paid = (n: number) => Array.from({ length: n }, (_, i) => ({ group: 'bg' as const, orderedAt: NOW, paidAt: new Date(NOW.getTime() + (i + 2) * DAY), short: i === 0 ? 5 : 0 }));
  assert.deepEqual(groupHistory(paid(4), 'bg'), { pay: null, short: null });
  assert.deepEqual(groupHistory(paid(5), 'bg'), { pay: { median: 4, slow: 6, orders: 5 }, short: { rate: 0.2, orders: 5 } });
  assert.deepEqual(groupHistory(paid(5).map(o => ({ ...o, short: null })), 'bg').short, null);
  assert.deepEqual(['BuyingGroup', 'BigSkyBuyers', 'BFMR', 'A friend', null].map(groupOfBuyer), ['bg', 'bigsky', 'bfmr', null, null]);
});

test('usual tax raises the cost; a bill that falls due before the group pays is noted', () => {
  assert.equal(usualTax([1, 2, 3].map(() => ({ store: 'walmart', subtotal: 100, tax: 8 })), 'walmart'), 0.08);
  assert.equal(usualTax([{ store: 'walmart', subtotal: 100, tax: 8 }], 'walmart'), null);
  assert.deepEqual(codes(plan({ tax: { walmart: 0.08 } })), ['below_cost']);
  assert.equal(billDue(5, NOW).toISOString().slice(0, 10), '2027-01-05');
  assert.equal(billDue(1, NOW).toISOString().slice(0, 10), '2027-02-01');
  const p = plan({ prefs: prefs({ cards: { 1: { dueDay: 5 } } }), history: { bfmr: { pay: { median: 20, slow: 40, orders: 9 }, short: null } } });
  assert.ok(p.rows[0].notes.some(n => /may pay after this card's bill is due/.test(n)));
});
