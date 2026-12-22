import { test } from 'node:test';
import assert from 'node:assert/strict';
import { depositLabel, acceptOptions, darkbloomPurchaseOptions, linkBody, type Suggestion } from './acceptOptions.ts';
import { transferRefusal } from './transferPair.ts';
import { hideRefusal } from './hide.ts';

const fmt = (c: number) => `$${(c / 100).toFixed(2)}`;

test('no suggestion, no accept options', () => {
  assert.deepEqual(acceptOptions(null, fmt), []);
});

test('Darkbloom purchase: one button per blocked order, naming it when there are several; none for other suggestions', () => {
  assert.deepEqual(darkbloomPurchaseOptions({ kind: 'personal_order', orderIds: [5], numbers: ['111-1'], exact: true }).map(o => [o.label, o.body]),
    [['Darkbloom purchase: 111-1', { action: 'darkbloom_purchase', orderId: 5 }]]);
  assert.deepEqual(darkbloomPurchaseOptions({ kind: 'personal_order', orderIds: [5, 6], numbers: ['111-1', null], exact: false }).map(o => o.label),
    ['Darkbloom purchase: 111-1', 'Darkbloom purchase: #6']);
  for (const sg of [null, { kind: 'order', orderIds: [5] }, { kind: 'darkbloom_cost', orderIds: [5], exact: true }] as (Suggestion | null)[]) assert.deepEqual(darkbloomPurchaseOptions(sg), []);
});

test('a single order, return, transfer or pair is one plain Accept; a single order or return names itself', () => {
  for (const [sg, label] of [
    [{ kind: 'order', orderIds: [5] }, 'Accept #5'], [{ kind: 'transfer', txnId: 9 }, 'Accept'], [{ kind: 'pair', txnId: 9 }, 'Accept'],
    [{ kind: 'darkbloom_cost', orderIds: [5], exact: true }, 'Accept #5 as Darkbloom cost'],
    [{ kind: 'personal_order', orderIds: [5], numbers: ['111-1'], exact: true }, 'Accept as personal: 111-1'],
    [{ kind: 'personal_order', orderIds: [6], numbers: [null], exact: true }, 'Accept as personal: #6'],
    [{ kind: 'refund', returns: [{ returnId: 3, orderId: 5 }] }, 'Accept return #3'],
  ] as [Suggestion, string][]) {
    const o = acceptOptions(sg, fmt);
    assert.equal(o.length, 1);
    assert.deepEqual([o[0].label, o[0].body], [label, { action: 'accept' }]);
  }
});

test('several orders or returns give one option each, naming the one to link', () => {
  const o = acceptOptions({ kind: 'order', orderIds: [5, 6] }, fmt);
  assert.deepEqual(o.map(x => x.body), [{ action: 'accept', orderId: 5 }, { action: 'accept', orderId: 6 }]);
  const r = acceptOptions({ kind: 'refund', returns: [{ returnId: 1, orderId: 5 }, { returnId: 2, orderId: 6 }] }, fmt);
  assert.deepEqual(r.map(x => x.label), ['Accept return #1', 'Accept return #2']);
});

test('split sets show their total; deposit options carry their order ids', () => {
  const s = acceptOptions({ kind: 'split', orderId: 3, subsets: [[1, 2], [1, 4]], amounts: { 1: 1000, 2: 250, 4: 300 } }, fmt);
  assert.deepEqual(s.map(x => x.label), ['Accept 2 charges ($12.50)', 'Accept 2 charges ($13.00)']);
  assert.deepEqual(s[1].body, { action: 'accept', txnIds: [1, 4] });
  const d = acceptOptions({ kind: 'deposit', buyerId: null, aliased: false, options: [
    { how: 'exact', parts: [{ orderId: 7, cents: 100 }, { orderId: 8, cents: 200 }], totalCents: 300, shortfallCents: 0 },
    { how: 'exact', parts: [{ orderId: 9, cents: 300 }], totalCents: 300, shortfallCents: 0 },
  ] }, fmt);
  assert.deepEqual(d.map(x => x.label), ['Accept #7+#8', 'Accept #9']);
  assert.deepEqual(d[0].body, { action: 'accept', orderIds: [7, 8] });
  const one = acceptOptions({ kind: 'deposit', buyerId: null, aliased: false, options: [{ how: 'exact', parts: [{ orderId: 9, cents: 300 }], totalCents: 300, shortfallCents: 0 }] }, fmt);
  assert.equal(one[0].label, 'Accept 1 order');
});

test('cashback: one option is plain, several name their order', () => {
  const unit = (orderId: number) => ({ orderId, cents: 50 });
  assert.equal(acceptOptions({ kind: 'cashback', portal: false, options: [{ aggregate: true, units: [unit(1), unit(2)] }] }, fmt)[0].label, 'Accept 2 orders');
  const many = acceptOptions({ kind: 'cashback', portal: false, options: [{ aggregate: false, units: [unit(1)] }, { aggregate: false, units: [unit(2)] }] }, fmt);
  assert.deepEqual(many.map(x => x.body), [{ action: 'accept', orderId: 1 }, { action: 'accept', orderId: 2 }]);
});

test('cashback: several sets of orders each send the whole set, so sets that share an order stay apart', () => {
  const unit = (orderId: number) => ({ orderId, cents: 50 });
  const sets = acceptOptions({ kind: 'cashback', portal: false, options: [{ aggregate: true, units: [unit(1), unit(2)] }, { aggregate: true, units: [unit(1), unit(3)] }] }, fmt);
  assert.deepEqual(sets.map(x => x.body), [{ action: 'accept', orderIds: [1, 2] }, { action: 'accept', orderIds: [1, 3] }]);
  assert.deepEqual(sets.map(x => x.label), ['Accept #1+#2', 'Accept #1+#3']);
  assert.notEqual(sets[0].key, sets[1].key);
});

test('linkBody: #id is an order id, r#id a return id, t#id a bank row to pair as a transfer, anything else an order number', () => {
  assert.deepEqual(linkBody('t#407'), { action: 'transfer', partnerId: 407 });
  assert.deepEqual(linkBody(' #12 '), { action: 'link', orderId: 12 });
  assert.deepEqual(linkBody('R#7'), { action: 'link', returnId: 7 });
  assert.deepEqual(linkBody('111-222'), { action: 'link', orderNumber: '111-222' });
});

test('an account can be hidden only while it is not in the books', () => {
  assert.equal(hideRefusal({ hidden: true, creditCardId: null, ledgerAccountId: null }), null);
  assert.match(hideRefusal({ hidden: true, creditCardId: 3, ledgerAccountId: null }) ?? '', /in your books/);
  assert.match(hideRefusal({ hidden: true, creditCardId: null, ledgerAccountId: 4 }) ?? '', /in your books/);
  assert.equal(hideRefusal({ hidden: false, creditCardId: 3, ledgerAccountId: 4 }), null);
});

test('a transfer pairs two open rows of different accounts, the same amount going opposite ways', () => {
  const t = { id: 1, bankAccountId: 10, amountCents: -30000, matchStatus: 'unmatched' };
  assert.equal(transferRefusal(t, { id: 2, bankAccountId: 11, amountCents: 30000, matchStatus: 'suggested' }), null);
  assert.match(transferRefusal(t, null) ?? '', /no bank row/);
  assert.match(transferRefusal(t, { ...t }) ?? '', /other side/);
  assert.match(transferRefusal(t, { id: 2, bankAccountId: 10, amountCents: 30000, matchStatus: 'unmatched' }) ?? '', /different accounts/);
  assert.match(transferRefusal(t, { id: 2, bankAccountId: 11, amountCents: -30000, matchStatus: 'unmatched' }) ?? '', /same amount/);
  assert.match(transferRefusal(t, { id: 2, bankAccountId: 11, amountCents: 40700, matchStatus: 'unmatched' }) ?? '', /same amount/);
  assert.match(transferRefusal(t, { id: 2, bankAccountId: 11, amountCents: 30000, matchStatus: 'matched' }) ?? '', /already linked/);
});

test('deposit options with many orders name only what sets each apart, so the buttons are not cut off', () => {
  const a = [766, 876, 884, 896, 901, 904, 915], b = [766, 876, 884, 896, 901, 905, 915], c = [766, 876, 884, 896, 902, 904, 915];
  const all = [a, b, c];
  assert.equal(depositLabel(a, all), 'Accept 7 orders, with #901 #904');
  assert.equal(depositLabel(b, all), 'Accept 7 orders, with #901 #905');
  assert.equal(depositLabel(c, all), 'Accept 7 orders, with #902 #904');
  assert.equal(depositLabel([1, 2], [[1, 2], [3]]), 'Accept #1+#2');
  assert.equal(depositLabel([1, 2, 3, 4, 5, 6, 7, 8], [[1, 2, 3, 4, 5, 6, 7, 8], [9, 10, 11, 12]]), 'Accept 8 orders, with #1 #2 #3 …');
});

test('deposit options with a pre-scan bonus say so on the Accept button', () => {
  const opt = (orderId: number, bonusCents?: number) => ({ how: 'bonus', parts: [{ orderId, cents: 39800 }], totalCents: 39800, shortfallCents: 0, bonusCents });
  const one = acceptOptions({ kind: 'deposit', buyerId: 1, aliased: true, options: [opt(5, 5)] }, fmt);
  assert.equal(one[0].label, `Accept 1 order + ${fmt(5)} bonus`);
  const two = acceptOptions({ kind: 'deposit', buyerId: 1, aliased: true, options: [opt(5, 5), opt(6)] }, fmt);
  assert.deepEqual(two.map(x => x.label), [`Accept #5 + ${fmt(5)} bonus`, 'Accept #6']);
});

test('a deposit or cashback suggestion with no options, or a kind this build does not know, offers no buttons', () => {
  // Live: deposit suggestions saved with options: [] made the Bank page fail to render (options[0] of an empty list).
  const fmt = (c: number) => `$${(c / 100).toFixed(2)}`;
  assert.deepEqual(acceptOptions({ kind: 'deposit', buyerId: 1, aliased: true, options: [] }, fmt), []);
  assert.deepEqual(acceptOptions({ kind: 'cashback', portal: false, options: [] }, fmt), []);
  assert.deepEqual(acceptOptions({ kind: 'deposit', buyerId: 1, aliased: true } as unknown as Suggestion, fmt), []);
  assert.deepEqual(acceptOptions({ kind: 'some_new_kind' } as unknown as Suggestion, fmt), []);
});

test('order set: one option per set, sending its order ids', () => {
  const sets = [[{ orderId: 1, cents: 500 }, { orderId: 2, cents: 700 }], [{ orderId: 2, cents: 700 }, { orderId: 3, cents: 500 }]];
  assert.deepEqual(acceptOptions({ kind: 'order_set', sets: [sets[0]], exact: true }, fmt).map(x => [x.label, x.body]), [['Accept 2 orders', { action: 'accept', orderIds: [1, 2] }]]);
  assert.deepEqual(acceptOptions({ kind: 'order_set', sets, exact: false }, fmt).map(x => x.label), ['Accept #1+#2', 'Accept #2+#3']);
});
