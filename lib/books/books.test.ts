import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { toCents } from './money.ts';
import { postEntry, reverseEntry, UnbalancedEntryError, AlreadyReversedError } from './ledger.ts';
import { sniffUpload, safeServeHeaders, uploadProblem, MAX_UPLOAD_BYTES } from '../uploadSniff.ts';
import { nextBankCode } from './chart.ts';
import { exclusive } from './exclusive.ts';
import { MemoryStore } from './memoryStore.ts';
import { hashEntry } from './desired.ts';
import { reconcileOrders, reconcileOpening, refreshOpening } from './reconcile.ts';
import { type OrderForBooks, desiredOrderEntries, returnShares, cashbackObs, nextCashbackStamp, giftCardsForBooks, orderDay } from './orderPostings.ts';
import { submittedShare } from '../giftCardShare.ts';
import { EMPTY_OPENING } from './opening.ts';
import { type CostForBooks, reconcileCosts } from './costs.ts';
import { desiredTallyEntry, tallyNotComputed, syncTally, type TallyRow, type TallyRows } from './tally.ts';
import { parityCheck } from './parity.ts';
import { trialBalance } from './reports.ts';

const U = 1;
const GO = '2027-01-01';
const T1 = new Date('2027-02-11T20:00:00Z'); // LA day 2027-02-11
const T2 = new Date('2027-02-20T20:00:00Z'); // LA day 2027-02-20

const d = (day: string) => new Date(`${day}T00:00:00Z`);
const mk = (o: Partial<OrderForBooks> & { id: number }): OrderForBooks => ({
  platform: 'Amazon', orderDate: d('2027-02-10'), cost: 100, shippingCost: 0, insuranceCost: 0, returnedCost: 0,
  salePrice: null, buyerId: null, cardId: null, cashbackAmount: 0, portalCashback: null, amexOfferDollars: null,
  bgPaidAmount: null, bfmrStatus: null, lost: false, cancelled: false, ignoredByRule: false, giftCards: [], returns: [], ...o,
});

const rec = (s: MemoryStore, orders: OrderForBooks[], now: Date) => reconcileOrders(s, U, orders, { goLive: GO, now });
const live = (s: MemoryStore) => s.entries.filter(e => e.source !== 'reversal' && !e.reversedAt);

test('orderDay: a timestamped order takes its Los Angeles day, a date-only one keeps its own', () => {
  const was = process.env.TZ;
  try {
    for (const tz of ['UTC', 'America/Los_Angeles', 'Asia/Tokyo']) {
      process.env.TZ = tz;
      assert.equal(orderDay({ orderDate: new Date('2027-01-01T04:00:00Z') }), '2026-12-31', tz);
      assert.equal(orderDay({ orderDate: new Date('2027-01-01T00:00:00Z') }), '2027-01-01', tz);
      assert.equal(orderDay({ orderDate: '2026-11-03' }), '2026-11-03', tz);
    }
  } finally { process.env.TZ = was; }
});

test('toCents: half-cent edges and negatives', () => {
  assert.equal(toCents(1.005), 101);
  assert.equal(toCents(0.005), 1);
  assert.equal(toCents(-0.005), -1);
  assert.equal(toCents(2.675), 268);
  assert.equal(toCents(19.99), 1999);
  assert.equal(toCents(-19.99), -1999);
  assert.equal(toCents(0), 0);
  assert.equal(toCents(0.004), 0);
});

test('postEntry rejects unbalanced and non-integer entries', async () => {
  const s = new MemoryStore();
  const base = { date: '2027-02-01', memo: 'x', source: 'manual' as const, sourceKey: 'm:1', contentHash: 'h' };
  await assert.rejects(postEntry(s, U, { ...base, lines: [{ account: 'inventory_goods', amountCents: 100 }, { account: 'card_unassigned', amountCents: -99 }] }), UnbalancedEntryError);
  await assert.rejects(postEntry(s, U, { ...base, lines: [{ account: 'inventory_goods', amountCents: 10.5 }, { account: 'card_unassigned', amountCents: -10.5 }] }), UnbalancedEntryError);
  assert.equal(s.entries.length, 0);
  await postEntry(s, U, { ...base, lines: [{ account: 'inventory_goods', amountCents: 100 }, { account: 'card_unassigned', amountCents: -100 }] });
  assert.equal(s.entries.length, 1);
});

test('new order posts a purchase; cashback edit re-posts; second run is a no-op', async () => {
  const s = new MemoryStore();
  let o = mk({ id: 1, cost: 100, shippingCost: 5, cardId: 7 });
  const r1 = await rec(s, [o], T1);
  assert.equal(r1.posted, 1);
  assert.equal(s.balance(U, 'inventory_goods'), 10500);
  assert.equal(s.balance(U, 'card:7'), -10500);
  const r2 = await rec(s, [o], T1);
  assert.deepEqual([r2.posted, r2.reversed], [0, 0]);

  o = mk({ id: 1, cost: 100, shippingCost: 5, cardId: 7, cashbackAmount: 5 });
  await rec(s, [o], T1);
  assert.equal(s.balance(U, 'cashback_card_recv'), 500);
  assert.equal(s.balance(U, 'inventory_goods'), 10000);
  o = mk({ id: 1, cost: 100, shippingCost: 5, cardId: 7, cashbackAmount: 8 });
  const r3 = await rec(s, [o], T1);
  assert.deepEqual([r3.posted, r3.reversed], [1, 0]); // a delta entry; the first one is never rewritten
  assert.equal(s.balance(U, 'cashback_card_recv'), 800);
  assert.equal(s.balance(U, 'inventory_goods'), 9700);
  assert.equal(trialBalance(await s.ledgerLines(U)).totalCents, 0);
});

test('sold order moves cashback to COGS and relieves inventory', async () => {
  const s = new MemoryStore();
  const base = { id: 2, cost: 100, cashbackAmount: 4, buyerId: 3, cardId: 1 };
  await rec(s, [mk(base)], T1);
  await rec(s, [mk({ ...base, salePrice: 130 })], T2);
  assert.equal(s.balance(U, 'inventory_goods'), 0);
  assert.equal(s.balance(U, 'sales_resell'), -13000);
  assert.equal(s.balance(U, 'cogs_goods'), 9600);
  assert.equal(s.balance(U, 'buyer:3'), 13000);
  const sale = live(s).find(e => e.sourceKey === 'order:2:sale')!;
  assert.equal(sale.date, '2027-02-20');
});

test('paid with shortfall goes to returns and allowances', async () => {
  const s = new MemoryStore();
  const o = mk({ id: 3, salePrice: 100, bgPaidAmount: 90, salePriceSynced: true, buyerId: 9 });
  await rec(s, [o], T1);
  assert.equal(s.balance(U, 'undeposited_payouts'), 9000);
  assert.equal(s.balance(U, 'returns_allowances'), 1000);
  assert.equal(s.balance(U, 'buyer:9'), 10000 - 9000 - 1000);
  // overpayment goes to other income
  const o2 = mk({ id: 4, salePrice: 100, bgPaidAmount: 105, salePriceSynced: true, buyerId: 9 });
  await rec(s, [o2], T1);
  assert.equal(s.balance(U, 'other_income'), -500);
});

test('partial return refunded at a different amount', async () => {
  const s = new MemoryStore();
  const o = mk({
    id: 5, cost: 200, salePrice: 180, returnedCost: 100, buyerId: 2, cardId: 4,
    returns: [{ id: 50, status: 'refunded', quantity: 1, refundAmount: 90 }],
  });
  await rec(s, [o], T1);
  const e = live(s).find(x => x.sourceKey === 'order:5:return:50')!;
  assert.equal(e.lines.reduce((a, l) => a + l.amountCents, 0), 0);
  assert.equal(s.balance(U, 'card:4'), -20000 + 9000);
  assert.equal(s.balance(U, 'exp_other'), 1000); // 100.00 basis - 90.00 refund, tagged known
  assert.equal(s.balance(U, 'cogs_goods'), 20000 - 10000);
});

test('a return takes its share of the card and portal cashback out of the books, as analytics does', async () => {
  const s = new MemoryStore();
  const sold = { cost: 200, cashbackAmount: 10, portalCashback: 4, cardId: 4, buyerId: 2 };
  const bought = [mk({ id: 90, ...sold, salePrice: 180 }), mk({ id: 91, ...sold })];
  await rec(s, bought, T1);
  const back = (id: number, amount: number) => [{ id, status: 'refunded', quantity: 1, refundAmount: amount }];
  const orders = [
    mk({ id: 90, ...sold, salePrice: 90, returnedCost: 100, returns: back(51, 100) }),
    mk({ id: 91, ...sold, salePrice: 0, returnedCost: 200, returns: back(52, 200) }),
  ];
  await rec(s, orders, T2);
  // Half of order 90's 10 + 4 stays, none of order 91's.
  assert.equal(s.balance(U, 'cashback_card_recv'), 500);
  assert.equal(s.balance(U, 'cashback_portal_recv'), 200);
  for (const row of parityCheck(orders, await s.ledgerLines(U), GO, T2)) assert.equal(row.status, 'match', JSON.stringify(row));
});

test('lost order writes off remaining inventory', async () => {
  const s = new MemoryStore();
  const o = mk({ id: 6, cost: 50, cashbackAmount: 5, lost: true });
  await rec(s, [o], T1);
  assert.equal(s.balance(U, 'inventory_loss'), 4500);
  assert.equal(s.balance(U, 'inventory_goods'), 0);
});

test('cancelled after sale reverses everything', async () => {
  const s = new MemoryStore();
  const o = mk({ id: 7, cost: 100, salePrice: 150, bgPaidAmount: 150, buyerId: 1, cardId: 1 });
  await rec(s, [o], T1);
  assert.ok(live(s).length >= 3);
  const r = await rec(s, [mk({ ...o, cancelled: true })], T2);
  assert.equal(live(s).length, 0);
  assert.ok(r.reversed >= 3);
  assert.equal(trialBalance(await s.ledgerLines(U)).rows.length, 0);
  assert.deepEqual(desiredOrderEntries(mk({ id: 8, cancelled: true }), { goLive: GO, now: T1, events: new Map() }), []);
});

test('a posting in a locked month is re-dated to the first open month', async () => {
  const s = new MemoryStore();
  s.lock(U, '2027-02');
  await rec(s, [mk({ id: 9, cost: 40 })], T1);
  const e = live(s)[0];
  assert.equal(e.date, '2027-03-01');
  assert.match(e.memo, /dated 2027-02-10/);
  // idempotent even though the entry date differs from the desired date
  const r = await rec(s, [mk({ id: 9, cost: 40 })], T1);
  assert.deepEqual([r.posted, r.reversed], [0, 0]);
});

test('giftCardsForBooks keeps the face value, so the submitted share is by value (two of four cards, $200 of $250 = 0.8)', () => {
  const row = (value: number, sent: boolean) => ({ value, ccSubmittedAt: sent ? d('2027-02-10') : null, ccPaymentStatus: null, ccPaymentDueAt: null });
  const cards = giftCardsForBooks([row(100, true), row(100, true), row(25, false), row(25, false)]);
  assert.deepEqual(cards.map(c => c.value), [100, 100, 25, 25]);
  assert.equal(submittedShare(cards), 0.8);
});

test('gift card order keeps its sale and payout when a new batch of cards is submitted and still Waiting', async () => {
  const s = new MemoryStore();
  type Card = NonNullable<OrderForBooks['giftCards']>[number];
  const card = (done: boolean): Card => ({
    value: 50, ccSubmittedAt: d('2027-02-10'), ccPaymentStatus: done ? 'Completed' : 'Waiting', ccPaymentDueAt: d(done ? '2027-02-11' : '2027-03-01'),
  });
  const unsent = (): Card => ({ value: 50, ccSubmittedAt: null, ccPaymentStatus: null, ccPaymentDueAt: null });
  const first: Card[] = [card(true), card(true), card(true), card(true), unsent(), unsent(), unsent(), unsent()];
  const base = { id: 20, platform: 'Gift Cards', cost: 400, salePrice: 400, buyerId: 3, cardId: 1 };
  await rec(s, [mk({ ...base, giftCards: first })], T1);
  const sale = live(s).find(e => e.sourceKey === 'order:20:sale')!;
  const paid = live(s).find(e => e.sourceKey === 'order:20:paid')!;
  assert.ok(sale && paid);
  const second: Card[] = [card(true), card(true), card(true), card(true), card(false), card(false), card(false), card(false)];
  await rec(s, [mk({ ...base, giftCards: second })], T2);
  // the payout is untouched (not reversed, not re-posted) and a sale is still posted
  assert.equal(live(s).find(e => e.sourceKey === 'order:20:paid')?.id, paid.id);
  assert.ok(live(s).some(e => e.sourceKey === 'order:20:sale'));
  assert.equal(s.balance(U, 'undeposited_payouts'), 40000);
  assert.equal(s.balance(U, 'sales_resell'), -40000);
  assert.equal(s.entries.filter(e => e.source === 'reversal' && e.sourceKey === 'order:20:paid').length, 0);
  // parity reads the stamped events too, so the order is judged sold, as the books post it
  const o2 = mk({ ...base, giftCards: second });
  const events = await s.eventDates([20]);
  assert.doesNotMatch(parityCheck([o2], await s.ledgerLines(U), GO, T2, events)[0].note, /not sold yet/);
  assert.match(parityCheck([o2], await s.ledgerLines(U), GO, T2)[0].note, /not sold yet/);
});

test('opening balances with mixed pre-go-live orders and a later sale', async () => {
  const s = new MemoryStore();
  const bank = s.addAccount(U, { code: '1000', name: 'Checking', type: 'asset', business: 'shared' });
  const unsold = mk({ id: 10, orderDate: d('2026-12-10'), cost: 200, cashbackAmount: 10, buyerId: 5, cardId: 2 });
  const soldUnpaid = mk({ id: 11, orderDate: d('2026-12-11'), cost: 100, salePrice: 150, buyerId: 5 });
  const paid = mk({ id: 12, orderDate: d('2026-12-12'), cost: 100, salePrice: 150, bgPaidAmount: 150, buyerId: 5 });
  const orders = [unsold, soldUnpaid, paid];
  const input = { ...EMPTY_OPENING, banks: [{ accountId: bank.id, cents: 500000 }], cards: [{ cardId: 2, cents: 10000 }] };
  const NOW0 = new Date('2026-12-31T20:00:00Z');
  const o1 = await reconcileOpening(s, U, orders, input, { goLive: GO, now: NOW0 });
  assert.equal(o1.errors.length, 0);
  assert.equal(s.balance(U, 'inventory_goods'), 19000);
  assert.equal(s.balance(U, 'buyer:5'), 15000);
  assert.equal(s.balance(U, 'opening_balance_equity'), -(500000 + 19000 + 15000 - 10000));
  await rec(s, orders, NOW0); // nothing post-go-live to post
  assert.equal(live(s).length, 1);
  // re-running opening replaces via reversal
  const o2 = await reconcileOpening(s, U, orders, { ...input, undepositedCents: 2500 }, { goLive: GO, now: NOW0 });
  assert.deepEqual([o2.posted, o2.reversed], [1, 1]);
  assert.equal(live(s).length, 1);
  assert.equal(s.balance(U, 'undeposited_payouts'), 2500);
  // later: the unsold order sells after go-live
  const later = [mk({ ...unsold, salePrice: 250 }), soldUnpaid, paid];
  await rec(s, later, new Date('2027-03-05T20:00:00Z'));
  assert.equal(s.balance(U, 'inventory_goods'), 0);
  assert.equal(s.balance(U, 'cogs_goods'), 19000);
  assert.equal(s.balance(U, 'sales_resell'), -25000);
  // sold-unpaid order is paid later: clears its receivable
  const paidLater = [later[0], mk({ ...soldUnpaid, bgPaidAmount: 150 }), paid];
  await rec(s, paidLater, new Date('2027-03-06T20:00:00Z'));
  assert.equal(s.balance(U, 'buyer:5'), 25000); // only the post-go-live sale is still unpaid
  assert.equal(trialBalance(await s.ledgerLines(U)).totalCents, 0);
});

test('cost entry at 60% business sends 40% to owner draws; void reverses', async () => {
  const s = new MemoryStore();
  const bank = s.addAccount(U, { code: '1000', name: 'Checking', type: 'asset', business: 'shared' });
  const c: CostForBooks = {
    id: 1, business: 'resell', date: '2027-02-02', amountCents: 10000, category: 'supplies', vendor: 'Example',
    purpose: 'Boxes', businessPct: 60, paidFromAccountId: bank.id, voidedAt: null,
  };
  await reconcileCosts(s, U, [c], T1, GO);
  assert.equal(s.balance(U, 'exp_supplies_postage'), 6000);
  assert.equal(s.balance(U, 'owner_draws'), 4000);
  assert.equal(s.balance(U, 'owner_draws') + s.balance(U, 'exp_supplies_postage'), 10000);
  const r = await reconcileCosts(s, U, [c], T1, GO);
  assert.deepEqual([r.posted, r.reversed], [0, 0]);
  await reconcileCosts(s, U, [{ ...c, voidedAt: T2 }], T2, GO);
  assert.equal(live(s).length, 0);
  assert.equal(s.balance(U, 'owner_draws'), 0);
});

const fx = JSON.parse(readFileSync(new URL('./fixtures/tally.json', import.meta.url), 'utf8'));
const tallyFetch = (data: typeof fx) => (async (url: string | URL | Request) => {
  const u = new URL(String(url));
  const body = u.pathname.endsWith('/months') ? data.index : data.months[u.searchParams.get('month')!];
  return { ok: true, status: 200, json: async () => body } as Response;
}) as typeof fetch;
const memRows = (): TallyRows & { rows: Map<string, TallyRow & { payload: string }> } => {
  const rows = new Map<string, TallyRow & { payload: string }>();
  return {
    rows,
    get: async (_u, m) => rows.get(m) ?? null,
    save: async (_u, r) => { rows.set(r.month, r); },
  };
};

test('tally consumer posts once, re-posts on change, skips non-final and pre-go-live', async () => {
  const s = new MemoryStore();
  const rows = memRows();
  const opts = { baseUrl: 'http://ledger.test', goLive: GO, now: T1, fetchFn: tallyFetch(fx) };
  const r1 = await syncTally(s, rows, U, opts);
  assert.ok(!('disabled' in r1));
  if ('disabled' in r1) return;
  assert.equal(r1.posted, 1);
  assert.equal(r1.skippedNonFinal, 1);
  assert.deepEqual([...rows.rows.keys()], ['2027-01']);
  assert.equal(s.balance(U, 'darkbloom_earnings'), -210000);
  assert.equal(s.balance(U, 'darkbloom_balance'), 210700 - 432 + 2500); // + card top-up, - API spend draw
  assert.equal(s.balance(U, 'darkbloom_equipment'), 30000); // capitalized hardware posts Dr equipment / Cr due_to_owner
  assert.equal(s.balance(U, 'other_income'), -700);        // income posts once, via other_income_cents
  assert.equal(s.balance(U, 'owner_draws'), 432);          // API spend is an owner draw, never an expense
  assert.equal(s.balance(U, 'owner_contributions'), -2500); // card top-up
  assert.equal(s.balance(U, 'utilities_payable'), -4500);   // metered power is owed to the utility
  assert.equal(s.balance(U, 'exp_utilities'), 7500);       // 4500 power column + 3000 internet; the metered_power entry is not posted again
  const r2 = await syncTally(s, rows, U, opts);
  assert.ok(!('disabled' in r2));
  if (!('disabled' in r2)) assert.deepEqual([r2.posted, r2.reversed, r2.unchanged], [0, 0, 1]);
  // the month changes: hash differs and earnings differ
  const changed = structuredClone(fx);
  changed.index.months[1].hash = 'h-2027-01-v2';
  changed.months['2027-01'].hash = 'h-2027-01-v2';
  changed.months['2027-01'].machines[1].earnings_cents = 95000;
  const r3 = await syncTally(s, rows, U, { ...opts, fetchFn: tallyFetch(changed) });
  if (!('disabled' in r3)) assert.deepEqual([r3.posted, r3.reversed], [1, 1]);
  assert.equal(s.balance(U, 'darkbloom_earnings'), -215000);
  assert.equal(live(s).length, 1);
  // disabled when no URL
  assert.deepEqual(await syncTally(s, rows, U, { ...opts, baseUrl: undefined }), { disabled: true });
  assert.equal(desiredTallyEntry(fx.months['2027-02']).length, 1); // pure fn ignores finality; syncTally gates it
  assert.equal(hashEntry(desiredTallyEntry(fx.months['2027-01'])[0]).length, 64);
});

test('tally account block (schema 2): draw -> Dr owner draws / Cr balance, contribution -> Dr balance / Cr owner contributions; old tallies post nothing', () => {
  const base = { month: '2027-03', final: true, hash: 'x', machines: [] as never[] };
  assert.deepEqual(desiredTallyEntry(base), []);
  assert.deepEqual(desiredTallyEntry({ ...base, account: { api_spend_draw_cents: 0, contribution_cents: null } }), []);
  const [e] = desiredTallyEntry({ ...base, account: { api_spend_draw_cents: 432, contribution_cents: 2500 } });
  const by = (a: string) => e.lines.filter(l => l.account === a).reduce((x, l) => x + l.amountCents, 0);
  assert.equal(by('owner_draws'), 432);
  assert.equal(by('owner_contributions'), -2500);
  assert.equal(by('darkbloom_balance'), 2500 - 432);
  assert.ok(e.lines.every(l => l.machineId == null)); // account level, not per machine
  assert.equal(e.lines.reduce((x, l) => x + l.amountCents, 0), 0);
  assert.equal(fx.months['2027-01'].schema_version, 2);
});

test('parity over fixtures equals calcStats for settled orders; unsold is timing', async () => {
  const s = new MemoryStore();
  const orders = [
    mk({ id: 21, cost: 100, shippingCost: 6, cashbackAmount: 3.33, portalCashback: 1.005, salePrice: 140, buyerId: 1, cardId: 1 }),
    mk({ id: 22, cost: 100, salePrice: 100, bgPaidAmount: 90, salePriceSynced: true, buyerId: 1 }),
    mk({ id: 23, cost: 200, salePrice: 180, returnedCost: 90, returns: [{ id: 1, status: 'refunded', quantity: 1, refundAmount: 90 }], buyerId: 1 }),
    mk({ id: 24, cost: 50, lost: true }),
    mk({ id: 25, cost: 70 }),
    mk({ id: 26, cost: 10, cancelled: true }),
  ];
  await rec(s, orders, T1);
  const rows = parityCheck(orders, await s.ledgerLines(U), GO, T1);
  const by = new Map(rows.map(r => [r.orderId, r]));
  for (const id of [21, 22, 23, 24]) assert.equal(by.get(id)!.status, 'match', `order ${id}: ${JSON.stringify(by.get(id))}`);
  assert.equal(by.get(25)!.status, 'timing');
  assert.equal(by.has(26), false);
  assert.equal(by.get(22)!.knownCents, 1000);
});

test('two overlapping runs on a changed order: one reversal, one new entry', async () => {
  const s = new MemoryStore();
  const o1 = mk({ id: 31, cost: 100, cardId: 7 });
  await rec(s, [o1], T1);
  const o2 = mk({ id: 31, cost: 120, cardId: 7 });
  const [a, b] = await Promise.all([rec(s, [o2], T1), rec(s, [o2], T1)]);
  assert.equal(a.errors.length + b.errors.length, 0);
  assert.equal(a.reversed + b.reversed, 1);
  assert.equal(a.posted + b.posted, 1);
  assert.equal(s.entries.filter(e => e.source === 'reversal').length, 1);
  assert.equal(live(s).length, 1);
  assert.equal(s.balance(U, 'inventory_goods'), 12000);
  assert.equal(trialBalance(await s.ledgerLines(U)).totalCents, 0);
});

test('reverseEntry aborts the transaction when the entry was already reversed', async () => {
  const s = new MemoryStore();
  await rec(s, [mk({ id: 32, cost: 10 })], T1);
  const e = live(s)[0];
  await s.markReversed(e.id, T1);                               // another run got there first
  await assert.rejects(reverseEntry(s, U, e, T2), AlreadyReversedError);
  assert.equal(s.entries.filter(x => x.source === 'reversal').length, 0);
});

test('exclusive() lock lives on globalThis so separate bundles share it', async () => {
  const order: string[] = [];
  const a = exclusive(1, async () => { order.push('a1'); await new Promise(r => setTimeout(r, 20)); order.push('a2'); });
  const b = exclusive(1, async () => { order.push('b'); });
  await Promise.all([a, b]);
  assert.deepEqual(order, ['a1', 'a2', 'b']);
  const sym = Symbol.for('resell-tracker.books.exclusive');
  assert.ok((globalThis as unknown as Record<symbol, unknown>)[sym] instanceof Map);
});

const noon = (day: string) => new Date(`${day}T20:00:00Z`);
const T3 = new Date('2027-04-15T20:00:00Z'); // LA day 2027-04-15, three months after go-live

test('enabling after go-live: pre-go-live sold orders post no sale, opening carries them as receivable', async () => {
  const s = new MemoryStore();
  const o = mk({ id: 40, orderDate: d('2026-11-20'), cost: 100, salePrice: 130, buyerId: 9 });
  const r = await rec(s, [o], T3);
  assert.equal(r.errors.length, 0);
  assert.equal(live(s).filter(e => e.sourceKey.startsWith('order:40:')).length, 0);
  assert.equal(s.inferredEvents.has('40|sold'), true);
  const op = await reconcileOpening(s, U, [o], EMPTY_OPENING, { goLive: GO, now: T3 });
  assert.equal(op.receivableCents, 13000);
  assert.equal(op.inventoryCents, 0);
  assert.equal((await rec(s, [o], T3)).posted, 0);
});

test('enabling after go-live: a sale with a real date posts on that date', async () => {
  const s = new MemoryStore();
  const o = mk({
    id: 41, platform: 'CardCenter', orderDate: d('2027-02-01'), cost: 100, salePrice: 100, buyerId: 9,
    giftCards: [{ ccSubmittedAt: noon('2027-02-20'), ccPaymentStatus: 'Completed', ccPaymentDueAt: noon('2027-03-05') }],
  });
  await rec(s, [o], T3);
  const sale = live(s).find(e => e.sourceKey === 'order:41:sale');
  assert.equal(sale?.date, '2027-02-20');
  assert.equal(live(s).find(e => e.sourceKey === 'order:41:paid')?.date, '2027-03-05');
});

test('a refund with refundedAt stamps that day, not the enable day', async () => {
  const s = new MemoryStore();
  const o = mk({ id: 42, cost: 100, cardId: 7, returnedCost: 40, returns: [{ id: 1, status: 'refunded', quantity: 1, refundAmount: 40, refundedAt: noon('2027-02-15') }] });
  await rec(s, [o], T3);
  assert.equal(live(s).find(e => e.sourceKey === 'order:42:return:1')?.date, '2027-02-15');
});

test('tally: real kinds, receipts post only deductible expenses, null columns are reported not computed', () => {
  const m = fx.months['2027-01'];
  const e = desiredTallyEntry(m)[0];
  const sum = (acct: string) => e.lines.filter((l: { account: string | number }) => l.account === acct).reduce((x: number, l: { amountCents: number }) => x + l.amountCents, 0);
  assert.equal(sum('other_income'), -700);
  assert.equal(sum('darkbloom_equipment'), 30000);
  assert.equal(sum('owner_draws'), 432); // the account block's API spend; no machine entry posts an owner draw
  assert.equal(e.lines.reduce((x: number, l: { amountCents: number }) => x + l.amountCents, 0), 0);
  const nc = tallyNotComputed(m);
  assert.ok(nc.some(x => x.machine === 'm4' && x.column === 'lease_cents'));
  assert.ok(!nc.some(x => x.column === 'earnings_cents'));
});

test('return shares follow returnedCostFor for mixed statuses and sum to returnedCost', () => {
  const returns = [
    { id: 1, status: 'refunded', quantity: 1, refundAmount: 90 },
    { id: 2, status: 'in_transit', quantity: 2, refundAmount: null },
    { id: 3, status: 'rejected', quantity: 1, refundAmount: null },
  ];
  const perUnit = 30; // 4 units, 90 refunded for one, so 30 each for the two in flight (cost 120 total)
  // returnedCostFor (lib/orderReturns.ts, not importable here: it pulls in prisma) gives 90 + 2*30 = 150
  const returnedCost = 90 + perUnit * 2;
  const shares = returnShares(mk({ id: 60, cost: 120, returnedCost, returns }));
  assert.equal(shares.get(1), 9000);
  assert.equal(shares.get(2), 6000);
  assert.equal(shares.has(3), false);
  assert.equal([...shares.values()].reduce((a, b) => a + b, 0), 15000);
});

test('uploads: type comes from magic bytes, not the client; unsafe files are refused', () => {
  const b = (...x: number[]) => Uint8Array.from(x);
  const pad = (a: Uint8Array, n = 16) => { const o = new Uint8Array(Math.max(n, a.length)); o.set(a); return o; };
  const ascii = (s: string) => Uint8Array.from([...s].map(c => c.charCodeAt(0)));
  assert.equal(sniffUpload(ascii('%PDF-1.7 x'))?.mime, 'application/pdf');
  assert.equal(sniffUpload(pad(b(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)))?.mime, 'image/png');
  assert.equal(sniffUpload(pad(b(0xff, 0xd8, 0xff, 0xe0)))?.mime, 'image/jpeg');
  assert.equal(sniffUpload(ascii('RIFF\0\0\0\0WEBPVP8 '))?.mime, 'image/webp');
  assert.equal(sniffUpload(ascii('\0\0\0\x18ftypheic\0\0\0\0'))?.mime, 'image/heic');
  assert.equal(sniffUpload(ascii('<html><script>alert(1)</script>')), null);       // html claiming to be an image
  assert.equal(sniffUpload(ascii('<svg xmlns="http://www.w3.org/2000/svg"/>')), null);
  assert.ok(uploadProblem(ascii('<html>')));
  assert.equal(uploadProblem(ascii('%PDF-1.4')), null);
  assert.ok(uploadProblem(new Uint8Array(MAX_UPLOAD_BYTES + 1)));
  const h = safeServeHeaders(null, 'a"b.html');
  assert.equal(h['Content-Type'], 'application/octet-stream');
  assert.match(h['Content-Disposition'], /^attachment;/);
  assert.equal(h['X-Content-Type-Options'], 'nosniff');
  assert.equal(h['Content-Security-Policy'], 'sandbox');
  assert.match(safeServeHeaders({ mime: 'image/png', ext: '.png' }, 'x.png')['Content-Disposition'], /^inline;/);
  assert.equal(safeServeHeaders({ mime: 'image/png', ext: '.png' }, 'x.png')['Content-Security-Policy'], 'sandbox');
  const pdf = safeServeHeaders({ mime: 'application/pdf', ext: '.pdf' }, 'r.pdf');   // Chrome's viewer refuses sandboxed PDFs
  assert.equal(pdf['Content-Security-Policy'], undefined);
  assert.equal(pdf['Content-Type'], 'application/pdf');
  assert.equal(pdf['X-Content-Type-Options'], 'nosniff');
  assert.match(uploadProblem(new Uint8Array(MAX_UPLOAD_BYTES + 1)) ?? '', /larger than 25 MB/);
});

const entry = (s: MemoryStore, key: string) => live(s).find(e => e.sourceKey === key);

test('cashback changes after the sale post as a delta dated when observed, Cr COGS; earlier entries are untouched', async () => {
  const s = new MemoryStore();
  const base = { id: 70, orderDate: d('2027-02-01'), cost: 100, cashbackAmount: 4, buyerId: 3, cardId: 1 };
  await rec(s, [mk(base)], T1);                                           // 02-11: cashback 4 known, unsold
  const cb0 = entry(s, 'order:70:cashback:0')!;
  assert.equal(cb0.date, '2027-02-01');
  await rec(s, [mk({ ...base, salePrice: 130 })], T1);                    // sold 02-11
  const sale = entry(s, 'order:70:sale')!;
  assert.equal(sale.date, '2027-02-11');
  assert.equal(s.balance(U, 'cogs_goods'), 9600);                         // 100 - 4 known before the sale
  const hashBefore = [cb0.contentHash, sale.contentHash];
  await rec(s, [mk({ ...base, cashbackAmount: 6, salePrice: 130 })], T2); // 02-20: cashback rises to 6
  const cb1 = entry(s, 'order:70:cashback:1')!;
  assert.equal(cb1.date, '2027-02-20');
  assert.equal(s.balance(U, 'cogs_goods'), 9400);                         // the +2 hits COGS now
  assert.equal(s.balance(U, 'inventory_goods'), 0);
  assert.deepEqual([entry(s, 'order:70:cashback:0')!.contentHash, entry(s, 'order:70:sale')!.contentHash], hashBefore);
  assert.equal(trialBalance(await s.ledgerLines(U)).totalCents, 0);
});

test('a return after the sale credits COGS at the refund date; before the sale it credits inventory', async () => {
  const s = new MemoryStore();
  const ret = { id: 1, status: 'refunded', quantity: 1, refundAmount: 30, refundedAt: noon('2027-02-15') };
  const base = { id: 71, orderDate: d('2027-02-01'), cost: 100, returnedCost: 30, buyerId: 3, cardId: 1, returns: [ret] };
  await rec(s, [mk(base)], T3);                                           // unsold at the refund date
  assert.equal(entry(s, 'order:71:return:1')!.date, '2027-02-15');
  assert.equal(s.balance(U, 'inventory_goods'), 7000);
  const s2 = new MemoryStore();
  const o2 = mk({ ...base, id: 72, returns: [{ ...ret, refundedAt: noon('2027-03-10') }], salePrice: 90, giftCards: [] });
  await rec(s2, [{ ...o2, salePrice: null, returns: [], returnedCost: 0 }], noon('2027-02-12'));
  await rec(s2, [{ ...o2, returns: [], returnedCost: 0 }], noon('2027-02-20')); // sold 02-20
  await rec(s2, [o2], noon('2027-03-12'));                                // refund observed 03-12 -> stamped 03-10
  const r = entry(s2, 'order:72:return:1')!;
  assert.equal(r.date, '2027-03-10');
  assert.equal(s2.balance(U, 'cogs_goods'), 7000);                        // 100 - 30 refund credited to COGS
  assert.equal(s2.balance(U, 'inventory_goods'), 0);
  assert.equal(trialBalance(await s2.ledgerLines(U)).totalCents, 0);
});

test('locked month: cashback delta lands in the first open month and the closed month is untouched', async () => {
  const s = new MemoryStore();
  const base = { id: 73, orderDate: d('2027-02-01'), cost: 100, cardId: 1 };
  await rec(s, [mk(base)], T1);
  const feb = (await s.ledgerLines(U)).length;
  s.locks.set(U, new Set(['2027-02']));
  await rec(s, [mk({ ...base, cashbackAmount: 5 })], T2);                 // observed 02-20, but Feb is closed
  const cb = entry(s, 'order:73:cashback:0')!;
  assert.ok(cb.date >= '2027-03-01', cb.date);
  assert.match(cb.memo, /month locked/);
  assert.equal(entry(s, 'order:73:purchase')!.date, '2027-02-01');
  assert.ok((await s.ledgerLines(U)).length > feb);
});

test('cashback change on a pre-go-live order posts a delta at the observed date; opening is not rewritten', async () => {
  const s = new MemoryStore();
  const base = { id: 74, orderDate: d('2026-12-05'), cost: 100, cashbackAmount: 4 };
  await rec(s, [mk(base)], T1);
  await reconcileOpening(s, U, [mk(base)], EMPTY_OPENING, { goLive: GO, now: T1 });
  assert.equal(s.balance(U, 'inventory_goods'), 9600);
  const openHash = entry(s, 'opening')!.contentHash;
  await rec(s, [mk({ ...base, cashbackAmount: 9 })], T2);
  const delta = entry(s, 'order:74:cashback:1')!;
  assert.equal(delta.date, '2027-02-20');
  assert.equal(s.balance(U, 'inventory_goods'), 9100);
  assert.equal(entry(s, 'opening')!.contentHash, openHash);
  assert.equal(live(s).filter(e => e.sourceKey === 'order:74:cashback:0').length, 0);
  assert.equal((await rec(s, [mk({ ...base, cashbackAmount: 9 })], T2)).posted, 0);
});

test('a deleted order is reversed on the deletion date, not inside the past period', async () => {
  const s = new MemoryStore();
  await rec(s, [mk({ id: 80, cost: 50, cardId: 1 })], T1);
  const p = s.entries.find(e => e.sourceKey === 'order:80:purchase')!;
  assert.equal(p.date, '2027-02-10');
  const r = await rec(s, [], T2);                                          // the order is gone
  assert.equal(r.reversed, 1);
  const rev = s.entries.find(e => e.source === 'reversal')!;
  assert.equal(rev.date, '2027-02-20');
  assert.equal(s.balance(U, 'inventory_goods'), 0);
});

test('bank account codes: throws when 1000-1099 is full instead of reusing 1099', () => {
  assert.equal(nextBankCode(new Set(['1000', '1001'])), '1002');
  const all = new Set(Array.from({ length: 100 }, (_, i) => String(1000 + i)));
  assert.throws(() => nextBankCode(all), /1000-1099/);
});

test('parity: sale posted on a later day than the order still matches; refund shortfall is listed as known', async () => {
  const s = new MemoryStore();
  const sold = mk({ id: 90, orderDate: d('2027-02-01'), cost: 100, salePrice: 130, buyerId: 1, cardId: 1 });
  const refunded = mk({
    id: 91, orderDate: d('2027-02-01'), cost: 100, salePrice: 120, returnedCost: 40, buyerId: 1, cardId: 1,
    returns: [{ id: 5, status: 'refunded', quantity: 1, refundAmount: 25, refundedAt: noon('2027-02-05') }],
  });
  await rec(s, [{ ...sold, salePrice: null }, { ...refunded, salePrice: null }], noon('2027-02-02'));
  await rec(s, [sold, refunded], noon('2027-03-09'));                     // both sold on 03-09, order dated 02-01
  assert.equal(entry(s, 'order:90:sale')!.date, '2027-03-09');
  const rows = parityCheck([sold, refunded], await s.ledgerLines(U), GO, noon('2027-03-09'));
  const by = new Map(rows.map(r => [r.orderId, r]));
  assert.equal(by.get(90)!.status, 'match');
  assert.equal(by.get(91)!.status, 'match');
  assert.ok(by.get(91)!.knownCents !== 0, 'refund shortfall (40 written off, 25 refunded) shows as known');
});

test('gift card: Waiting past ccPaymentDueAt counts as paid, before it does not', async () => {
  const gc = (due: string) => [{ ccSubmittedAt: noon('2027-02-10'), ccPaymentStatus: 'Waiting', ccPaymentDueAt: noon(due) }];
  const s = new MemoryStore();
  const o = mk({ id: 92, platform: 'CardCenter', cost: 100, salePrice: 100, buyerId: 2, giftCards: gc('2027-03-01') });
  await rec(s, [o], noon('2027-02-20'));                                   // still before the due date
  assert.equal(entry(s, 'order:92:sale'), undefined);
  assert.equal(entry(s, 'order:92:paid'), undefined);
  await rec(s, [o], noon('2027-03-05'));                                   // past it
  assert.equal(entry(s, 'order:92:sale')!.date, '2027-02-10');            // the real submitted date
  assert.equal(entry(s, 'order:92:paid')!.date, '2027-03-01');            // the real due date
});

test('gift card: Sent counts as paid before its due date, paid day clamped to today', async () => {
  const s = new MemoryStore();
  const o = mk({ id: 93, platform: 'CardCenter', cost: 100, salePrice: 100, buyerId: 2,
    giftCards: [{ ccSubmittedAt: noon('2027-02-10'), ccPaymentStatus: 'Sent', ccPaymentDueAt: noon('2027-03-01') }] });
  await rec(s, [o], noon('2027-02-26'));                                   // sent, deposit in, due date still ahead
  assert.equal(entry(s, 'order:93:sale')!.date, '2027-02-10');
  assert.equal(entry(s, 'order:93:paid')!.date, '2027-02-26');            // never a future day
});

test('cashback observed before go-live on a pre-go-live order: opening carries it, nothing posts before go-live', async () => {
  const s = new MemoryStore();
  const base = { id: 75, orderDate: d('2026-12-05'), cost: 100, cashbackAmount: 4 };
  const pre1 = new Date('2026-12-20T20:00:00Z');
  const pre2 = new Date('2026-12-28T20:00:00Z');
  await rec(s, [mk(base)], pre1);
  await rec(s, [mk({ ...base, cashbackAmount: 9 })], pre2);
  await reconcileOpening(s, U, [mk({ ...base, cashbackAmount: 9 })], EMPTY_OPENING, { goLive: GO, now: pre2 });
  for (const e of live(s)) if (e.sourceKey !== 'opening') assert.ok(e.date >= GO, `${e.sourceKey} dated ${e.date}`);
  assert.equal(s.balance(U, 'inventory_goods'), 9100);
  await rec(s, [mk({ ...base, cashbackAmount: 9 })], T1);
  assert.equal(s.balance(U, 'inventory_goods'), 9100);
  await rec(s, [mk({ ...base, cashbackAmount: 11 })], T2);
  assert.equal(entry(s, 'order:75:cashback:2')!.date, '2027-02-20');
  assert.equal(s.balance(U, 'inventory_goods'), 8900);
});

test('migrations: one live journal entry per (user, sourceKey) and one bank code per user, enforced by the database', async () => {
  const sqliteMod = 'node:sqlite'; // dynamic name: @types/node here predates node:sqlite
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { DatabaseSync } = (await import(sqliteMod)) as any;
  const { readdirSync } = await import('node:fs');
  const dir = new URL('../../prisma/migrations/', import.meta.url);
  const db = new DatabaseSync(':memory:');
  for (const m of readdirSync(dir).filter(x => /^\d+_/.test(x)).sort()) db.exec(readFileSync(new URL(`${m}/migration.sql`, dir), 'utf8'));
  const ins = db.prepare(`INSERT INTO JournalEntry (userId, date, memo, source, sourceKey, contentHash, reversedAt, createdAt) VALUES (1, '2027-02-01', 'm', ?, 'order:1:purchase', 'h', ?, 0)`);
  ins.run('order', null);
  assert.throws(() => ins.run('order', null), /UNIQUE/);
  ins.run('order', 1);          // a reversed one may repeat the key
  ins.run('reversal', null);    // reversal rows share the key of what they reverse
  ins.run('reversal', null);
  const acct = db.prepare(`INSERT INTO LedgerAccount (userId, code, name, type, business, systemKey, active, createdAt) VALUES (1, ?, 'b', 'asset', 'shared', ?, 1, 0)`);
  acct.run('1000', null);
  assert.throws(() => acct.run('1000', null), /UNIQUE/);
  acct.run('1000', 'something');
  db.close();
});

test('returns for the books are clamped to live lines like the rest of the app', async () => {
  const { clampedReturns } = await import('./returnLines.ts');
  const raw = [{ id: 1, status: 'refunded', quantity: 2, refundAmount: null, bfmrLinkId: 9, commitmentLinkId: null }];
  assert.deepEqual(clampedReturns(raw, [{ id: 9, quantity: 1 }], []).map(r => r.quantity), [1]);   // line cut from 3 to 1
  assert.deepEqual(clampedReturns(raw, [], []), []);                                               // line deleted: orphan return counts for nothing
  const plain = [{ id: 2, status: 'refunded', quantity: 1, refundAmount: 5, bfmrLinkId: null, commitmentLinkId: null }];
  assert.equal(clampedReturns(plain, [], []).length, 1);                                           // plain retail return keeps its synthetic line
});

test('opening bank ids: only the user\'s bank accounts qualify, not cards, buyers or chart accounts', async () => {
  const { bankAccountIds } = await import('./opening.ts');
  const ids = bankAccountIds([
    { id: 1, code: '1000', systemKey: null, creditCardId: null },
    { id: 2, code: '1400', systemKey: 'inventory_goods', creditCardId: null },
    { id: 3, code: '2100-5', systemKey: 'card:5', creditCardId: 5 },
    { id: 4, code: '1001', systemKey: null, creditCardId: null },
    { id: 5, code: '1050', systemKey: 'x', creditCardId: null },
  ]);
  assert.deepEqual([...ids].sort(), [1, 4]);
});

test('tally sync reports a failed ledger fetch instead of treating it as empty', async () => {
  const s = new MemoryStore();
  const rows = memRows();
  const base = { baseUrl: 'http://ledger.test', goLive: GO, now: T1 };
  const bad = (async () => ({ ok: false, status: 502, json: async () => ({}) } as Response)) as typeof fetch;
  const r1 = await syncTally(s, rows, U, { ...base, fetchFn: bad });
  assert.ok(!('disabled' in r1));
  if (!('disabled' in r1)) { assert.equal(r1.errors.length, 1); assert.match(r1.errors[0], /502/); assert.equal(r1.posted, 0); }
  // a month fetch failing is reported too, and nothing is saved for it
  const okIndex = (async (url: string | URL | Request) => String(url).includes('/months')
    ? ({ ok: true, status: 200, json: async () => fx.index } as Response)
    : ({ ok: false, status: 500, json: async () => ({}) } as Response)) as typeof fetch;
  const r2 = await syncTally(s, rows, U, { ...base, fetchFn: okIndex });
  if (!('disabled' in r2)) assert.ok(r2.errors.some(e => /2027-01.*500/.test(e)));
  assert.equal(rows.rows.size, 0);
  // a request that never answers is cut off
  const hang = ((_u: unknown, init?: RequestInit) => new Promise((_res, rej) => init?.signal?.addEventListener('abort', () => rej(new Error('timed out'))))) as unknown as typeof fetch;
  const r3 = await syncTally(s, rows, U, { ...base, fetchFn: hang, timeoutMs: 20 });
  if (!('disabled' in r3)) assert.match(r3.errors[0], /timed out/);
});

test('gift card order partly submitted: only the sold share moves to cost of goods', async () => {
  // Eight $50 cards for $320, four sent at $40 each and paid.
  const sent = { value: 50, ccSubmittedAt: noon('2027-02-12'), ccPaymentStatus: 'Completed', ccPaymentDueAt: noon('2027-02-20') };
  const unsent = { value: 50, ccSubmittedAt: null, ccPaymentStatus: null, ccPaymentDueAt: null };
  const s = new MemoryStore();
  const o = mk({ id: 95, platform: 'Costco', cost: 320, salePrice: 160, buyerId: 3, cardId: 7, giftCards: [sent, sent, sent, sent, unsent, unsent, unsent, unsent] });
  await rec(s, [o], noon('2027-02-25'));
  assert.equal(s.balance(U, 'cogs_giftcards'), 16000);
  assert.equal(s.balance(U, 'inventory_giftcards'), 16000, 'the four unsent cards stay in inventory');
  assert.equal(s.balance(U, 'sales_resell'), -16000);
  const row = parityCheck([o], await s.ledgerLines(U), GO, noon('2027-02-25'))[0];
  assert.equal(row.status, 'timing');
  assert.equal(row.diffCents, 0);
  // The rest are sent and paid later at the same price: the whole cost is now cost of goods.
  const all = mk({ ...o, salePrice: 320, giftCards: [sent, sent, sent, sent, sent, sent, sent, sent] });
  await rec(s, [all], noon('2027-03-01'));
  assert.equal(s.balance(U, 'cogs_giftcards'), 32000);
  assert.equal(s.balance(U, 'inventory_giftcards'), 0);
  assert.equal(parityCheck([all], await s.ledgerLines(U), GO, noon('2027-03-01'))[0].status, 'match');
});

const DEC = new Date('2026-12-31T20:00:00Z');
const old = (o: Partial<OrderForBooks> & { id: number }) => mk({ orderDate: d('2026-12-10'), buyerId: 5, ...o });

test('opening: an order marked paid by hand owes nothing, a $0 payout still owes, a paid claim settles', async () => {
  const s = new MemoryStore();
  const o = await reconcileOpening(s, U, [
    old({ id: 1, salePrice: 150, salePriceSynced: true }),
    old({ id: 2, salePrice: 160, bgPaidAmount: 0 }),
    old({ id: 3, salePrice: 170, bgClaimPaidAmount: 170, bgClaimPaidAt: '2026-12-17' }),
    old({ id: 4, platform: 'MGCP', cost: 500, salePrice: 450, salePriceSynced: true }),
  ], EMPTY_OPENING, { goLive: GO, now: DEC });
  assert.deepEqual([o.receivableCents, o.inventoryCents], [16000, 0]);
});

test('an order after go-live marked paid by hand posts its payout at the sale price', async () => {
  const s = new MemoryStore();
  await rec(s, [mk({ id: 5, salePrice: 150, salePriceSynced: true, buyerId: 5 })], T1);
  assert.equal(s.balance(U, 'undeposited_payouts'), 15000);
  assert.equal(s.balance(U, 'buyer:5'), 0);
});

test('opening: the unsent cards of a part-sold gift card order are stock, and sell when they are sent', async () => {
  const card = (sent: string, due: string) => ({ value: 50, ccSubmittedAt: noon(sent), ccPaymentStatus: 'Completed', ccPaymentDueAt: noon(due) });
  const early = card('2026-12-05', '2026-12-20'), late = card('2027-02-12', '2027-02-18');
  const unsent = { value: 50, ccSubmittedAt: null, ccPaymentStatus: null, ccPaymentDueAt: null };
  const s = new MemoryStore();
  const o = old({ id: 6, orderDate: d('2026-12-01'), platform: 'Costco', cost: 320, salePrice: 160, cardId: 7, giftCards: [early, early, early, early, unsent, unsent, unsent, unsent] });
  const open = await reconcileOpening(s, U, [o], EMPTY_OPENING, { goLive: GO, now: DEC });
  assert.deepEqual([open.receivableCents, open.inventoryCents], [0, 16000]);
  await rec(s, [o], T1);
  assert.equal(live(s).length, 1, 'nothing to post until the rest is sent');
  const part = { ...o, salePrice: 240, giftCards: [early, early, early, early, late, late, unsent, unsent] };
  await rec(s, [part], T2);
  assert.deepEqual(['inventory_giftcards', 'cogs_giftcards', 'sales_resell', 'undeposited_payouts', 'buyer:5'].map(a => s.balance(U, a)), [8000, 8000, -8000, 8000, 0]);
  const all = { ...o, salePrice: 320, giftCards: [early, early, early, early, late, late, late, late] };
  await rec(s, [all], T2);
  assert.deepEqual(['inventory_giftcards', 'cogs_giftcards', 'sales_resell', 'undeposited_payouts', 'buyer:5'].map(a => s.balance(U, a)), [0, 16000, -16000, 16000, 0]);
  // Saving the opening again later carries the same stock and does not owe the late cards.
  const again = await reconcileOpening(s, U, [all], EMPTY_OPENING, { goLive: GO, now: T2 });
  assert.deepEqual([again.receivableCents, again.inventoryCents], [0, 16000]);
});

test('opening: a part-sold order still unpaid at go-live is owed for the sent cards only, and the payout is not counted twice', async () => {
  const card = (sent: string, status: string) => ({ value: 50, ccSubmittedAt: noon(sent), ccPaymentStatus: status, ccPaymentDueAt: noon('2027-02-18') });
  const unsent = { value: 50, ccSubmittedAt: null, ccPaymentStatus: null, ccPaymentDueAt: null };
  const s = new MemoryStore();
  const o = old({ id: 7, orderDate: d('2026-12-01'), platform: 'Costco', cost: 160, salePrice: 80, cardId: 7, giftCards: [card('2026-12-05', 'Waiting'), card('2026-12-05', 'Waiting'), unsent, unsent] });
  s.events.set('7|sold', '2026-12-05');
  const open = await reconcileOpening(s, U, [o], EMPTY_OPENING, { goLive: GO, now: DEC });
  assert.deepEqual([open.receivableCents, open.inventoryCents], [8000, 8000]);
  const all = { ...o, salePrice: 160, giftCards: [card('2026-12-05', 'Completed'), card('2026-12-05', 'Completed'), card('2027-02-12', 'Completed'), card('2027-02-12', 'Completed')] };
  await rec(s, [all], T2);
  assert.deepEqual(['inventory_giftcards', 'sales_resell', 'undeposited_payouts', 'buyer:5'].map(a => s.balance(U, a)), [0, -8000, 16000, 0]);
});

test('refreshOpening: a 2026 order that arrives after the opening is saved is added once; a sale in the new year rewrites nothing', async () => {
  const s = new MemoryStore();
  const opts = { goLive: GO, now: T1 };
  const a = old({ id: 8 }), b = old({ id: 9, cost: 40 });
  assert.equal(await refreshOpening(s, U, [a], EMPTY_OPENING, opts), null, 'no opening saved: nothing to refresh');
  await reconcileOpening(s, U, [a], EMPTY_OPENING, { goLive: GO, now: DEC });
  const sold = { ...a, salePrice: 130 };
  await rec(s, [sold], T1);
  assert.equal(await refreshOpening(s, U, [sold], EMPTY_OPENING, opts), null);
  const lateSold = { ...b, salePrice: 60 };
  await rec(s, [sold, lateSold], T1);
  assert.equal(s.balance(U, 'cogs_goods'), 10000, 'the late order has no cost yet');
  assert.ok(await refreshOpening(s, U, [sold, lateSold], EMPTY_OPENING, opts));
  await rec(s, [sold, lateSold], T1);
  assert.deepEqual([s.balance(U, 'cogs_goods'), s.balance(U, 'inventory_goods')], [14000, 0]);
  assert.equal(await refreshOpening(s, U, [sold, lateSold], EMPTY_OPENING, opts), null);
});

test('Costco Cash (memberReward) is not posted or netted; a reward-only change stamps nothing', async () => {
  const s = new MemoryStore();
  const base = { id: 300, platform: 'Costco', cost: 100, cashbackAmount: 4, buyerId: 3, cardId: 1 };
  await rec(s, [mk({ ...base, memberReward: 2 })], T1);
  assert.equal(s.balance(U, 'member_reward_recv'), 0);
  assert.equal(s.balance(U, 'cashback_card_recv'), 400);
  assert.equal(s.balance(U, 'inventory_goods'), 9600); // cost less cashback only, reward not netted
  const before = live(s).length;
  const r = await rec(s, [mk({ ...base, memberReward: 5 })], T2);
  assert.equal(r.posted + r.reversed, 0);
  assert.equal(live(s).length, before);
  // a reward-only order has nothing to stamp
  assert.equal(nextCashbackStamp(mk({ id: 301, cashbackAmount: 0, memberReward: 3 }), new Map(), { goLive: GO, now: T1 }), null);
  // new stamps never carry a fifth field
  const st = nextCashbackStamp(mk({ id: 302, cashbackAmount: 4, memberReward: 3 }), new Map(), { goLive: GO, now: T1 })!;
  assert.equal(st.event, 'cb:0:400:0:0');
});

test('old cb stamps with a fifth (mr) field still parse and the reward is ignored', () => {
  const ev = new Map([['cb:0:400:0:0:200', '2026-12-31'], ['cb:1:400:0:0:500', '2027-02-11']]);
  assert.deepEqual(cashbackObs(ev).map(x => [x.seq, x.cb, x.pc, x.ax]), [[0, 400, 0, 0], [1, 400, 0, 0]]);
  const o = mk({ id: 303, platform: 'Costco', cashbackAmount: 4, memberReward: 5 });
  assert.equal(nextCashbackStamp(o, ev, { goLive: GO, now: T1 }), null);
  const e = desiredOrderEntries(o, { goLive: GO, now: T2, events: ev, openingInv: undefined } as never);
  assert.equal(e.some(x => x.lines.some(l => l.account === 'member_reward_recv')), false);
  assert.equal(e.filter(x => x.sourceKey.includes(':cashback:')).length, 1); // seq 1 is all-zero, so no entry
});

test('a BG claim paid before go-live posts nothing, like a payout from then', async () => {
  const s = new MemoryStore();
  await rec(s, [mk({ id: 32, bgClaimPaidAmount: 40, bgClaimPaidAt: '2026-12-07' })], T2);
  assert.equal(live(s).filter(e => e.sourceKey === 'order:32:claim').length, 0);
  assert.equal(s.balance(U, 'other_income'), 0);
});

test('a paid BG claim settles the sale once, beside a partial normal payout, and a re-run adds nothing', async () => {
  const s = new MemoryStore();
  const claim = { bgClaimPaidAmount: 40, bgClaimPaidAt: '2027-02-15' };
  await rec(s, [mk({ id: 30, salePrice: 100, buyerId: 4, bgPaidAmount: 25, ...claim })], T2);
  const c = live(s).filter(e => e.sourceKey === 'order:30:claim');
  assert.equal(c.length, 1);
  assert.equal(c[0].date, '2027-02-15');
  assert.equal(s.balance(U, 'other_income'), 0); // the claim pays the sale, it is not extra income
  assert.equal(s.balance(U, 'returns_allowances'), 3500); // 100 sold - 25 paid - 40 claim
  assert.equal(s.balance(U, 'buyer:4'), 0);
  assert.equal(s.balance(U, 'undeposited_payouts'), 2500 + 4000); // normal 25 + claim 40
  const n = s.entries.length;
  await rec(s, [mk({ id: 30, salePrice: 100, buyerId: 4, bgPaidAmount: 25, ...claim })], T2);
  assert.equal(s.entries.length, n);
  // claim only, no sale price: still just the claim line
  const s2 = new MemoryStore();
  await rec(s2, [mk({ id: 31, ...claim })], T2);
  assert.equal(s2.balance(U, 'other_income'), -4000);
  assert.equal(s2.balance(U, 'undeposited_payouts'), 4000);
  // sold, never paid out, claim for the full sale: the claim is the payout
  const s3 = new MemoryStore();
  await rec(s3, [mk({ id: 33, salePrice: 398, buyerId: 4, bgClaimPaidAmount: 398, bgClaimPaidAt: '2027-02-15' })], T2);
  assert.equal(s3.balance(U, 'buyer:4'), 0);
  assert.equal(s3.balance(U, 'other_income'), 0);
  assert.equal(s3.balance(U, 'returns_allowances'), 0);
  assert.equal(s3.balance(U, 'undeposited_payouts'), 39800);
});
