// Unit tests for the bank-link audit (audit.ts). Made-up shops, cards and amounts only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyDismissals, auditCounts, auditLinks, type AuditInput, type AuditLink, type AuditOrder, type AuditTxn, type Finding } from './audit.ts';

let seq = 100;
const txn = (o: Partial<AuditTxn> & { amountCents: number }): AuditTxn => ({ id: ++seq, accountId: 1, postedDate: '2027-02-07', description: 'ACME STORE 0001', matchStatus: 'unmatched', pending: false, ...o });
const order = (o: Partial<AuditOrder> = {}): AuditOrder => ({
  id: ++seq, platform: 'Acme', orderNumber: null, orderDate: '2027-02-05', cardId: 1, cost: 100, shippingCost: 0, insuranceCost: 0,
  taxAmount: 0, subtotalAmount: 100, cancelled: false, units: 0, ...o,
});
const link = (txnId: number, kind: string, refId: number, amountCents: number): AuditLink => ({ txnId, kind, refId, amountCents });
const base = (over: Partial<AuditInput> = {}): AuditInput => ({
  txns: [], links: [], orders: [], returns: [], today: '2027-03-31', goLive: '2027-01-01',
  accounts: [
    { id: 1, name: 'Card one', last4: '1111', creditCardId: 1, ledgerAccountId: null, hidden: false },
    { id: 2, name: 'Card two', last4: '2222', creditCardId: 2, ledgerAccountId: null, hidden: false },
  ],
  cardLastFours: new Map([[1, new Set(['1111'])], [2, new Set(['2222'])]]),
  feedStart: new Map([[1, '2027-01-01'], [2, '2027-01-01']]),
  ...over,
});
const of = (fs: Finding[], kind: string, code?: string) => fs.filter(f => f.kind === kind && (code == null || f.code === code));
const matched = (amountCents: number, extra: Partial<AuditTxn> = {}) => txn({ amountCents, matchStatus: 'matched', ...extra });

test('integrity: matched without links, sum mismatch, sign, dangling ids, one-sided transfer', () => {
  const a = matched(-5000);
  const b = matched(-5000), bl = link(b.id, 'order_charge', 999999, 6000);
  const c = matched(5000), cl = link(c.id, 'order_charge', 1, 5000);
  const d = matched(-5000), dl = link(d.id, 'order_refund', 424242, 5000);
  const e = matched(-5000), f = matched(5000), el = link(e.id, 'transfer', f.id, 5000);
  const fs = auditLinks(base({ txns: [a, b, c, d, e, f], links: [bl, cl, dl, el, link(f.id, 'personal', 0, 5000)] }));
  const codes = of(fs, 'integrity').map(x => x.code);
  for (const code of ['matched_no_links', 'links_exceed_row', 'sign_kind', 'dangling_order', 'dangling_return', 'one_sided_transfer']) assert.ok(codes.includes(code), code);
  assert.ok(of(fs, 'integrity').every(x => x.severity === 'problem'));
});

test('integrity: a clean matched row is not flagged', () => {
  const o = order(), t = matched(-10000);
  const fs = auditLinks(base({ txns: [t], orders: [o], links: [link(t.id, 'order_charge', o.id, 10000)] }));
  assert.equal(of(fs, 'integrity').length, 0);
});

test('a cancelled order that is still charged is a problem, until a refund is linked', () => {
  const o = order({ cancelled: true }), t = matched(-10000);
  const l = link(t.id, 'order_charge', o.id, 10000);
  assert.equal(of(auditLinks(base({ txns: [t], orders: [o], links: [l] })), 'cancelled_charged').length, 1);
  const cr = matched(10000), ret = { id: 7, orderId: o.id, status: 'refunded', refundCents: 10000 };
  assert.equal(of(auditLinks(base({ txns: [t, cr], orders: [o], returns: [ret], links: [l, link(cr.id, 'order_refund', 7, 10000)] })), 'cancelled_charged').length, 0);
});

test('a cancelled order charge offset by a linked cancel refund is not a finding', () => {
  const o = order({ cancelled: true }), t = matched(-10000), cr = matched(10000);
  const fs = auditLinks(base({ txns: [t, cr], orders: [o], links: [link(t.id, 'order_charge', o.id, 10000), link(cr.id, 'order_cancel_refund', o.id, 10000)] }));
  assert.equal(of(fs, 'cancelled_charged').length, 0);
});

test('an order charged beyond its window is a problem; two charges say double', () => {
  const o = order(), t1 = matched(-10000), t2 = matched(-10000, { postedDate: '2027-02-08' });
  const fs = auditLinks(base({ txns: [t1, t2], orders: [o], links: [link(t1.id, 'order_charge', o.id, 10000), link(t2.id, 'order_charge', o.id, 10000)] }));
  const f = of(fs, 'overcharged', 'double');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'problem');
  assert.deepEqual(f[0].orderIds, [o.id]);
});

test('an open second charge for an order already paid is a double charge', () => {
  const o = order(), t1 = matched(-10000), t2 = txn({ amountCents: -10000, postedDate: '2027-02-08' });
  const fs = auditLinks(base({ txns: [t1, t2], orders: [o], links: [link(t1.id, 'order_charge', o.id, 10000)] }));
  assert.equal(of(fs, 'overcharged', 'double').length, 1);
  assert.equal(of(fs, 'unexplained').length, 0);
});

test('a same-price debit is not a second charge when it names another order or fits another unpaid order', () => {
  const o = order({ orderNumber: '200012345678901' }), t1 = matched(-10000);
  const links = [link(t1.id, 'order_charge', o.id, 10000)];
  const named = txn({ amountCents: -10000, postedDate: '2027-02-08', description: 'ACME STORE 200099999999999' });
  assert.equal(of(auditLinks(base({ txns: [t1, named], orders: [o], links })), 'overcharged', 'double').length, 0);
  const other = order(), plain = txn({ amountCents: -10000, postedDate: '2027-02-08' });
  assert.equal(of(auditLinks(base({ txns: [t1, plain], orders: [o, other], links })), 'overcharged', 'double').length, 0);
});

test('unexplained skips a row that already has a suggestion', () => {
  const t = txn({ amountCents: -12345, postedDate: '2027-02-07', matchStatus: 'suggested' });
  assert.equal(of(auditLinks(base({ txns: [t], orders: [order()] })), 'unexplained').length, 0);
});

test('a charge linked to an order on another card is a check, with an action to set the order card', () => {
  const o = order({ cardId: 1 }), t = matched(-10000, { accountId: 2 });
  const fs = auditLinks(base({ txns: [t], orders: [o], links: [link(t.id, 'order_charge', o.id, 10000)] }));
  const f = of(fs, 'cross_card');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'check');
  assert.deepEqual(f[0].actions[0].steps, [{ method: 'PATCH', url: `/api/orders/${o.id}`, body: { cardId: 2 } }]);
});

test('a Personal row that exactly fits an order with no charge offers reset then link', () => {
  const o = order(), t = matched(-10000, { postedDate: '2027-02-07' });
  const fs = auditLinks(base({ txns: [t], orders: [o], links: [link(t.id, 'personal', 0, 10000)] }));
  const f = of(fs, 'hidden_fit', 'exact');
  assert.equal(f.length, 1);
  assert.deepEqual(f[0].actions[0].steps.map(s => s.body.action), ['reset', 'link']);
  // an ignored row too
  const i = matched(-10000, { matchStatus: 'ignored' });
  assert.equal(of(auditLinks(base({ txns: [i], orders: [o], links: [link(i.id, 'ignore', 0, 10000)] })), 'hidden_fit').length, 1);
});

test('a Personal row is the only fit when the order has tax unknown and the amount is inside its window', () => {
  const o = order({ subtotalAmount: null, taxAmount: null, cost: 100 }), t = matched(-10500);
  const fs = auditLinks(base({ txns: [t], orders: [o], links: [link(t.id, 'personal', 0, 10500)] }));
  assert.equal(of(fs, 'hidden_fit', 'only').length, 1);
});

test('an open debit that fits an order on another card exactly is a suggestion that changes the card first', () => {
  const o = order({ cardId: 1 }), t = txn({ amountCents: -10000, accountId: 2 });
  const fs = auditLinks(base({ txns: [t], orders: [o] }));
  const f = of(fs, 'cross_card_fit');
  assert.equal(f.length, 1);
  assert.deepEqual(f[0].actions[0].steps.map(s => s.url), [`/api/orders/${o.id}`, `/api/books/bank/transactions/${t.id}`]);
  assert.deepEqual(f[0].actions[0].steps[0].body, { cardId: 2 });
  assert.equal(of(fs, 'unexplained').length, 0);
});

test('two open rows adding up to one order are a split charge, linked one by one', () => {
  const o = order(), a = txn({ amountCents: -6000 }), b = txn({ amountCents: -4000, postedDate: '2027-02-09' });
  const fs = auditLinks(base({ txns: [a, b], orders: [o] }));
  const f = of(fs, 'split_charge', 'rows');
  assert.equal(f.length, 1);
  assert.deepEqual(f[0].txnIds, [a.id, b.id].sort((x, y) => x - y));
  assert.equal(f[0].actions[0].steps.length, 2);
  assert.equal(of(fs, 'unexplained').length, 0);
});

test('a row equal to 2 of 3 units is a part charge', () => {
  const o = order({ units: 3, cost: 90, subtotalAmount: 90 }), t = txn({ amountCents: -6000 });
  const fs = auditLinks(base({ txns: [t], orders: [o] }));
  assert.equal(of(fs, 'split_charge', 'part').length, 1);
});

test('one row equal to two orders together offers a split with exact parts', () => {
  const a = order({ cost: 60, subtotalAmount: 60 }), b = order({ cost: 40, subtotalAmount: 40 }), t = txn({ amountCents: -10000 });
  const f = of(auditLinks(base({ txns: [t], orders: [a, b] })), 'split_charge', 'two_orders');
  assert.equal(f.length, 1);
  assert.deepEqual((f[0].actions[0].steps[0].body.parts as { cents: number }[]).map(p => p.cents), [6000, 4000]);
});

test('a card credit equal to an order charge: with a refunded return it links the return, without one it only reports', () => {
  const o = order(), ch = matched(-10000, { postedDate: '2027-02-06' }), cr = txn({ amountCents: 10000, postedDate: '2027-02-20' });
  const links = [link(ch.id, 'order_charge', o.id, 10000)];
  const withRet = of(auditLinks(base({ txns: [ch, cr], orders: [o], links, returns: [{ id: 9, orderId: o.id, status: 'refunded', refundCents: 10000 }] })), 'refund_unlinked');
  assert.equal(withRet.length, 1);
  assert.equal(withRet[0].code, 'credit_with_return');
  assert.deepEqual(withRet[0].actions[0].steps[0].body, { action: 'link', orderId: o.id, returnId: 9 });
  const without = of(auditLinks(base({ txns: [ch, cr], orders: [o], links })), 'refund_unlinked');
  assert.equal(without.length, 1);
  assert.equal(without[0].code, 'credit_no_return');
  assert.ok(without[0].actions.every(a => a.dismiss), 'no link action: it could mark a sale paid');
});

test('a return marked refunded with no refund link and no candidate credit is reported', () => {
  const o = order(), ch = matched(-10000), ret = { id: 9, orderId: o.id, status: 'refunded', refundCents: 10000 };
  const fs = auditLinks(base({ txns: [ch], orders: [o], links: [link(ch.id, 'order_charge', o.id, 10000)], returns: [ret] }));
  assert.equal(of(fs, 'refund_unlinked', 'return_no_link').length, 1);
});

test('a refund before the card feed starts is informational, dismissible, and not a check', () => {
  const o = order({ orderDate: '2027-02-05' }), ch = matched(-10000), l = [link(ch.id, 'order_charge', o.id, 10000)];
  const feedStart = new Map<number, string | null>([[1, '2027-02-20'], [2, '2027-01-01']]);
  const ret = { id: 9, orderId: o.id, status: 'refunded', refundCents: 10000, refundedDay: '2027-02-10' };
  const f = of(auditLinks(base({ txns: [ch], orders: [o], links: l, returns: [ret], feedStart })), 'refund_unlinked');
  assert.equal(f.length, 1);
  assert.equal(f[0].code, 'return_before_history');
  assert.equal(f[0].severity, 'info');
  assert.match(f[0].reason, /refunded 2027-02-10, before this card's bank history starts \(2027-02-20\)/);
  assert.ok(f[0].actions.some(a => a.dismiss));
});

const noDateRefund = (orderDate: string, start: string) => {
  const o = order({ orderDate }), ch = matched(-10000);
  const ret = { id: 9, orderId: o.id, status: 'refunded', refundCents: 10000, refundedDay: null };
  return of(auditLinks(base({ txns: [ch], orders: [o], links: [link(ch.id, 'order_charge', o.id, 10000)], returns: [ret], feedStart: new Map<number, string | null>([[1, start], [2, '2027-01-01']]) })), 'refund_unlinked');
};

test('no refund date stored, order 200 days before the feed start: info', () => {
  const f = noDateRefund('2026-08-04', '2027-02-20');
  assert.equal(f.length, 1);
  assert.equal(f[0].code, 'return_before_history');
  assert.equal(f[0].severity, 'info');
  assert.match(f[0].reason, /unknown date/);
});

test('no refund date stored, order 30 days before the feed start: check that says the date is unknown', () => {
  const f = noDateRefund('2027-01-21', '2027-02-20');
  assert.equal(f.length, 1);
  assert.equal(f[0].code, 'return_no_link');
  assert.equal(f[0].severity, 'check');
  assert.match(f[0].reason, /refund date is not stored/);
});

test('no refund date stored, boundary: order exactly 120 days before the feed start is a check, 121 is info', () => {
  assert.equal(noDateRefund('2026-10-23', '2027-02-20')[0].severity, 'check'); // 120 days
  assert.equal(noDateRefund('2026-10-22', '2027-02-20')[0].severity, 'info'); // 121 days
});

test('a refund after the feed starts with no linked credit stays a check', () => {
  const o = order(), ch = matched(-10000);
  const ret = { id: 9, orderId: o.id, status: 'refunded', refundCents: 10000, refundedDay: '2027-02-10' };
  const fs = of(auditLinks(base({ txns: [ch], orders: [o], links: [link(ch.id, 'order_charge', o.id, 10000)], returns: [ret], feedStart: new Map([[1, '2027-01-01']]) })), 'refund_unlinked');
  assert.equal(fs.length, 1);
  assert.equal(fs[0].code, 'return_no_link');
  assert.equal(fs[0].severity, 'check');
});

test('a refund on a card with no bank account is unchanged', () => {
  const o = order({ cardId: 3 }), ret = { id: 9, orderId: o.id, status: 'refunded', refundCents: 10000, refundedDay: '2020-01-01' };
  const fs = of(auditLinks(base({ orders: [o], returns: [ret], feedStart: new Map() })), 'refund_unlinked');
  assert.equal(fs.length, 1);
  assert.equal(fs[0].code, 'return_no_link');
  assert.equal(fs[0].severity, 'check');
});

test('a refund before the feed start with a linked credit raises nothing', () => {
  const o = order(), ch = matched(-10000), cr = matched(10000, { postedDate: '2027-02-10' });
  const ret = { id: 9, orderId: o.id, status: 'refunded', refundCents: 10000, refundedDay: '2027-02-10' };
  const links = [link(ch.id, 'order_charge', o.id, 10000), link(cr.id, 'order_refund', ret.id, 10000)];
  const fs = auditLinks(base({ txns: [ch, cr], orders: [o], links, returns: [ret], feedStart: new Map([[1, '2027-02-20']]) }));
  assert.equal(of(fs, 'refund_unlinked').length, 0);
});

test('an order with no charge whose card is imported is listed, and left out when another finding names it', () => {
  const o = order();
  assert.equal(of(auditLinks(base({ orders: [o] })), 'uncharged_imported').length, 1);
  assert.equal(of(auditLinks(base({ orders: [o], feedStart: new Map() })), 'uncharged_imported').length, 0);
});

test('an account with rows but no ledger account or card is a problem', () => {
  const t = txn({ amountCents: -500, accountId: 3 });
  const accounts = [{ id: 3, name: 'Loose account', last4: null, creditCardId: null, ledgerAccountId: null, hidden: false }];
  const f = of(auditLinks(base({ txns: [t], accounts })), 'no_ledger');
  assert.equal(f.length, 1);
  assert.deepEqual(f[0].accountIds, [3]);
  assert.equal(of(auditLinks(base({ txns: [t], accounts: [{ ...accounts[0], ledgerAccountId: 5 }] })), 'no_ledger').length, 0);
});

test('unexplained: a shop debit open 7+ days that no order fits, and only then', () => {
  const o = order(), t = txn({ amountCents: -12345, postedDate: '2027-03-01' });
  const fs = auditLinks(base({ txns: [t], orders: [o] }));
  const f = of(fs, 'unexplained');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'problem');
  assert.equal(fs[0].kind, 'unexplained', 'listed first');
  // too new
  assert.equal(of(auditLinks(base({ txns: [{ ...t, postedDate: '2027-03-26' }], orders: [o] })), 'unexplained').length, 0);
  // an order fits
  assert.equal(of(auditLinks(base({ txns: [t], orders: [o, order({ cost: 123.45, subtotalAmount: 123.45, orderDate: '2027-02-27' })] })), 'unexplained').length, 0);
  // reversed by a same-amount credit
  const rev = txn({ amountCents: 12345, postedDate: '2027-03-05' });
  assert.equal(of(auditLinks(base({ txns: [t, rev], orders: [o] })), 'unexplained').length, 0);
  // not a shop, an account with no card, or already matched
  assert.equal(of(auditLinks(base({ txns: [{ ...t, description: 'NEIGHBOUR PAYMENT' }], orders: [o] })), 'unexplained').length, 0);
  assert.equal(of(auditLinks(base({ txns: [{ ...t, accountId: 3 }], orders: [o], accounts: [{ id: 3, name: 'Loose', last4: null, creditCardId: null, ledgerAccountId: 1, hidden: false }] })), 'unexplained').length, 0);
  assert.equal(of(auditLinks(base({ txns: [{ ...t, matchStatus: 'matched' }], orders: [o] })), 'unexplained').length, 0);
});

test('problems sort before checks, and counts split unexplained, problems and checks', () => {
  const o = order({ cancelled: true }), t = matched(-10000, { accountId: 2 }), u = txn({ amountCents: -12345, postedDate: '2027-03-01' });
  const fs = auditLinks(base({ txns: [t, u], orders: [o], links: [link(t.id, 'order_charge', o.id, 10000)] }));
  const sev = fs.map(f => (f.kind === 'unexplained' ? 0 : f.severity === 'problem' ? 1 : 2));
  assert.deepEqual(sev, [...sev].sort((a, b) => a - b));
  const c = auditCounts(fs);
  assert.equal(c.unexplained, 1);
  assert.ok(c.problems >= 1 && c.checks >= 1);
});

test('a dismissal hides a finding only until its data changes; every finding offers Mark reviewed', () => {
  const o = order(), t = txn({ amountCents: -12345, postedDate: '2027-03-01' });
  const [f] = of(auditLinks(base({ txns: [t], orders: [o] })), 'unexplained');
  assert.ok(f.actions.some(a => a.dismiss && a.steps[0].url === '/api/books/bank/audit/dismiss' && a.steps[0].body.key === f.key));
  assert.equal(applyDismissals([f], new Map([[f.key, f.fingerprint]])).length, 0);
  // A suggested row is no longer unexplained (it has a candidate), so change the amount instead.
  const changed = of(auditLinks(base({ txns: [{ ...t, amountCents: -12346 }], orders: [o] })), 'unexplained')[0];
  assert.equal(changed.key, f.key);
  assert.notEqual(changed.fingerprint, f.fingerprint);
  assert.equal(applyDismissals([changed], new Map([[f.key, f.fingerprint]])).length, 1);
});

const twoRecords = (): Partial<AuditInput> => ({
  accounts: [
    { id: 1, name: 'Card one', last4: '1111', creditCardId: 1, ledgerAccountId: null, hidden: false },
    { id: 2, name: 'Card two', last4: '2222', creditCardId: 2, ledgerAccountId: null, hidden: false },
    { id: 3, name: 'Card one, other feed', last4: '1111', creditCardId: null, ledgerAccountId: null, hidden: false },
  ],
  cardLastFours: new Map([[1, new Set(['1111'])], [2, new Set(['2222'])], [3, new Set(['1111'])]]),
  feedStart: new Map([[1, '2027-01-01'], [2, '2027-01-01'], [3, '2027-01-01']]),
});

test('cross card: another card record with the same last4 is the same card, a different last4 is still flagged', () => {
  const o = order({ cardId: 3 }), t = matched(-10000, { accountId: 1 });
  const l = [link(t.id, 'order_charge', o.id, 10000)];
  assert.equal(of(auditLinks(base({ ...twoRecords(), txns: [t], orders: [o], links: l })), 'cross_card').length, 0);
  const t2 = matched(-10000, { accountId: 2 });
  assert.equal(of(auditLinks(base({ ...twoRecords(), txns: [t2], orders: [o], links: [link(t2.id, 'order_charge', o.id, 10000)] })), 'cross_card').length, 1);
});

test('an order a rule ignores is never listed as uncharged or offered a split', () => {
  const o = order({ ignoredByRule: true });
  assert.equal(of(auditLinks(base({ orders: [o] })), 'uncharged_imported').length, 0);
  const a = txn({ amountCents: -6000 }), b = txn({ amountCents: -4000, postedDate: '2027-02-09' });
  assert.equal(of(auditLinks(base({ txns: [a, b], orders: [o] })), 'split_charge').length, 0);
});

test('the second shipment of a tax-unknown order fits its remaining window; a row past it is still unexplained', () => {
  const o = order({ cost: 100, subtotalAmount: 100, taxAmount: null }), t = matched(-5400, { postedDate: '2027-02-06' });
  const l = [link(t.id, 'order_charge', o.id, 5400)];
  const second = txn({ amountCents: -5400, postedDate: '2027-03-01' });
  assert.equal(of(auditLinks(base({ txns: [t, second], orders: [o], links: l })), 'unexplained').length, 0);
  const past = txn({ amountCents: -6000, postedDate: '2027-03-01' });
  assert.equal(of(auditLinks(base({ txns: [t, past], orders: [o], links: l })), 'unexplained').length, 1);
});

test('a payout shortfall link is not part of the link sum', () => {
  const t = matched(10000, { accountId: 3 });
  const accounts = [{ id: 3, name: 'Checking', last4: null, creditCardId: null, ledgerAccountId: 5, hidden: false }];
  const fs = auditLinks(base({ txns: [t], accounts, links: [link(t.id, 'payout', 0, 10000), link(t.id, 'payout_shortfall', 0, 500)] }));
  assert.equal(of(fs, 'integrity').length, 0);
});

test('a duplicate ignored by the dedupe pass is not a hidden fit; a user-ignored row is', () => {
  const o = order();
  const dup = matched(-10000, { matchStatus: 'ignored' }), mine = matched(-10000, { matchStatus: 'ignored' });
  assert.equal(of(auditLinks(base({ txns: [dup], orders: [o], links: [{ ...link(dup.id, 'ignore', 0, 10000), matchedBy: 'dedupe' }] })), 'hidden_fit').length, 0);
  assert.equal(of(auditLinks(base({ txns: [mine], orders: [o], links: [link(mine.id, 'ignore', 0, 10000)] })), 'hidden_fit').length, 1);
});

test('a charge that fits an order a rule ignores is not unexplained', () => {
  const o = order({ ignoredByRule: true, orderDate: '2027-02-27' }), t = txn({ amountCents: -10000, postedDate: '2027-03-01', description: 'AMAZON MKTPLACE 0001' });
  assert.equal(of(auditLinks(base({ txns: [t], orders: [o] })), 'unexplained').length, 0);
});

test('a split across pooled feeds is not offered when a later row fails the link guard', () => {
  const accounts = [
    { id: 1, name: 'Feed one', last4: '1111', creditCardId: 1, ledgerAccountId: null, hidden: false },
    { id: 4, name: 'Feed two', last4: '1111', creditCardId: 2, ledgerAccountId: null, hidden: false },
  ];
  const cardLastFours = new Map([[1, new Set(['9999'])], [2, new Set(['1111'])]]);
  const o = order({ cardId: 1 }), a = txn({ amountCents: -6000 }), b = txn({ amountCents: -4000, accountId: 4, postedDate: '2027-02-09' });
  const fs = auditLinks(base({ accounts, cardLastFours, txns: [a, b], orders: [o] }));
  assert.equal(of(fs, 'split_charge', 'rows').length, 0);
});

test('a fresh order with a pending charge is not listed (inside the posting window)', () => {
  const o = order({ orderDate: '2027-03-28' }), p = txn({ amountCents: -10000, pending: true, postedDate: '2027-03-29' });
  assert.equal(of(auditLinks(base({ txns: [p], orders: [o] })), 'uncharged_imported').length, 0);
});

test('three rows across two feeds of one card that add up to the order are a suggested split, not a miss', () => {
  const o = order({ cost: 893.97, subtotalAmount: 893.97, taxAmount: 0 });
  const a = txn({ amountCents: -29700 }), b = txn({ amountCents: -29997, accountId: 3, postedDate: '2027-02-08' }), c = txn({ amountCents: -29700, postedDate: '2027-02-09' });
  const fs = auditLinks(base({ ...twoRecords(), txns: [a, b, c], orders: [o] }));
  const f = of(fs, 'split_charge', 'rows');
  assert.equal(f.length, 1);
  assert.equal(f[0].txnIds.length, 3);
  assert.equal(of(fs, 'uncharged_imported').length, 0);
});

test('an order whose only candidate is pending is waiting: no card is raised', () => {
  const o = order(), p = txn({ amountCents: -10000, pending: true });
  assert.equal(of(auditLinks(base({ txns: [p], orders: [o] })), 'uncharged_imported').length, 0);
});

test('a short charge names the amounts, the linked charges and offers the open row that is the rest', () => {
  const o = order(), paid = matched(-6000), rest = txn({ amountCents: -4000, postedDate: '2027-02-12' });
  const fs = auditLinks(base({ txns: [paid, rest], orders: [o], links: [link(paid.id, 'order_charge', o.id, 6000)] }));
  const u = of(fs, 'uncharged_imported', 'short');
  assert.equal(u.length, 1);
  assert.match(u[0].reason, /amount is \$100\.00.*total \$60\.00, \$40\.00 is missing/);
  assert.match(u[0].reason, /2027-02-07, Card one, \$60\.00/);
  assert.match(u[0].reason, /Likely the rest.*2027-02-12, Card one, \$40\.00/);
  assert.deepEqual(u[0].actions.filter(a => !a.dismiss).map(a => a.steps), [[{ method: 'PATCH', url: `/api/books/bank/transactions/${rest.id}`, body: { action: 'link', orderId: o.id } }]]);
});

test('a short charge with no open row of the missing amount says so and offers no link; a pending rest is not raised', () => {
  const o = order(), paid = matched(-6000), other = txn({ amountCents: -1234, postedDate: '2027-02-12' });
  const links = [link(paid.id, 'order_charge', o.id, 6000)];
  const u = of(auditLinks(base({ txns: [paid, other], orders: [o], links })), 'uncharged_imported', 'short');
  assert.equal(u.length, 1);
  assert.match(u[0].reason, /No open bank row of \$40\.00/);
  assert.equal(u[0].actions.filter(a => !a.dismiss).length, 0);
  const pend = txn({ amountCents: -4000, pending: true, postedDate: '2027-02-12' });
  assert.equal(of(auditLinks(base({ txns: [paid, pend], orders: [o], links })), 'uncharged_imported').length, 0);
});

test('overcharged and cancelled_charged cards carry the amounts and the charges', () => {
  const o = order(), a = matched(-10000), b = matched(-10000, { postedDate: '2027-02-08' });
  const over = of(auditLinks(base({ txns: [a, b], orders: [o], links: [link(a.id, 'order_charge', o.id, 10000), link(b.id, 'order_charge', o.id, 10000)] })), 'overcharged')[0];
  assert.match(over.reason, /order is \$100\.00.*total \$200\.00 \(\$100\.00 over\)/);
  assert.match(over.reason, /2027-02-08, Card one, \$100\.00/);
  const c = order({ cancelled: true }), t = matched(-10000);
  const can = of(auditLinks(base({ txns: [t], orders: [c], links: [link(t.id, 'order_charge', c.id, 10000)] })), 'cancelled_charged')[0];
  assert.match(can.reason, /\$100\.00 charged, \$0\.00 refunded/);
});

test('card ties: a charge on a bank account tied to the order card is no cross_card and no cross_card_fit; an untied account still is', () => {
  const tied = new Map([[1, new Set(['1111', '@acct:2'])], [2, new Set(['2222'])]]);
  const o = order({ cardId: 1 }), t = matched(-10000, { accountId: 2 });
  const l = [link(t.id, 'order_charge', o.id, 10000)];
  const fs = auditLinks(base({ cardLastFours: tied, txns: [t], orders: [o], links: l }));
  assert.equal(of(fs, 'cross_card').length, 0);
  const open = txn({ amountCents: -10000, accountId: 2 }), o2 = order({ cardId: 1 });
  assert.equal(of(auditLinks(base({ cardLastFours: tied, txns: [open], orders: [o2] })), 'cross_card_fit').length, 0);
  assert.equal(of(auditLinks(base({ txns: [t], orders: [o], links: l })), 'cross_card').length, 1);
});

test('a partial cancel refund does not clear cancelled_charged', () => {
  const o = order({ cancelled: true }), t = matched(-10000), cr = matched(3000);
  const fs = auditLinks(base({ txns: [t, cr], orders: [o], links: [link(t.id, 'order_charge', o.id, 10000), link(cr.id, 'order_cancel_refund', o.id, 3000)] }));
  assert.equal(of(fs, 'cancelled_charged').length, 1);
});

test('an overcharged order with unknown tax says before tax and at most with tax, not the window as its amount', () => {
  const o = order({ subtotalAmount: null, taxAmount: null }), a = matched(-12000);
  const f = of(auditLinks(base({ txns: [a], orders: [o], links: [link(a.id, 'order_charge', o.id, 12000)] })), 'overcharged')[0];
  assert.match(f.reason, /\$100\.00 before tax, at most \$111\.50 with tax.*total \$120\.00 \(\$8\.50 over even with the most tax\)/);
});

test('a short charge: a linked cancel refund is named, a negative cancel link is ignored, a return not yet linked is not counted', () => {
  const o = order(), paid = matched(-6000), cr = matched(1500), neg = matched(-500);
  const ret = { id: 9, orderId: o.id, status: 'in_transit', refundCents: 7000 }; // a refunded one raises its own return_no_link card, which hides this one
  const links = [link(paid.id, 'order_charge', o.id, 6000), link(cr.id, 'order_cancel_refund', o.id, 1500), link(neg.id, 'order_cancel_refund', o.id, -500)];
  const u = of(auditLinks(base({ txns: [paid, cr, neg], orders: [o], returns: [ret], links })), 'uncharged_imported', 'short')[0];
  assert.match(u.reason, /A refund of \$15\.00 is linked to it/);
});

test('a short charge with unknown tax says before tax and that the rows fit with tax; plural rows, closest first, at most three', () => {
  const o = order({ subtotalAmount: null, taxAmount: null }), paid = matched(-6000);
  const far = txn({ amountCents: -5100, postedDate: '2027-02-08' }), exact = txn({ amountCents: -4000, postedDate: '2027-02-12' });
  const mid1 = txn({ amountCents: -4300, postedDate: '2027-02-09' }), mid2 = txn({ amountCents: -4300, postedDate: '2027-02-08' });
  const u = of(auditLinks(base({ txns: [paid, far, exact, mid1, mid2], orders: [o], links: [link(paid.id, 'order_charge', o.id, 6000)] })), 'uncharged_imported', 'short')[0];
  assert.match(u.reason, /\$100\.00 before tax/);
  assert.match(u.reason, /open bank rows that fit the missing amount with tax/);
  const labels = u.actions.filter(a => !a.dismiss).map(a => (a.steps[0].url.match(/(\d+)$/) ?? [])[1]);
  assert.deepEqual(labels, [exact.id, mid2.id, mid1.id].map(String));
});

test('a row that fits two short orders on the card says so', () => {
  const o1 = order(), o2 = order({ orderDate: '2027-02-06' }), p1 = matched(-6000), p2 = matched(-6000, { postedDate: '2027-02-08' });
  const rest = txn({ amountCents: -4000, postedDate: '2027-02-12' });
  const links = [link(p1.id, 'order_charge', o1.id, 6000), link(p2.id, 'order_charge', o2.id, 6000)];
  const us = of(auditLinks(base({ txns: [p1, p2, rest], orders: [o1, o2], links })), 'uncharged_imported', 'short');
  assert.equal(us.length, 2);
  assert.match(us.find(u => u.orderIds[0] === o1.id)!.reason, new RegExp(`also fit order #${o2.id}.*check which order`));
});

test('the short card dismiss key does not change when an unrelated open row of the right amount appears', () => {
  const o = order(), paid = matched(-6000), links = [link(paid.id, 'order_charge', o.id, 6000)];
  const before = of(auditLinks(base({ txns: [paid], orders: [o], links })), 'uncharged_imported', 'short')[0];
  const after = of(auditLinks(base({ txns: [paid, txn({ amountCents: -4000, postedDate: '2027-02-12' })], orders: [o], links })), 'uncharged_imported', 'short')[0];
  assert.equal(after.key, before.key);
  assert.equal(after.fingerprint, before.fingerprint);
});

test('a cancelled order with a partial refund says how much has been refunded so far', () => {
  const o = order({ cancelled: true }), t = matched(-10000), cr = matched(3000);
  const f = of(auditLinks(base({ txns: [t, cr], orders: [o], links: [link(t.id, 'order_charge', o.id, 10000), link(cr.id, 'order_cancel_refund', o.id, 3000)] })), 'cancelled_charged')[0];
  assert.match(f.reason, /\$100\.00 charged, \$30\.00 refunded so far/);
});
