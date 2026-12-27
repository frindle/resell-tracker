import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyDismissals } from './books/bank/audit.ts';
import {
  paidFindings, receivedFindings, commitmentFindings, trackingFindings, statusFindings, unitLinks, groupFindings, planGroupPush, mergeTold, forgettable, toldKey, trackingHeld, rejectedCount, parseBgStamp,
  type CheckOrder, type CheckBfmr, type CheckCommitment, type GroupChecksInput,
} from './groupChecks.ts';

const NOW = new Date('2026-12-04T12:00:00Z');
const order = (id: number, o: Partial<CheckOrder> = {}): CheckOrder => ({ id, cancelled: false, locked: false, paid: false, trackingSubmittedToBg: false, hasTracking: true, hasReturn: false, ...o });
const bfmr = (id: number, o: Partial<CheckBfmr> = {}): CheckBfmr => ({ id, status: 'processed', qty: 3, raw: { qty_received: 3 }, submittedQty: 3, links: [{ orderId: 1, quantity: 3 }], ...o });
const cm = (id: number, o: Partial<CheckCommitment> = {}): CheckCommitment => ({
  id, commitmentId: `CM-${id}`, dealTitle: 'Test Widget', count: 4, fulfilled: 4, status: 'FULFILLED', expiryDay: new Date('2026-11-01T00:00:00Z'), raw: {}, links: [{ orderId: 1, quantity: 4 }], ...o,
});
const input = (o: Partial<GroupChecksInput> = {}): GroupChecksInput => ({ orders: [order(1)], bfmr: [], commitments: [], paid: [], now: NOW, ...o });

// 1. paid check
test('paid mismatch becomes a problem with both numbers and the order', () => {
  const [f] = paidFindings([{ orderId: 7, trackerCents: 10000, groupCents: 12500, diffCents: 2500, payments: [{ group: 'bfmr', paidDay: '2026-11-20', cents: 12500 }] }]);
  assert.equal(f.severity, 'problem');
  assert.deepEqual(f.orderIds, [7]);
  assert.match(f.reason, /\$100\.00 paid/);
  assert.match(f.reason, /\$125\.00/);
  assert.match(f.reason, /2026-11-20/);
  assert.equal(f.actions.at(-1)?.dismiss, true);
});
test('paid mismatch with the tracker unpaid says so; the dismissal fingerprint follows the numbers', () => {
  const a = paidFindings([{ orderId: 7, trackerCents: null, groupCents: 500, diffCents: 500, payments: [{ group: 'bg', paidDay: '2026-11-20', cents: 500 }] }])[0];
  const b = paidFindings([{ orderId: 7, trackerCents: null, groupCents: 600, diffCents: 600, payments: [{ group: 'bg', paidDay: '2026-11-20', cents: 600 }] }])[0];
  assert.match(a.reason, /unpaid/);
  assert.equal(a.key, b.key);
  assert.notEqual(a.fingerprint, b.fingerprint);
});

// 2. BFMR received
test('processed with fewer received than shipped is flagged with both numbers', () => {
  const [f] = receivedFindings(input({ bfmr: [bfmr(10, { raw: { qty_received: 2 } })] }));
  assert.equal(f.severity, 'problem');
  assert.match(f.reason, /counted 2 of 3 shipped/);
  assert.deepEqual(f.orderIds, [1]);
});
test('everything received and nothing rejected is quiet', () => {
  assert.deepEqual(receivedFindings(input({ bfmr: [bfmr(10)] })), []);
});
test('a package still being counted (pkg received) is not short yet', () => {
  assert.deepEqual(receivedFindings(input({ bfmr: [bfmr(10, { status: 'pkg received', raw: { qty_received: 1 } })] })), []);
});
test('rejected items flag even when the count matches; an open return on every order quiets it', () => {
  const raw = { qty_received: 3, issue_with_item: { accepted_items: 2, rejected_items: [{ name: 'x' }] } };
  const [f] = receivedFindings(input({ bfmr: [bfmr(10, { raw })] }));
  assert.match(f.reason, /1 item rejected/);
  assert.deepEqual(receivedFindings(input({ orders: [order(1, { hasReturn: true })], bfmr: [bfmr(10, { raw })] })), []);
});
test('shipped uses the submitted shipments, else the linked units, capped at the reservation qty', () => {
  const lessShipped = receivedFindings(input({ bfmr: [bfmr(10, { submittedQty: 2, raw: { qty_received: 2 } })] }));
  assert.deepEqual(lessShipped, []);
  const noShipments = receivedFindings(input({ bfmr: [bfmr(10, { submittedQty: 0, raw: { qty_received: 1 } })] }));
  assert.match(noShipments[0].reason, /1 of 3 shipped/);
});
test('a cancelled order or reservation is not checked', () => {
  assert.deepEqual(receivedFindings(input({ orders: [order(1, { cancelled: true })], bfmr: [bfmr(10, { raw: { qty_received: 0 } })] })), []);
  assert.deepEqual(receivedFindings(input({ bfmr: [bfmr(10, { status: 'cancelled', raw: { qty_received: 0 } })] })), []);
});
test('rejectedCount reads a list or a number', () => {
  assert.equal(rejectedCount({ issue_with_item: { rejected_items: [1, 2] } }), 2);
  assert.equal(rejectedCount({ issue_with_item: { rejected_items: '3' } }), 3);
  assert.equal(rejectedCount({ issue_with_item: {} }), 0);
  assert.equal(rejectedCount(null), 0);
});

// 3. commitments
test('fulfilled below shipped on a closed commitment with unpaid orders is a problem', () => {
  const [f] = commitmentFindings(input({ commitments: [cm(1, { fulfilled: 2, status: 'EXPIRED' })] }));
  assert.equal(f.severity, 'problem');
  assert.match(f.reason, /counts 2 of 4 fulfilled, we shipped 4/);
  assert.match(f.reason, /4 units on unpaid orders/);
});
test('the same shortfall on paid orders is a check', () => {
  const [f] = commitmentFindings(input({ orders: [order(1, { paid: true })], commitments: [cm(1, { fulfilled: 3, status: 'FULFILLED' })] }));
  assert.equal(f.severity, 'check');
});
test('a voided commitment with unpaid linked orders is a problem even when nothing shipped', () => {
  const [f] = commitmentFindings(input({ orders: [order(1, { hasTracking: false })], commitments: [cm(1, { fulfilled: 0, status: 'VOIDED' })] }));
  assert.equal(f.code, 'commitment_closed_unpaid');
  assert.equal(f.severity, 'problem');
});
test('fully fulfilled and an open commitment inside its day are quiet', () => {
  assert.deepEqual(commitmentFindings(input({ commitments: [cm(1)] })), []);
  assert.deepEqual(commitmentFindings(input({ commitments: [cm(1, { status: 'ACTIVE', fulfilled: 0, expiryDay: new Date('2026-12-30T00:00:00Z') })] })), []);
});
test('an open commitment well past its day with units short is a check', () => {
  const [f] = commitmentFindings(input({ commitments: [cm(1, { status: 'ACTIVE', fulfilled: 1 })] }));
  assert.equal(f.severity, 'check');
});
test('shipped counts only units on orders with tracking, never more than the committed count', () => {
  const r = commitmentFindings(input({ orders: [order(1, { hasTracking: false })], commitments: [cm(1, { fulfilled: 0, status: 'FULFILLED', links: [{ orderId: 1, quantity: 4 }] })] }));
  assert.deepEqual(r, []);
});

// 4. tracking link
const trk = (o: Partial<CheckCommitment['raw'] & object> = {}) => ({ tracking_linked_required: true, tracking_link_state: 'PENDING', tracking_link_expiry_date: '12-20-2026, 23:59:59', ...o });
test('tracking required and expired is a problem', () => {
  const [f] = trackingFindings(input({ commitments: [cm(1, { status: 'ACTIVE', fulfilled: 1, raw: trk({ tracking_link_state: 'EXPIRED', tracking_link_expiry_date: '12-01-2026, 23:59:59' }) })] }));
  assert.equal(f.severity, 'problem');
  assert.match(f.reason, /state EXPIRED/);
  assert.match(f.reason, /passed/);
  assert.match(f.reason, /1 of 4 fulfilled/);
});
test('tracking required, not linked and the deadline within two days is a problem', () => {
  const [f] = trackingFindings(input({ commitments: [cm(1, { status: 'ACTIVE', fulfilled: 0, raw: trk({ tracking_link_expiry_date: '12-05-2026, 23:59:59' }) })] }));
  assert.equal(f.severity, 'problem');
});
test('tracking required, far deadline: quiet unless our tracking is waiting to be sent', () => {
  assert.deepEqual(trackingFindings(input({ orders: [order(1, { trackingSubmittedToBg: true })], commitments: [cm(1, { status: 'ACTIVE', fulfilled: 0, raw: trk() })] })), []);
  const [f] = trackingFindings(input({ commitments: [cm(1, { status: 'ACTIVE', fulfilled: 0, raw: trk() })] }));
  assert.equal(f.severity, 'check');
  assert.match(f.reason, /1 linked order with tracking not submitted/);
});
test('tracking not required, or already linked, or the commitment done, is quiet', () => {
  const base = { status: 'ACTIVE', fulfilled: 0 };
  assert.deepEqual(trackingFindings(input({ commitments: [cm(1, { ...base, raw: trk({ tracking_linked_required: false, tracking_link_state: 'NOT_REQUIRED' }) })] })), []);
  assert.deepEqual(trackingFindings(input({ commitments: [cm(1, { ...base, raw: trk({ tracking_link_state: 'LINKED', tracking_link_expiry_date: '12-05-2026, 23:59:59' }) })] })), []);
  assert.deepEqual(trackingFindings(input({ commitments: [cm(1, { status: 'FULFILLED', raw: trk({ tracking_link_state: 'EXPIRED' }) })] })), []);
});
test('parseBgStamp reads BG date strings', () => {
  assert.equal(parseBgStamp('12-05-2026, 23:59:59')?.toISOString(), '2026-12-05T23:59:59.000Z');
  assert.equal(parseBgStamp('12-05-2026')?.toISOString(), '2026-12-05T00:00:00.000Z');
  assert.equal(parseBgStamp(null), null);
  assert.equal(parseBgStamp('soon'), null);
});

// 5. BFMR status against the order
test('every BFMR line cancelled on an order not marked cancelled is a check', () => {
  const [f] = statusFindings(input({ bfmr: [bfmr(10, { status: 'cancelled' })] }));
  assert.equal(f.code, 'bfmr_cancelled');
  assert.match(f.reason, /3 units/);
});
test('one live line left on the order means it is not cancelled', () => {
  assert.deepEqual(statusFindings(input({ bfmr: [bfmr(10, { status: 'cancelled' }), bfmr(11, { status: 'shipped' })] })), []);
});
test('a returned reservation on an order the group paid in full is not flagged', () => {
  const b = [bfmr(12, { status: 'returned', qty: 2, links: [{ orderId: 1, quantity: 2 }] }), bfmr(8, { status: 'paid', qty: 1, links: [{ orderId: 1, quantity: 1 }] })];
  assert.deepEqual(statusFindings(input({ orders: [order(1, { bgPaidAmount: 573, bgExpectedPayout: 573 })], bfmr: b })), []);
  assert.equal(statusFindings(input({ orders: [order(1, { bgPaidAmount: 300, bgExpectedPayout: 573 })], bfmr: b }))[0].code, 'bfmr_returned');
});

test('returned or set aside without a return on the order is flagged; with one it is not', () => {
  const [f] = statusFindings(input({ bfmr: [bfmr(10, { status: 'set_aside' })] }));
  assert.equal(f.code, 'bfmr_returned');
  assert.match(f.reason, /set aside/);
  assert.deepEqual(statusFindings(input({ orders: [order(1, { hasReturn: true })], bfmr: [bfmr(10, { status: 'returned' })] })), []);
});
test('an order already cancelled is never flagged', () => {
  assert.deepEqual(statusFindings(input({ orders: [order(1, { cancelled: true })], bfmr: [bfmr(10, { status: 'cancelled' })] })), []);
});

// all together + the push note
test('groupFindings puts problems first and keeps keys unique', () => {
  const all = groupFindings(input({
    bfmr: [bfmr(10, { status: 'returned' }), bfmr(11, { raw: { qty_received: 1 }, links: [{ orderId: 1, quantity: 3 }] })],
    paid: [{ orderId: 1, trackerCents: 1, groupCents: 2, diffCents: 1, payments: [{ group: 'bg', paidDay: '2026-11-01', cents: 2 }] }],
  }));
  assert.equal(all[0].severity, 'problem');
  assert.equal(new Set(all.map(f => f.key)).size, all.length);
  assert.ok(all.every(f => (f.kind as string) === 'group_check'));
});
test('the push note tells each finding once and again only when its figures change', () => {
  const fs = paidFindings([{ orderId: 7, trackerCents: 100, groupCents: 200, diffCents: 100, payments: [{ group: 'bg', paidDay: '2026-11-01', cents: 200 }] }]);
  const first = planGroupPush(fs, new Set());
  assert.match(first.text!, /1 group check needs a look\n#7: /);
  assert.equal(planGroupPush(fs, new Set(first.keys)).text, null);
  const changed = paidFindings([{ orderId: 7, trackerCents: 100, groupCents: 300, diffCents: 200, payments: [{ group: 'bg', paidDay: '2026-11-01', cents: 300 }] }]);
  assert.ok(planGroupPush(changed, new Set(first.keys)).text);
});
test('the push note lists at most five and counts the rest', () => {
  const many = Array.from({ length: 8 }, (_, i) => paidFindings([{ orderId: i + 1, trackerCents: 1, groupCents: 2, diffCents: 1, payments: [{ group: 'bg', paidDay: '2026-11-01', cents: 2 }] }])[0]);
  const p = planGroupPush(many, new Set());
  assert.match(p.text!, /8 group checks need a look/);
  assert.match(p.text!, /and 3 more/);
  assert.equal(p.keys.length, 8);
});

// fix round: escalation, expired-but-complete, status changes
test('a check that becomes a problem is a new finding: new fingerprint, pushed once even if the check was dismissed or told', () => {
  const at = (now: string) => trackingFindings(input({ now: new Date(now), commitments: [cm(1, { status: 'ACTIVE', fulfilled: 0, raw: trk({ tracking_link_expiry_date: '12-20-2026, 23:59:59' }) })] }))[0];
  const far = at('2026-12-04T12:00:00Z');
  const near = at('2026-12-19T12:00:00Z');
  assert.equal(far.severity, 'check');
  assert.equal(near.severity, 'problem');
  assert.equal(far.key, near.key);
  assert.notEqual(far.fingerprint, near.fingerprint);
  const told = new Set(planGroupPush([far], new Set()).keys);
  assert.ok(planGroupPush([near], told).text, 'the escalation is pushed although the check was told');
  assert.equal(planGroupPush([near], new Set([...told, ...planGroupPush([near], told).keys])).text, null, 'and only once');
});
test('an expired commitment that counted every shipped unit, orders awaiting normal payment, is quiet; a voided one is not', () => {
  assert.deepEqual(commitmentFindings(input({ commitments: [cm(1, { fulfilled: 4, status: 'EXPIRED' })] })), []);
  const [v] = commitmentFindings(input({ commitments: [cm(1, { fulfilled: 4, status: 'VOIDED' })] }));
  assert.equal(v.code, 'commitment_closed_unpaid');
});
test('a status change that leaves what is wrong the same keeps the fingerprint (dismissed stays dismissed, no second push)', () => {
  const a = receivedFindings(input({ bfmr: [bfmr(10, { status: 'processed', raw: { qty_received: 2 } })] }))[0];
  const b = receivedFindings(input({ bfmr: [bfmr(10, { status: 'paid', raw: { qty_received: 2 } })] }))[0];
  assert.equal(a.fingerprint, b.fingerprint);
  assert.equal(planGroupPush([b], new Set(planGroupPush([a], new Set()).keys)).text, null);
  const x = commitmentFindings(input({ commitments: [cm(1, { fulfilled: 2, status: 'EXPIRED' })] }))[0];
  const y = commitmentFindings(input({ commitments: [cm(1, { fulfilled: 2, status: 'FULFILLED' })] }))[0];
  assert.equal(x.fingerprint, y.fingerprint);
});

// fix round 2: one rule, key = code + ref, push/return only when worse
const push = (fs: Parameters<typeof planGroupPush>[0], told: string[]) => { const p = planGroupPush(fs, new Set(told)); return { text: p.text, told: mergeTold(told, p.keys) }; };
test('an expired commitment 2 units short, 2 orders paid one at a time: exactly 1 push', () => {
  const links = [{ orderId: 1, quantity: 1 }, { orderId: 2, quantity: 1 }, { orderId: 3, quantity: 2 }];
  const at = (p1: boolean, p2: boolean) => commitmentFindings(input({
    orders: [order(1, { paid: p1 }), order(2, { paid: p2 }), order(3, { paid: true })],
    commitments: [cm(1, { count: 4, fulfilled: 2, status: 'EXPIRED', links })],
  }));
  let told: string[] = []; let pushes = 0;
  for (const fs of [at(false, false), at(true, false), at(true, true), at(true, true)]) {
    const r = push(fs, told); told = r.told; if (r.text) pushes++;
  }
  assert.equal(pushes, 1);
  assert.equal(at(false, false)[0].key, at(true, true)[0].key);
  assert.equal(at(true, true)[0].severity, 'check');
});
test('tracking_link: fulfilled rising 1 to 2 to 3 near the deadline pushes once', () => {
  const at = (fulfilled: number) => trackingFindings(input({ now: new Date('2026-12-19T12:00:00Z'), commitments: [cm(1, { status: 'ACTIVE', fulfilled, raw: trk({ tracking_link_expiry_date: '12-20-2026, 23:59:59' }) })] }));
  let told: string[] = []; let pushes = 0;
  for (const f of [1, 2, 3]) { const r = push(at(f), told); told = r.told; if (r.text) pushes++; }
  assert.equal(pushes, 1);
});
test('a dismissed finding stays dismissed through progress and comes back only when worse', () => {
  const short = (fulfilled: number, paid: boolean) => commitmentFindings(input({ orders: [order(1, { paid })], commitments: [cm(1, { count: 4, fulfilled, status: 'EXPIRED' })] }))[0];
  const dismissed = new Map([[short(1, false).key, short(1, false).fingerprint]]);
  assert.equal(applyDismissals([short(2, false)], dismissed).length, 0, 'a unit counted: still dismissed');
  assert.equal(applyDismissals([short(2, true)], dismissed).length, 0, 'paid (problem to check): still dismissed');
  assert.equal(applyDismissals([short(0, false)], dismissed).length, 1, 'more units short: back');
  // severity up: a dismissed check comes back as a problem
  const check = short(1, true);
  assert.equal(check.severity, 'check');
  assert.equal(applyDismissals([short(1, false)], new Map([[check.key, check.fingerprint]])).length, 1, 'check to problem: back');
});
test('each code names a worse number that rises only when the problem grows', () => {
  const pf = (cents: number) => paidFindings([{ orderId: 7, trackerCents: null, groupCents: cents, diffCents: cents, payments: [{ group: 'bg', paidDay: '2026-11-20', cents }] }])[0];
  assert.equal(pf(500).key, pf(900).key);
  assert.equal(applyDismissals([pf(500)], new Map([[pf(900).key, pf(900).fingerprint]])).length, 0);
  assert.equal(applyDismissals([pf(900)], new Map([[pf(500).key, pf(500).fingerprint]])).length, 1);
  const rej = (n: number) => receivedFindings(input({ bfmr: [bfmr(10, { raw: { qty_received: 3, issue_with_item: { rejected_items: n } } })] }))[0];
  assert.equal(applyDismissals([rej(2)], new Map([[rej(1).key, rej(1).fingerprint]])).length, 1);
  const unpaid = (n: number) => commitmentFindings(input({ orders: [order(1, { hasTracking: false })], commitments: [cm(1, { fulfilled: 0, status: 'VOIDED', count: 4, links: [{ orderId: 1, quantity: n }] })] }))[0];
  assert.equal(applyDismissals([unpaid(3)], new Map([[unpaid(2).key, unpaid(2).fingerprint]])).length, 1);
  assert.equal(applyDismissals([unpaid(1)], new Map([[unpaid(2).key, unpaid(2).fingerprint]])).length, 0);
  const notSent = (n: number) => trackingFindings(input({ orders: Array.from({ length: n }, (_, i) => order(i + 1)), commitments: [cm(1, { status: 'ACTIVE', fulfilled: 0, raw: trk(), links: Array.from({ length: n }, (_, i) => ({ orderId: i + 1, quantity: 1 })) })] }))[0];
  assert.equal(applyDismissals([notSent(2)], new Map([[notSent(1).key, notSent(1).fingerprint]])).length, 1);
  assert.equal(applyDismissals([notSent(1)], new Map([[notSent(2).key, notSent(2).fingerprint]])).length, 0);
});
test('a check that becomes a problem pushes once; old-form told entries do not crash or block', () => {
  const at = (now: string) => trackingFindings(input({ now: new Date(now), commitments: [cm(1, { status: 'ACTIVE', fulfilled: 0, raw: trk({ tracking_link_expiry_date: '12-20-2026, 23:59:59' }) })] }))[0];
  let r = push([at('2026-12-04T12:00:00Z')], ['legacy-entry-without-at', 'group_check:x:c1:o1@abcdef0123456789']);
  assert.ok(r.text);
  r = push([at('2026-12-04T12:00:00Z')], r.told);
  assert.equal(r.text, null);
  r = push([at('2026-12-19T12:00:00Z')], r.told);
  assert.ok(r.text, 'check to problem pushes');
  r = push([at('2026-12-19T12:00:00Z')], r.told);
  assert.equal(r.text, null, 'and once');
  assert.equal(r.told.filter(e => e.startsWith(at('2026-12-19T12:00:00Z').key + '@')).length, 1);
});

// fix round 3
test('the probe: 2 not sent (pushed), then 1 submitted and the deadline passes: the passed deadline alone is worse, exactly 2 pushes', () => {
  const links = [{ orderId: 1, quantity: 1 }, { orderId: 2, quantity: 1 }];
  const at = (now: string, sent1: boolean) => trackingFindings(input({
    now: new Date(now), orders: [order(1, { trackingSubmittedToBg: sent1 }), order(2)],
    commitments: [cm(1, { status: 'ACTIVE', fulfilled: 0, raw: trk({ tracking_link_expiry_date: '12-20-2026, 23:59:59' }), links })],
  }));
  let told: string[] = []; let pushes = 0;
  for (const fs of [at('2026-12-19T12:00:00Z', false), at('2026-12-19T12:00:00Z', false), at('2026-12-21T12:00:00Z', true), at('2026-12-21T12:00:00Z', true)]) {
    const r = push(fs, told); told = r.told; if (r.text) pushes++;
  }
  assert.equal(pushes, 2);
  assert.match(at('2026-12-19T12:00:00Z', false)[0].fingerprint, /notSent=2/);
  assert.match(at('2026-12-21T12:00:00Z', true)[0].fingerprint, /passed=1/);
});
test('each worse component is compared on its own: one rising pushes even while another falls; all equal or lower does not', () => {
  const rej = (short: number, rejected: number) => receivedFindings(input({ bfmr: [bfmr(10, { raw: { qty_received: 3 - short, issue_with_item: { rejected_items: rejected } } })] }))[0];
  const told = new Map([[rej(2, 1).key, rej(2, 1).fingerprint]]);
  assert.equal(applyDismissals([rej(1, 2)], told).length, 1, 'short fell, rejected rose: back');
  assert.equal(applyDismissals([rej(2, 0)], told).length, 0, 'rejected fell: still hidden');
  assert.equal(applyDismissals([rej(1, 1)], told).length, 0);
});
test('the kind of paid mismatch is part of the key: unpaid to overstated pushes once and a dismissal of the old kind does not hide it', () => {
  const pay = [{ group: 'bfmr', paidDay: '2026-11-20', cents: 50000 }];
  const unpaid = paidFindings([{ orderId: 7, trackerCents: null, groupCents: 50000, diffCents: 50000, payments: pay }])[0];
  const over = paidFindings([{ orderId: 7, trackerCents: 100000, groupCents: 50000, diffCents: -50000, payments: pay }])[0];
  const under = paidFindings([{ orderId: 7, trackerCents: 20000, groupCents: 50000, diffCents: 30000, payments: pay }])[0];
  assert.equal(new Set([unpaid.key, over.key, under.key]).size, 3);
  let told: string[] = []; let pushes = 0;
  for (const f of [unpaid, unpaid, over, over]) { const r = push([f], told); told = r.told; if (r.text) pushes++; }
  assert.equal(pushes, 2);
  assert.equal(applyDismissals([over], new Map([[unpaid.key, unpaid.fingerprint]])).length, 1);
});
test('forgettable: only group-check keys, absent from the run, in its scope', () => {
  const k = (code: string, ref: string) => `group_check:${code}:${ref}`;
  const known = [k('tracking_link', 'c1'), k('commitment_short', 'c2'), k('paid_mismatch', 'p5:unpaid'), k('paid_mismatch', 'p6:over'), 'unexplained:txn9', 'legacy'];
  const present = new Set([k('commitment_short', 'c2')]);
  const told = new Set([k('paid_mismatch', 'p5:unpaid'), k('paid_mismatch', 'p6:over')]);
  assert.deepEqual(forgettable(known, present, { paidScope: 'none', told }), [k('tracking_link', 'c1')]);
  assert.deepEqual(forgettable(known, present, { paidScope: 'all', told }), [k('tracking_link', 'c1')]);
  assert.deepEqual(forgettable(known, present, { paidScope: 'bfmr', trackerOrderIds: new Set([5]), told }), [k('tracking_link', 'c1'), k('paid_mismatch', 'p5:unpaid')]);
  assert.deepEqual(forgettable(known, present, { paidScope: 'bfmr', trackerOrderIds: new Set([9]), told }), [k('tracking_link', 'c1')]);
  assert.deepEqual(forgettable(known, present, { paidScope: 'bfmr', trackerOrderIds: new Set([5, 6]), told: new Set() }), [k('tracking_link', 'c1')], 'a paid mismatch this run never told is not its to forget');
  assert.equal(toldKey('a:b@w2:1:x=1'), 'a:b');
  assert.equal(toldKey('legacy'), null);
});
test('trackingHeld: an open commitment that needs tracking stays armed even when its finding is quiet; a closed, fulfilled or linked one does not', () => {
  const held = (c: Partial<CheckCommitment>) => trackingHeld(input({ commitments: [cm(1, { status: 'ACTIVE', fulfilled: 0, raw: trk(), ...c })] })).size;
  assert.equal(held({}), 1);
  assert.equal(held({ status: 'EXPIRED' }), 0);
  assert.equal(held({ fulfilled: 4 }), 0);
  assert.equal(held({ raw: trk({ tracking_link_state: 'LINKED' }) }), 0);
  assert.equal(held({ raw: { tracking_linked_required: false } }), 0);
});

// audit false positives
test('a BFMR fee or bonus line (no deal, no price) is not a shipped unit', () => {
  const fee = bfmr(10, { raw: { qty_received: 0, amount_paid: 5 }, dealId: null, retailPrice: 0 });
  assert.deepEqual(receivedFindings(input({ bfmr: [fee] })), []);
  assert.equal(receivedFindings(input({ bfmr: [{ ...fee, dealId: 'D1', retailPrice: 50 }] })).length, 1);
});
test('units of an order leave out its bonus line and a reservation another one replaced', () => {
  const link = (status: string, dealId: string | null, retailPrice: number, quantity = 1) => ({ quantity, reservation: { status, dealId, retailPrice } });
  const bonus = link('paid', null, 0), real = link('paid', 'D1', 50), closed = link('closed', 'D1', 50, 2);
  assert.deepEqual(unitLinks([bonus, real, closed]), [real]);
  assert.deepEqual(unitLinks([bonus, closed]), [closed]);
  assert.deepEqual(unitLinks([link('paid', null, 50)]).length, 1);
});
test('units recorded as returned are not counted as short at BFMR', () => {
  assert.deepEqual(receivedFindings(input({ bfmr: [bfmr(10, { raw: { qty_received: 2 }, returnedQty: 1 })] })), []);
  assert.equal(receivedFindings(input({ bfmr: [bfmr(10, { raw: { qty_received: 1 }, returnedQty: 1 })] })).length, 1);
});
test('tracking EXPIRED is quiet when our linked units are fulfilled or paid', () => {
  const raw = trk({ tracking_link_state: 'EXPIRED', tracking_link_expiry_date: '12-01-2026, 23:59:59' });
  const links = [{ orderId: 1, quantity: 1 }];
  assert.deepEqual(trackingFindings(input({ commitments: [cm(1, { status: 'ACTIVE', count: 4, fulfilled: 1, raw, links })] })), []);
  assert.deepEqual(trackingFindings(input({ orders: [order(1, { paid: true })], commitments: [cm(1, { status: 'ACTIVE', count: 4, fulfilled: 0, raw, links })] })), []);
  assert.equal(trackingFindings(input({ commitments: [cm(1, { status: 'ACTIVE', count: 4, fulfilled: 0, raw, links })] })).length, 1);
  assert.equal(trackingHeld(input({ orders: [order(1, { paid: true })], commitments: [cm(1, { status: 'ACTIVE', count: 4, fulfilled: 0, raw, links })] })).size, 0);
});
test('commitment_short is judged per deal: credit landing on a sibling commitment is not a shortfall', () => {
  const orders = [order(1), order(2)];
  const a = cm(1, { dealId: 'D', count: 2, fulfilled: 2, status: 'FULFILLED', links: [{ orderId: 2, quantity: 2 }] });
  const b = cm(2, { dealId: 'D', count: 2, fulfilled: 0, status: 'EXPIRED', links: [{ orderId: 1, quantity: 2 }] });
  const c = cm(3, { dealId: 'D', count: 2, fulfilled: 2, status: 'EXPIRED', links: [] });
  // 4 shipped, 4 counted across the deal (our link points at the wrong sibling): quiet
  assert.deepEqual(commitmentFindings(input({ orders, commitments: [a, { ...b, fulfilled: 2 }, { ...c, fulfilled: 0 }] })), []);
  // a real deal-level shortfall (4 shipped, 2 counted) is one finding
  assert.equal(commitmentFindings(input({ orders, commitments: [a, b] })).length, 1);
});
test('commitment_short: a linked order paid in full by the group resolves it', () => {
  const o = order(1, { bgPaidAmount: 80, bgExpectedPayout: 80 });
  assert.deepEqual(commitmentFindings(input({ orders: [o], commitments: [cm(1, { fulfilled: 0, status: 'EXPIRED' })] })), []);
  assert.equal(commitmentFindings(input({ orders: [order(1, { bgPaidAmount: 20, bgExpectedPayout: 80 })], commitments: [cm(1, { fulfilled: 0, status: 'EXPIRED' })] })).length, 1);
});

test('commitment_short: units paid in full come off fulfilled as well as shipped, so BG credit for them cannot hide a real loss', () => {
  const orders = [order(1, { bgPaidAmount: 80, bgExpectedPayout: 80 }), order(2)];
  // 4 units paid in full (BG counted them), 2 more shipped on order 2 and never counted
  const c = cm(1, { count: 6, fulfilled: 4, status: 'EXPIRED', links: [{ orderId: 1, quantity: 4 }, { orderId: 2, quantity: 2 }] });
  assert.equal(commitmentFindings(input({ orders, commitments: [c] })).length, 1);
});
