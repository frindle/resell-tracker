import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  planAmazonVisit, addVisits, pickAuto, pickClick, completeStage, parseState, pauseAuto, resumeAuto,
  markRead, settleAutoRun, dropWaitingTrack, autoWillLook, reopenOverdue, reopenOrders, OVERDUE_REVISIT_MS, OVERDUE_WINDOW_MS, overdueSince, failBackoffMs,
  pickPayments, pickPaymentOrder, tiedOrderIds, openChargeOrders, PAYMENT_ORDER_GAP_MS, PAYMENT_ORDER_RETRY_MS, paymentsPlanPayload, PAYMENTS_EVERY_MS, PAYMENTS_PLAN, PAYMENTS_URL, PAYMENTS_PAYLOAD_MARK,
  AUTO_MAX_ORDERS_PER_RUN, EMAIL_DELAY_MIN_MS, EMAIL_DELAY_MAX_MS, RECENT_VISIT_MS, CLICK_MAX_ORDERS, emptyState,
  AUTO_FAST_RUNS, AUTO_SLOW_AFTER_MS, AUTO_SLOW_RETRY_MS, FAIL_BACKOFF_MS, FAIL_QUICK_RETRIES, FAIL_SLOW_RETRY_MS, CLICK_RECENT_READ_MS,
  visitHasNoJob, closeNoJobEntries, type VisitRow, type VisitState,
} from './amazonVisitPlan.ts';
import { safeAmazonOrderLink } from './amazonOrderLink.ts';
import { amazonOrderLink } from './emailParse.ts';

const full: VisitRow = { cardId: 1, shippingAddress: 'Pat Example, 1 Main St, Springfield, ST 00000', cost: 10, itemDescription: 'Thing', trackingNumbers: null, cancelled: false };
const T0 = new Date('2026-01-10T12:00:00Z');
const N = (i: number) => `111-0000000-${String(i).padStart(7, '0')}`;
const mid = () => 0.5;

test('plan: ordered email with everything present queues nothing', () => {
  assert.deepEqual(planAmazonVisit('ordered', full).stages, []);
});
test('plan: missing card/address/cost/item queues the detail page only', () => {
  assert.deepEqual(planAmazonVisit('ordered', { ...full, cardId: null }).stages, ['detail']);
  assert.deepEqual(planAmazonVisit('ordered', { ...full, shippingAddress: '' }).reasons, ['address']);
  assert.deepEqual(planAmazonVisit('ordered', { ...full, cost: 0 }).reasons, ['cost']);
  assert.deepEqual(planAmazonVisit('ordered', { ...full, itemDescription: 'amazon.com' }).reasons, ['item']);
});
test('plan: a shipped email with no tracking queues detail + track', () => {
  assert.deepEqual(planAmazonVisit('shipped', full).stages, ['detail', 'track']);
  assert.deepEqual(planAmazonVisit('shipped', { ...full, trackingNumbers: '1Z999' }).stages, []);
});
test('plan: an ORDER email never asks for tracking', () => {
  assert.deepEqual(planAmazonVisit('ordered', { ...full, trackingNumbers: null }).stages, []);
});
test('plan: delivered and cancelled emails and orders need no visit', () => {
  assert.deepEqual(planAmazonVisit('delivered', { ...full, cardId: null }).stages, []);
  assert.deepEqual(planAmazonVisit('cancelled', { ...full, cardId: null }).stages, []);
  assert.deepEqual(planAmazonVisit('shipped', { ...full, cancelled: true }).stages, []);
  assert.deepEqual(planAmazonVisit('shipped', { ...full, delivered: true }).stages, []);
});
test('plan: the judge hook can override; null keeps the rule', () => {
  assert.deepEqual(planAmazonVisit('shipped', full, () => ({ stages: ['detail'], reasons: ['x'] })).stages, ['detail']);
  assert.deepEqual(planAmazonVisit('shipped', full, () => null).stages, ['detail', 'track']);
});

test('addVisits: random delay of 5 to 25 minutes, no repeat of a pending or finished stage', () => {
  let s = addVisits(emptyState(), [{ order: N(1), stages: ['detail'] }], T0, () => 0);
  assert.equal(new Date(s.entries[0].dueAt).getTime() - T0.getTime(), EMAIL_DELAY_MIN_MS);
  s = addVisits(emptyState(), [{ order: N(1), stages: ['detail'] }], T0, () => 1);
  assert.equal(new Date(s.entries[0].dueAt).getTime() - T0.getTime(), EMAIL_DELAY_MAX_MS);
  s = addVisits(s, [{ order: N(1), stages: ['detail'] }], T0, mid);
  assert.equal(s.entries.length, 1); assert.deepEqual(s.entries[0].stages, ['detail']);
  s = completeStage(s, N(1), ['detail']);
  s = addVisits(s, [{ order: N(1), stages: ['detail'] }], T0, mid);
  assert.deepEqual(s.entries[0].stages, []);
  s = addVisits(s, [{ order: N(1), stages: ['detail', 'track'] }], T0, mid);
  assert.deepEqual(s.entries[0].stages, ['track']);
});
test('addVisits: bad order numbers are ignored; first stored link kept', () => {
  const s = addVisits(emptyState(), [{ order: 'nope', stages: ['detail'] }, { order: N(2), url: 'https://www.amazon.com/x', stages: ['detail'] }], T0, mid);
  assert.equal(s.entries.length, 1);
  const s2 = addVisits(s, [{ order: N(2), url: 'https://www.amazon.com/y', stages: ['track'] }], T0, mid);
  assert.equal(s2.entries[0].url, 'https://www.amazon.com/x');
});

const later = (ms: number) => new Date(T0.getTime() + ms);
function stateWith(n: number, stages: ('detail' | 'track')[] = ['detail']): VisitState {
  return addVisits(emptyState(), Array.from({ length: n }, (_, i) => ({ order: N(i + 1), stages })), T0, () => 0);
}

test('pickAuto: nothing before the delay, a few orders after, no order twice in a row', () => {
  const s = stateWith(8);
  assert.equal(pickAuto(s, later(60_000), mid).visits.length, 0);
  const a = pickAuto(s, later(EMAIL_DELAY_MIN_MS + 1), mid);
  assert.equal(a.visits.length, AUTO_MAX_ORDERS_PER_RUN);
  const b = pickAuto(a.state, later(EMAIL_DELAY_MIN_MS + 2), mid);
  assert.equal(b.visits.length, AUTO_MAX_ORDERS_PER_RUN);
  const seen = new Set([...a.visits, ...b.visits].map(v => v.orderNumber));
  assert.equal(seen.size, 2 * AUTO_MAX_ORDERS_PER_RUN);
});
const FIRST = EMAIL_DELAY_MIN_MS + 1;
test('settle: a run that read nothing puts the order back in line after a short wait', () => {
  const a = pickAuto(stateWith(1), later(FIRST), mid);
  assert.equal(a.visits.length, 1);
  // Not settled yet: the order counts as visited, so nothing for now.
  assert.equal(pickAuto(a.state, later(FIRST + 60_000), mid).visits.length, 0);
  const s1 = settleAutoRun(a.state, [N(1)], later(FIRST), later(FIRST + 120_000));
  assert.equal(s1.entries[0].fails, 1);
  assert.equal(s1.entries[0].lastVisitAt, undefined);
  assert.equal(pickAuto(s1, later(FIRST + 120_000 + FAIL_BACKOFF_MS - 1000), mid).visits.length, 0);
  const b = pickAuto(s1, later(FIRST + 120_000 + FAIL_BACKOFF_MS), mid);
  assert.deepEqual(b.visits.map(v => v.orderNumber), [N(1)]);
  // A second failure waits twice as long.
  const t2 = FIRST + 120_000 + FAIL_BACKOFF_MS;
  const s2 = settleAutoRun(b.state, [N(1)], later(t2), later(t2 + 60_000));
  assert.equal(s2.entries[0].fails, 2);
  assert.equal(pickAuto(s2, later(t2 + 60_000 + FAIL_BACKOFF_MS), mid).visits.length, 0);
  assert.equal(pickAuto(s2, later(t2 + 60_000 + 2 * FAIL_BACKOFF_MS), mid).visits.length, 1);
});
test('settle: after the quick retries one try a day, and the order is never dropped', () => {
  assert.equal(failBackoffMs(1), FAIL_BACKOFF_MS);
  assert.equal(failBackoffMs(FAIL_QUICK_RETRIES), FAIL_QUICK_RETRIES * FAIL_BACKOFF_MS);
  assert.equal(failBackoffMs(FAIL_QUICK_RETRIES + 1), FAIL_SLOW_RETRY_MS);
  let s = stateWith(1);
  let t = FIRST;
  const at: number[] = [];
  // Ten days of hourly checks, every run reading nothing.
  for (let i = 0; i < 240; i++) {
    const r = pickAuto(s, later(t), mid);
    if (r.visits.length) { at.push(t); s = settleAutoRun(r.state, [N(1)], later(t), later(t + 1000)); } else s = r.state;
    t += 3_600_000;
  }
  assert.ok(at.length > AUTO_FAST_RUNS);
  // Past the fast runs: at most one try a day, and still trying on the last day.
  for (let i = AUTO_FAST_RUNS; i < at.length; i++) assert.ok(at[i] - at[i - 1] >= AUTO_SLOW_RETRY_MS);
  assert.ok(t - at[at.length - 1] <= AUTO_SLOW_RETRY_MS + 3_600_000);
});
test('settle: a run that never reached its orders gives them their try back', () => {
  const a = pickAuto(stateWith(1), later(FIRST), mid);
  assert.equal(a.state.entries[0].autoRuns, 1);
  const s = settleAutoRun(a.state, [N(1)], later(FIRST), later(FIRST + 60_000), true);
  assert.equal(s.entries[0].autoRuns, 0);
  assert.equal(s.entries[0].fails ?? 0, 0);
  assert.equal(pickAuto(s, later(FIRST + 60_000 + FAIL_BACKOFF_MS - 1000), mid).visits.length, 0);
  assert.equal(pickAuto(s, later(FIRST + 60_000 + FAIL_BACKOFF_MS), mid).visits.length, 1);
  // Any number of such runs never uses the order's tries up.
  let st = stateWith(1), t = FIRST;
  for (let i = 0; i < 3 * AUTO_FAST_RUNS; i++) {
    const r = pickAuto(st, later(t), mid);
    assert.equal(r.visits.length, 1);
    st = settleAutoRun(r.state, [N(1)], later(t), later(t + 1000), true);
    t += 86_400_000 + FAIL_BACKOFF_MS;   // next day, so the page budget is not what stops it
    st = addVisits(st, [], later(t));
    st.entries[0].queuedAt = later(t).toISOString();
  }
});
test('settle: a page that arrives after its run was settled as unread stops the quick retry', () => {
  const a = pickAuto(stateWith(1, ['detail', 'track']), later(FIRST), mid);
  const settled = settleAutoRun(a.state, [N(1)], later(FIRST), later(FIRST + 31_000));
  const late = markRead(completeStage(settled, N(1), ['detail']), N(1), later(FIRST + 33_000));
  assert.equal(late.entries[0].fails, 0);
  assert.equal(pickAuto(late, later(FIRST + 33_000 + FAIL_BACKOFF_MS), mid).visits.length, 0);
  assert.equal(pickAuto(late, later(FIRST + 33_000 + RECENT_VISIT_MS), mid).visits.length, 1);
});
test('addVisits: a new email for an order forgets the earlier read', () => {
  const read = markRead(stateWith(1, ['detail']), N(1), later(1000));
  // Read with only details left (compare mode): no automatic visit.
  assert.equal(pickAuto(read, later(FIRST + RECENT_VISIT_MS), mid).visits.length, 0);
  const again = addVisits(read, [{ order: N(1), stages: ['track'] }], later(FIRST + RECENT_VISIT_MS));
  assert.equal(again.entries[0].lastReadAt, undefined);
});
test('settle: an order whose page was read since the run was queued is left alone', () => {
  const a = pickAuto(stateWith(2, ['detail', 'track']), later(FIRST), mid);
  const read = markRead(completeStage(a.state, N(1), ['detail']), N(1), later(FIRST + 30_000));
  const s = settleAutoRun(read, [N(1), N(2)], later(FIRST), later(FIRST + 60_000));
  const e1 = s.entries.find(e => e.order === N(1))!, e2 = s.entries.find(e => e.order === N(2))!;
  assert.equal(e1.fails, 0);
  assert.equal(e1.lastVisitAt, later(FIRST + 30_000).toISOString());
  assert.equal(e2.fails, 1);
  // Nothing to settle gives the same state back.
  assert.equal(settleAutoRun(s, [N(3)], later(FIRST), later(FIRST + 60_000)), s);
});
test('pickAuto: read but still no tracking gets another look every 6 hours, then once a day, never dropped', () => {
  let s = stateWith(1, ['detail', 'track']);
  let t = FIRST;
  for (let runs = 1; runs <= AUTO_FAST_RUNS + 3; runs++) {
    const r = pickAuto(s, later(t), mid);
    assert.equal(r.visits.length, 1);
    if (runs > 1) assert.deepEqual(r.visits[0].stages, ['track']);
    s = markRead(completeStage(r.state, N(1), ['detail']), N(1), later(t + 30_000));
    assert.equal(pickAuto(s, later(t + RECENT_VISIT_MS - 60_000), mid).visits.length, 0);
    // After the fast runs the next look waits a day instead of 6 hours.
    assert.equal(pickAuto(s, later(t + RECENT_VISIT_MS + 60_000), mid).visits.length, runs >= AUTO_FAST_RUNS ? 0 : 1);
    t += RECENT_VISIT_MS + 24 * 3_600_000;
    s = { ...s, entries: s.entries.map(e => ({ ...e, queuedAt: later(t).toISOString() })) }; // under the slow-down age
  }
});
test('pickAuto: a read order with only details left (compare mode) is not visited again', () => {
  const a = pickAuto(stateWith(1), later(FIRST), mid);
  const s = markRead(a.state, N(1), later(FIRST + 30_000));
  assert.equal(pickAuto(s, later(FIRST + RECENT_VISIT_MS + 60_000), mid).visits.length, 0);
});
test('pickAuto: a week after the last email it slows to one look a day, never stops; a new email starts over', () => {
  const s = stateWith(1, ['detail']);
  const old = AUTO_SLOW_AFTER_MS + 60_000;
  const r1 = pickAuto(s, later(old), mid);
  assert.equal(r1.visits.length, 1);
  const s1 = settleAutoRun(r1.state, [N(1)], later(old), later(old + 1000));
  assert.equal(pickAuto(s1, later(old + RECENT_VISIT_MS + 60_000), mid).visits.length, 0);
  assert.equal(pickAuto(s1, later(old + AUTO_SLOW_RETRY_MS + 60_000), mid).visits.length, 1);
  const done = completeStage(markRead(pickAuto(s, later(FIRST), mid).state, N(1), later(FIRST)), N(1), ['detail']);
  const again = addVisits(done, [{ order: N(1), stages: ['track'] }], later(old), () => 0);
  assert.equal(again.entries[0].autoRuns, 0);
  const r = pickAuto(again, later(old + EMAIL_DELAY_MIN_MS), mid);
  assert.deepEqual(r.visits.map(v => v.stages), [['track']]);
});
test('pickAuto: orders saved by the earlier version (tried once, never read) are tried again', () => {
  const old: VisitState = { entries: [
    { order: N(1), stages: ['detail', 'track'], done: [], autoTried: ['detail', 'track'], queuedAt: T0.toISOString(), dueAt: T0.toISOString(), lastVisitAt: T0.toISOString() },
    { order: N(2), stages: ['detail'], done: [], autoTried: ['detail'], queuedAt: T0.toISOString(), dueAt: T0.toISOString(), lastVisitAt: T0.toISOString() },
    { order: N(3), stages: ['detail'], done: [], autoTried: [], queuedAt: T0.toISOString(), dueAt: later(RECENT_VISIT_MS + 1).toISOString() },
  ] };
  assert.equal(pickAuto(old, later(RECENT_VISIT_MS - 1), mid).visits.length, 0);
  const r = pickAuto(old, later(RECENT_VISIT_MS + 1), mid);
  assert.equal(r.visits.length, 3);
  // The never-tried order is first in line (before the shuffle): it has the fewest runs.
  assert.deepEqual(r.state.entries.map(e => e.autoRuns), [2, 2, 1]);
});
test('pickAuto: no daily page cap, every due order gets its run', () => {
  let s = stateWith(40, ['detail', 'track']);
  let total = 0;
  let t = EMAIL_DELAY_MIN_MS + 1;
  for (let i = 0; i < 20; i++) { const r = pickAuto(s, later(t), mid); s = r.state; total += r.visits.length; t += 1000; }
  assert.equal(total, 40);
});
test('pickAuto: paused until resumed', () => {
  const s = pauseAuto(stateWith(2), T0);
  assert.equal(pickAuto(s, later(EMAIL_DELAY_MAX_MS + 1), mid).visits.length, 0);
  assert.equal(pickAuto(resumeAuto(s), later(EMAIL_DELAY_MAX_MS + 1), mid).visits.length, 2);
});

test('pickClick: a capped random subset, ignores the email delay, untried orders first', () => {
  const s = stateWith(15);
  const a = pickClick(s, T0, CLICK_MAX_ORDERS, mid);
  assert.equal(a.visits.length, CLICK_MAX_ORDERS);
  // Nothing was read: a second click takes the 5 not yet tried, then tries 5 of the others again.
  const b = pickClick(a.state, later(1000), CLICK_MAX_ORDERS, mid);
  assert.equal(b.visits.length, CLICK_MAX_ORDERS);
  const first = new Set(a.visits.map(v => v.orderNumber));
  assert.deepEqual(b.visits.slice(0, 5).filter(v => first.has(v.orderNumber)), []);
});
test('pickClick: an order read in the last half hour is left out; a recent visit that read nothing is not', () => {
  const a = pickClick(stateWith(3), T0, CLICK_MAX_ORDERS, mid);
  const s = markRead(a.state, N(1), later(1000));
  assert.deepEqual(pickClick(s, later(2000), CLICK_MAX_ORDERS, mid).visits.map(v => v.orderNumber).sort(), [N(2), N(3)]);
  assert.equal(pickClick(s, later(1000 + CLICK_RECENT_READ_MS), CLICK_MAX_ORDERS, mid).visits.length, 3);
  // An automatic run that read nothing does not hide its orders from a click.
  const auto = pickAuto(stateWith(3), later(EMAIL_DELAY_MIN_MS + 1), mid);
  assert.equal(pickClick(auto.state, later(EMAIL_DELAY_MIN_MS + 5000), CLICK_MAX_ORDERS, mid).visits.length, 3);
});
test('pickClick: finished orders are not offered', () => {
  const s = completeStage(stateWith(1), N(1), ['detail']);
  assert.equal(pickClick(s, T0, 10, mid).visits.length, 0);
});

test('reopenOrders: a click queues a finished order again, but not one read in the last half hour', () => {
  const o = N(1);
  const read = markRead(completeStage(addVisits(emptyState(), [{ order: o, stages: ['detail', 'track'] }], T0, mid), o, ['detail', 'track']), o, T0);
  assert.equal(pickClick(read, later(CLICK_RECENT_READ_MS + 1000), 10, mid).visits.length, 0);
  assert.equal(reopenOrders(read, [o], ['detail', 'track'], CLICK_RECENT_READ_MS, later(CLICK_RECENT_READ_MS - 1000), mid), read);
  const again = reopenOrders(read, [o], ['detail', 'track'], CLICK_RECENT_READ_MS, later(CLICK_RECENT_READ_MS + 1000), mid);
  assert.deepEqual(again.entries[0].stages, ['detail', 'track']);
  assert.deepEqual(pickClick(again, later(CLICK_RECENT_READ_MS + 2000), 10, mid).visits.map(v => v.stages), [['detail', 'track']]);
  // An order with no entry yet gets one.
  assert.deepEqual(reopenOrders(read, [N(2)], ['detail'], CLICK_RECENT_READ_MS, T0, mid).entries.map(e => e.stages), [[], ['detail']]);
});
test('parseState: junk gives an empty state', () => {
  assert.deepEqual(parseState('not json').entries, []);
  assert.deepEqual(parseState(null).entries, []);
});

test('safeAmazonOrderLink: https amazon.com order-details only, host normalised', () => {
  const ok = 'https://www.amazon.com/gp/your-account/order-details?ie=UTF8&orderID=111-0000000-0000001';
  assert.equal(safeAmazonOrderLink(ok), 'https://www.amazon.com/gp/your-account/order-details?orderID=111-0000000-0000001');
  assert.equal(safeAmazonOrderLink('https://smile.amazon.com/your-orders/order-details?orderID=111-0000000-0000001'), 'https://www.amazon.com/your-orders/order-details?orderID=111-0000000-0000001');
  for (const bad of [
    'http://www.amazon.com/gp/your-account/order-details?orderID=111-0000000-0000001',
    'https://www.amazon.com.evil.example/gp/your-account/order-details?orderID=111-0000000-0000001',
    'https://evil.example/gp/your-account/order-details?orderID=111-0000000-0000001&x=amazon.com',
    'https://notamazon.com/gp/your-account/order-details?orderID=111-0000000-0000001',
    'https://user:pw@www.amazon.com/gp/your-account/order-details?orderID=111-0000000-0000001',
    'https://www.amazon.com/gp/r.html?U=https://x&orderID=111-0000000-0000001',
    'https://www.amazon.com/gp/your-account/order-details?orderID=abc',
    'javascript:alert(1)', '', null,
  ]) assert.equal(safeAmazonOrderLink(bad), null, String(bad));
});
test('amazonOrderLink: only the email\'s own order, only a safe link', () => {
  const body = 'View: https://www.amazon.com/gp/your-account/order-details?orderID=111-0000000-0000001&ref=x\nother https://evil.example/order-details?orderID=111-0000000-0000001';
  assert.match(amazonOrderLink(body, '111-0000000-0000001'), /^https:\/\/www\.amazon\.com\/gp\/your-account\/order-details\?orderID=/);
  assert.equal(amazonOrderLink(body, '111-0000000-0000002'), '');
  assert.equal(amazonOrderLink('https://evil.example/order-details?orderID=111-0000000-0000001', '111-0000000-0000001'), '');
});

test('overdue: an order past its expected date gets its detail page again, at most once per 12h', () => {
  const o = N(1);
  const once = reopenOverdue(emptyState(), [o], T0, mid);
  assert.deepEqual(once.entries[0].stages, ['detail', 'track']);
  // A tracking number already known: only the order page is left to read.
  assert.deepEqual(closeNoJobEntries(once, new Map([[o.replace(/\D/g, ''), { ...full, trackingNumbers: '1Z999' }]])).entries[0].stages, ['detail']);
  // Read and finished, then 13h later it is reopened; 1h later it is not.
  const read = markRead(completeStage(once, o, ['detail', 'track']), o, T0);
  assert.equal(reopenOverdue(read, [o], new Date(T0.getTime() + 3_600_000), mid), read);
  const later = reopenOverdue(read, [o], new Date(T0.getTime() + OVERDUE_REVISIT_MS + 3_600_000), mid);
  assert.deepEqual(later.entries[0].stages, ['detail', 'track']);
});

test('waiting for the shipping email: an order read once is left alone until the email comes', () => {
  const o = N(1);
  const day = 86_400_000;
  const row = (shippedAt: Date | null, end: Date | null) => new Map([[o.replace(/\D/g, ''), { shippedAt, expectedDeliveryEnd: end }]]);
  const ahead = new Date(T0.getTime() + 5 * day);
  const queued = addVisits(emptyState(), [{ order: o, stages: ['detail', 'track'] }], T0, mid);
  // Never read yet: the first look still happens.
  assert.equal(dropWaitingTrack(queued, row(null, ahead), T0), queued);

  const read = markRead(completeStage(queued, o, ['detail']), o, T0);
  assert.equal(autoWillLook(read.entries[0]), true);
  const waiting = dropWaitingTrack(read, row(null, ahead), T0);
  assert.equal(autoWillLook(waiting.entries[0]), false);
  // The shipping email opens the tracking page again.
  assert.deepEqual(addVisits(waiting, [{ order: o, stages: ['track'] }], new Date(T0.getTime() + day), mid).entries[0].stages, ['track']);

  // Shipped with the number still missing, or no date to fall back on: keeps looking.
  assert.equal(dropWaitingTrack(read, row(T0, ahead), T0), read);
  assert.equal(dropWaitingTrack(read, row(null, null), T0), read);
  // Past its date the twice-a-day look takes over, shipped or not.
  assert.deepEqual(dropWaitingTrack(read, row(T0, ahead), new Date(T0.getTime() + 6 * day)).entries[0].stages, []);
});

test('overdue: an order whose expected date is older than the window is outside the query bound', () => {
  const end = (daysAgo: number) => new Date(T0.getTime() - daysAgo * 86_400_000);
  assert.ok(end(5) >= overdueSince(T0));
  assert.ok(end(OVERDUE_WINDOW_MS / 86_400_000 + 1) < overdueSince(T0));
});

test('payments plan run: once a day, never while paused', () => {
  const s0 = emptyState();
  const a = pickPayments(s0, T0);
  assert.equal(a.due, true);
  assert.equal(a.state.paymentsAt, T0.toISOString());
  // Not again within the day, due again after it.
  assert.equal(pickPayments(a.state, new Date(T0.getTime() + PAYMENTS_EVERY_MS - 1)).due, false);
  assert.equal(pickPayments(a.state, new Date(T0.getTime() + PAYMENTS_EVERY_MS)).due, true);
  // A block page paused the automatic runs.
  assert.equal(pickPayments({ ...s0, pausedAt: T0.toISOString() }, T0).due, false);
  // The payload is the plan with its fixed page.
  assert.deepEqual(JSON.parse(paymentsPlanPayload()), { plan: PAYMENTS_PLAN, inputs: { pageUrl: PAYMENTS_URL } });
  assert.ok(paymentsPlanPayload().includes(PAYMENTS_PAYLOAD_MARK));
});

test('one order\'s payments page: tied orders one an hour, each again only after a week, never while paused', () => {
  const A = '111-0000000-0000001', B = '111-0000000-0000002';
  const at = (d: number) => new Date(T0.getTime() + d);
  const a = pickPaymentOrder(emptyState(), ['not an order number', A, B], T0);
  assert.equal(a.order, A);
  assert.deepEqual(a.state.paymentOrders, { [A]: T0.toISOString() });
  assert.equal(pickPaymentOrder(a.state, [A, B], at(PAYMENT_ORDER_GAP_MS - 1)).order, null);
  const b = pickPaymentOrder(a.state, [A, B], at(PAYMENT_ORDER_GAP_MS));
  assert.equal(b.order, B);
  assert.deepEqual(Object.keys(b.state.paymentOrders!), [A, B]);
  assert.deepEqual(pickPaymentOrder(b.state, [A, B], at(PAYMENT_ORDER_RETRY_MS - 1)), { order: null, state: b.state });
  assert.equal(pickPaymentOrder(b.state, [A, B], at(PAYMENT_ORDER_RETRY_MS)).order, A);
  assert.equal(pickPaymentOrder({ ...emptyState(), pausedAt: T0.toISOString() }, [A], T0).order, null);
  assert.equal(JSON.parse(paymentsPlanPayload(A)).inputs.pageUrl, `${PAYMENTS_URL}?transactionTag=${A}`);
  assert.ok(paymentsPlanPayload(A).includes(PAYMENTS_PAYLOAD_MARK));
});

test('tied orders: only order suggestions that name more than one, each once', () => {
  const s = (o: object) => JSON.stringify(o);
  assert.deepEqual(tiedOrderIds([
    s({ kind: 'order', orderIds: [1, 2] }), s({ kind: 'order', orderIds: [2, 3], late: true }), s({ kind: 'order', orderIds: [4] }),
    s({ kind: 'transfer', orderIds: [5, 6] }), s({ kind: 'order' }), 'null', 'not json', null,
  ]), [1, 2, 3]);
});

test('open charges: an order of the same amount is looked up however late it was charged, up to 90 days', () => {
  const o = (id: number, day: string, cost: number) => ({ id, orderDate: new Date(`${day}T12:00:00Z`), cost });
  const ids = (postedDate: string) => openChargeOrders([{ postedDate, amountCents: -12345 }],
    [o(1, '2026-11-01', 123.45), o(2, '2026-11-20', 123.45), o(3, '2026-11-20', 123.46), o(4, '2026-08-01', 123.45), o(5, '2026-12-20', 123.45)]).map(x => x.id);
  assert.deepEqual(ids('2026-12-05'), [1, 2]);
  assert.deepEqual(openChargeOrders([], [o(1, '2026-11-01', 123.45)]), []);
});

const egift: VisitRow = { ...full, shippingAddress: null, itemDescription: 'Example eGift Card' };
test('a digital gift card order is not asked to fill an address or tracking', () => {
  assert.deepEqual(planAmazonVisit('ordered', egift).stages, []);
  assert.deepEqual(planAmazonVisit('shipped', egift).stages, []);
  assert.deepEqual(planAmazonVisit('ordered', { ...egift, cost: 0 }).reasons, ['cost']);
  assert.deepEqual(planAmazonVisit('ordered', { ...egift, cardId: null }).reasons, ['card']);
  // a digital order with tracking is still digital
  assert.deepEqual(planAmazonVisit('shipped', { ...egift, trackingNumbers: '1Z999' }).stages, []);
});
test('a physical gift card (no eGift in the item) not yet scraped still gets its visit', () => {
  const phys: VisitRow = { ...full, shippingAddress: null, itemDescription: 'Example Visa Gift Card' };
  assert.deepEqual(planAmazonVisit('shipped', phys).stages, ['detail', 'track']);
  assert.deepEqual(planAmazonVisit('ordered', phys).reasons, ['address']);
  assert.equal(visitHasNoJob(phys), false);
});
test('a finished order is never planned, and has no job whatever queued it', () => {
  assert.deepEqual(planAmazonVisit('ordered', { ...full, cardId: null, finished: true }).stages, []);
  assert.equal(visitHasNoJob({ ...full, cardId: null, finished: true }), true);
  assert.equal(visitHasNoJob(egift), true);
  assert.equal(visitHasNoJob({ ...egift, cost: 0 }), false);
  assert.equal(visitHasNoJob({ ...full, shippingAddress: null }), false);
  assert.equal(visitHasNoJob({ ...full, cancelled: true }), true);
});

test('closeNoJobEntries: a reopened entry of a finished or digital order is closed, a real gap stays open', () => {
  const entry = (order: string) => ({ order, stages: ['detail' as const], done: [], autoTried: [], queuedAt: T0.toISOString(), dueAt: T0.toISOString() });
  const state = { entries: [entry(N(1)), entry(N(2)), entry(N(3)), entry(N(4)), entry(N(5))] };
  const key = (i: number) => N(i).replace(/\D/g, '');
  const rows = new Map<string, VisitRow>([
    [key(1), { ...full, cardId: null, finished: true }],
    [key(2), egift],
    [key(3), { ...egift, trackingNumbers: '1Z999' }],
    [key(4), { ...full, cardId: null }],
    // order 5 is gone
  ]);
  const left = closeNoJobEntries(state, rows).entries.map(e => e.stages.length);
  assert.deepEqual(left, [0, 0, 0, 1, 0]);
  // the Sync-click path: reopenOverdue re-queues the finished order, the same refresh closes it again
  const reopened = reopenOverdue(closeNoJobEntries(state, rows), [N(1)], new Date(T0.getTime() + OVERDUE_REVISIT_MS * 2), mid);
  assert.equal(reopened.entries[0].stages.length, 1);
  assert.equal(closeNoJobEntries(reopened, rows).entries[0].stages.length, 0);
});
