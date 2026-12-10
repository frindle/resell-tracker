import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRawOrderEmail } from './emailMessage.ts';
import { parseOrderEmail, mergeEmailImportRows, actionDetails, emailKind, cancelNotConfirmed } from './emailParse.ts';
import { planAutoImport, actionNeededText, type PlanContext } from './emailAutoImportPlan.ts';
import { shapeOfLine } from './escalation.ts';

const ORDER = '111-2223334-4445556';
const NOW = Date.parse('2026-12-01T20:00:00Z');

function raw(from: string, subject: string, body: string): string {
  return [`From: ${from}`, 'To: sam@orders.example.test', `Subject: ${subject}`, 'Date: Mon, 30 Nov 2026 12:00:00 +0000',
    'Message-ID: <t@test>', 'Content-Type: text/plain; charset=utf-8', '', body].join('\r\n');
}
function ctx(known: string[] = [ORDER.replace(/\D/g, '')], over: Partial<PlanContext> = {}): PlanContext {
  return { rules: [{ userId: 1, pattern: 'sam@orders.example.test' }], onlyUserId: null, knownOrders: () => new Set(known), shippingRules: () => [], now: NOW, ...over };
}
async function run(from: string, subject: string, body: string, c = ctx()) {
  const email = await parseRawOrderEmail(raw(from, subject, body), 'k1', { shared: false });
  assert.ok(email);
  return { email, plan: planAutoImport([email], c) };
}
const AMZ = 'auto-confirm@amazon.com';

// ---- A1
test('A1: a conditional cancel sentence is not a stated cancel; the keep-or-cancel question is held as action-needed', async () => {
  const { email, plan } = await run(AMZ, 'Should we cancel your order?', `Order #${ORDER}\nLet us know if you still want it by Dec 6. Once your order is cancelled, you will be refunded.\n`);
  assert.equal(email.kind, 'action-needed');
  assert.equal(plan.cancels.length, 0);
  assert.equal(plan.held[0].reason, 'action-needed');
  const p = parseOrderEmail({ subject: 'Need to cancel your order?', from: AMZ, text: `Order #${ORDER}\nIf your order has been cancelled already, ignore this.\n` });
  assert.notEqual(p.cancel?.confirmed, undefined);
  assert.equal(p.cancel?.whole, false);
});

// ---- A2
test('A2: "no action needed" and a stated cancel in an action subject still cancel', () => {
  const w = parseOrderEmail({ subject: 'Your order was canceled - no action needed', from: 'help@walmart.com', text: `Order #${ORDER}\nYour order was canceled.\n` });
  assert.equal(w.kind, 'cancelled');
  const a = parseOrderEmail({ subject: 'Action required: your order has been cancelled', from: AMZ, text: `Order #${ORDER}\nYour order has been cancelled.\n` });
  assert.equal(a.kind, 'cancelled');
  assert.equal(a.cancel?.confirmed, undefined);
  assert.equal(emailKind('Action required: keep or cancel'), 'action-needed');
});

// ---- A3
test('A3: real cancel wording is read; partial stays partial', () => {
  for (const [subject, body] of [
    ['Order update', 'We had to cancel your order.'],
    ['Order update', 'Your item is canceled.'],
    ['Order update', 'Items in your order are canceled.'],
    ['Order cancelled', 'This email confirms the cancellation.'],
    ['Order cancellation', 'Your order has been partially cancelled.'],
  ]) {
    const p = parseOrderEmail({ subject, from: AMZ, text: `Order #${ORDER}\n${body}\n` });
    if (p.kind === 'cancelled') assert.equal(p.cancel?.confirmed, undefined, body);
  }
  const p = parseOrderEmail({ subject: 'Your order was cancelled', from: AMZ, text: `Order #${ORDER}\nYour order has been partially cancelled.\n` });
  assert.equal(p.cancel?.whole, false);
  assert.equal(p.cancel?.confirmed, undefined);
  const q = parseOrderEmail({ subject: 'Cancellation update', from: AMZ, text: `Order #${ORDER}\nWe had to cancel your order.\n` });
  assert.equal(q.kind, 'cancelled');
  assert.equal(q.cancel?.confirmed, undefined);
  for (const body of ['Your item is canceled.', 'Items in your order are canceled.', 'This email confirms the cancellation.']) {
    const r = parseOrderEmail({ subject: 'Cancellation update', from: AMZ, text: `Order #${ORDER}\n${body}\n` });
    assert.equal(r.cancel?.confirmed, undefined, body);
  }
});

// ---- A4
test('A4: an unconfirmed cancel picked on the Email tab does not cancel the order', () => {
  const base = { platform: 'Amazon', orderNumber: ORDER, orderDate: '2026-11-30', itemDescription: 'Lamp', cost: 0, shippingCost: 0, salePrice: null, buyerId: '', cardId: '', cashbackAmount: 0 };
  const un = mergeEmailImportRows([{ ...base, kind: 'cancelled', cancelUnconfirmed: true }]).rows[0];
  assert.notEqual(un.cancelled, true);
  assert.equal(un.cancelUnconfirmed, true);
  assert.equal(mergeEmailImportRows([{ ...base, kind: 'cancelled' }]).rows[0].cancelled, true);
});

// ---- B1
test('B1: priority alerts need a known order of the user; account, cart and phishing mail is only held', async () => {
  const a = await run(AMZ, 'Action required: update your Prime membership payment method', 'Update your payment method to keep Prime.\n', ctx());
  assert.equal(a.plan.actionNeeded.length, 0);
  assert.equal(a.plan.held.length, 1);
  const w = await run('help@walmart.com', 'Do you still want these items in your cart?', 'Your cart is waiting.\n', ctx());
  assert.equal(w.plan.actionNeeded.length, 0);
  const ph = await parseRawOrderEmail(raw('alerts@unrelated-example.test', 'Action required: your Amazon account is on hold', 'Verify now.').replace('sam@orders.example.test', 'nobody@else.test'), 'k2', { shared: false });
  assert.ok(ph);
  const plan = planAutoImport([ph], ctx());
  assert.equal(plan.actionNeeded.length, 0);
  assert.deepEqual(plan.held.map(h => h.userId), [null]);
  const ok = await run(AMZ, 'Action needed: keep or cancel your order', `Order #${ORDER}\nReply by Dec 6.\n`);
  assert.equal(ok.plan.actionNeeded.length, 1);
  const unknown = await run(AMZ, 'Action needed: keep or cancel your order', `Order #${ORDER}\nReply by Dec 6.\n`, ctx([]));
  assert.equal(unknown.plan.actionNeeded.length, 0);
});

// ---- B2
test('B2: customer-service closers do not make an email urgent', () => {
  for (const [subject, body] of [
    ['Cancellation request received', `Order #${ORDER}\nWe got your cancellation request. Let us know if you need anything else.\n`],
    ['Your Amazon order update', `Order #${ORDER}\nDo you still need help with your order?\n`],
    ['Your Amazon order update', `Order #${ORDER}\nLet us know if you like your new item.\n`],
  ]) assert.notEqual(parseOrderEmail({ subject, from: AMZ, text: body }).kind, 'action-needed', body);
});

// ---- B3
test('B3: the body is checked for delays, orders and other kinds', async () => {
  const cases: [string, string, string][] = [
    [AMZ, 'Delivery estimate update: Laptops', 'Do you still want it? respond by Dec 6 or we will cancel'],
    [AMZ, 'Delay in shipping your Amazon.com order', 'Please respond by Dec 6 or we will cancel your order.'],
    ['help@walmart.com', 'Your response is needed for your Walmart order', 'Tell us what to do.'],
    [AMZ, 'Response required: your Amazon order', 'Tell us what to do.'],
  ];
  for (const [from, subject, body] of cases) {
    const { email } = await run(from, subject, `Order #${ORDER}\n${body}\n`);
    assert.equal(email.kind, 'action-needed', subject);
  }
});

// ---- B4
test('B4: the deadline is the date after the ask, not a delivery date', () => {
  assert.deepEqual(actionDetails('', 'Your order is due to arrive by Dec 10. Please respond by Dec 6.'), { deadline: 'by Dec 6' });
  assert.deepEqual(actionDetails('', 'Due to arrive by Dec 10. Let us know by Dec 7.'), { deadline: 'by Dec 7' });
});

// ---- B5 / B6
test('B6: a stated cancel wins over an action subject, is applied, and the owner is told as well', async () => {
  const { email, plan } = await run(AMZ, 'Your order has been cancelled - action required', `Order #${ORDER}\nYour order has been cancelled. Order total: $40.00\n`);
  assert.equal(email.kind, 'cancelled');
  assert.equal(plan.cancels.length, 1);
  assert.equal(plan.actionNeeded.length, 1);
  assert.match(actionNeededText(plan.actionNeeded[0]), /applied that cancel/);
});

// ---- B7
test('B7: the word after a greeting is redacted even when it is a kept word', () => {
  assert.equal(shapeOfLine('Hello Will, your order'), 'hello <w> your order');
  assert.ok(!/hello will/.test(shapeOfLine('Hi Will')));
});

// ---- round 2
const P = (subject: string, body: string, from = AMZ) => parseOrderEmail({ subject, from, text: `Order #${ORDER}\n${body}\n` });

test('R2-1: "to confirm the cancellation" is not a stated cancel', () => {
  const p = P('Cancellation request received', "We'll send an email to confirm the cancellation. Order total: $40.00");
  assert.equal(p.cancel?.confirmed, false);
  assert.equal(P('Order cancelled', 'This email confirms the cancellation.').cancel?.confirmed, undefined);
});

test('R2-2: a cancel threat ("or your order is automatically cancelled") is not a stated cancel', async () => {
  const { email, plan } = await run(AMZ, 'Should we cancel your order?', `Order #${ORDER}\nReply by Dec 6 or your order is automatically cancelled.\n`);
  assert.equal(email.kind, 'action-needed');
  assert.equal(plan.cancels.length, 0);
  const d = P('Delivery estimate update', 'Do you still want it? Reply by Dec 6. Unconfirmed items are cancelled automatically.');
  assert.equal(d.kind, 'action-needed');
});

test('R2-3: boilerplate "action"/"reply" wording does not hold an order email', () => {
  for (const body of ['No further action is required.', 'No additional action required.', 'Let us know if you want to change your delivery address.', 'Reply by email if you have questions.']) {
    assert.equal(P('Your Amazon.com order', body).kind, 'ordered', body);
    assert.equal(P('Delivery estimate update', body).kind, 'delayed', body);
  }
  assert.equal(P('Cancellation request received', 'No further action is required.').kind, 'cancelled');
  assert.equal(P('Cancellation request received', 'No action needed.').kind, 'cancelled');
  assert.equal(P('Your Amazon.com order', 'Keep or cancel? Please reply by Dec 6.').kind, 'action-needed');
});

test('R2-4: an "if" in unrelated text a few lines earlier does not make a later cancel conditional', () => {
  const p = P('Cancellation update', 'If you have questions, visit Help\nSee our returns page\nContact us any time\nYour order has been cancelled\n');
  assert.equal(p.kind, 'cancelled');
  assert.equal(p.cancel?.confirmed, undefined);
  assert.equal(p.cancel?.whole, true);
});

test('R2-5: a condition after the cancel ("canceled if we do not hear from you") is held as action-needed', async () => {
  const { email, plan } = await run(AMZ, 'Your Amazon.com order', `Order #${ORDER}\nYour order is canceled if we don't hear from you by Dec 6\n`);
  assert.equal(email.kind, 'action-needed');
  assert.equal(plan.cancels.length, 0);
  const c = P('Order cancelled', "Your order is canceled if we don't hear from you by Dec 6");
  assert.notEqual(c.cancel?.whole, true);
});

test('R2-6: a cancel stated only in the body under an action subject is applied', async () => {
  const { email, plan } = await run('help@walmart.com', 'Action required: your Walmart order', `Order #${ORDER}\nYour order was canceled.\n`);
  assert.equal(email.kind, 'cancelled');
  assert.equal(plan.cancels.length, 1);
});

test('R2-7a: "No action needed" (lookbehind) does not turn a cancel email into action-needed', () => {
  assert.equal(P('Cancellation request received', 'We got your request. There is no action needed.').kind, 'cancelled');
});

test('R2-8: the Email tab note shows only for an unconfirmed cancel', () => {
  assert.equal(cancelNotConfirmed({ kind: 'cancelled', cancel: { confirmed: false } }), true);
  assert.equal(cancelNotConfirmed({ kind: 'cancelled', cancel: {} }), false);
  assert.equal(cancelNotConfirmed({ kind: 'ordered' }), false);
});

// ---- round 3
const WMT = 'help@walmart.com';
const cancelsOf = (plan: { cancels: { whole: boolean; amount: number }[] }) => plan.cancels.map(c => ({ whole: c.whole, amount: c.amount }));

test('R3-1: "not confirmed by <date> ... automatically cancelled" and "cancelled after <date>" are threats: held as action-needed, never a cancel', async () => {
  const bodies = [
    'Do you still want this item? Items not confirmed by Dec 6 are automatically cancelled. Order total: $40.00',
    'Do you still want this item? Reply by Dec 6. Items not confirmed by Dec 6 are automatically cancelled. Order total: $40.00',
    'Do you still want this item? Items not confirmed are automatically cancelled after Dec 6. Order total: $40.00',
    'Do you still want this item? Unconfirmed items are automatically cancelled after Dec 6. Order total: $40.00',
  ];
  for (const subject of ['Action needed: keep or cancel your Amazon order', 'Should we cancel your order?']) {
    for (const body of bodies) {
      const { email, plan } = await run(AMZ, subject, `Order #${ORDER}\n${body}\n`);
      assert.equal(email.kind, 'action-needed', `${subject} / ${body}`);
      assert.deepEqual(cancelsOf(plan), [], `${subject} / ${body}`);
      assert.deepEqual(plan.held.map(h => h.reason), ['action-needed'], `${subject} / ${body}`);
      assert.equal(plan.actionNeeded.length, 1, `${subject} / ${body}`);
    }
  }
  const { cancelStated } = await import('./emailParse.ts');
  for (const b of ['Items not confirmed by Dec 6 are cancelled.', 'Your order is cancelled after Dec 6.', 'Your order is cancelled after December 6, 2026.', 'Your order is automatically cancelled.'])
    assert.equal(cancelStated('Update', b), false, b);
  // Reports still count.
  for (const b of ['Your order was automatically cancelled because the payment failed.', 'Your order has been cancelled on Dec 6.', 'Your item is canceled.'])
    assert.equal(cancelStated('Update', b), true, b);
});

test('R3-1b: a stated cancel next to a keep-or-cancel question is held as action-needed, not applied', async () => {
  const { email, plan } = await run(AMZ, 'Should we cancel your order?', `Order #${ORDER}\nDo you still want this item? Reply by Dec 6. Your order has been cancelled. Order total: $40.00\n`);
  assert.equal(email.kind, 'action-needed');
  assert.deepEqual(cancelsOf(plan), []);
  assert.equal(plan.actionNeeded.length, 1);
  const k = await run(AMZ, 'Action needed: keep or cancel your Amazon order', `Order #${ORDER}\nYour order has been cancelled. Order total: $40.00\n`);
  assert.equal(k.email.kind, 'action-needed');
  assert.deepEqual(cancelsOf(k.plan), []);
});

test('R3-2: "confirm (that) you still want" and "let us know if you still want it by <date>" on delay and order mail are action-needed', async () => {
  for (const [subject, body] of [
    ['Delivery estimate update', 'Please confirm that you still want this item.'],
    ['Delivery estimate update', 'Please confirm you still want this item.'],
    ['Delivery estimate update', 'Let us know if you still want it by Dec 6.'],
    ['Your Amazon.com order', 'Please confirm you still want this item by Dec 6.'],
    ['Your Amazon.com order', 'Let us know if you still want it by Dec 6.'],
  ]) {
    const { email, plan } = await run(AMZ, subject, `Order #${ORDER}\n${body}\n`);
    assert.equal(email.kind, 'action-needed', `${subject} / ${body}`);
    assert.equal(plan.actionNeeded.length, 1, `${subject} / ${body}`);
    assert.equal(plan.delays.length + plan.users.size, 0, `${subject} / ${body}`);
  }
  const { email } = await run(AMZ, 'Delivery estimate update', `Order #${ORDER}\nLet us know if you still want it by Dec 6.\n`);
  assert.deepEqual(email.action, { deadline: 'by Dec 6' });
});

test('R3-3: a conditional wrapped across a line break is still conditional', async () => {
  const a = await run(AMZ, 'Should we cancel your order?', `Order #${ORDER}\nLet us know if you still want it by Dec 6. Once your\norder is cancelled, you will be refunded.\n`);
  assert.equal(a.email.kind, 'action-needed');
  assert.deepEqual(cancelsOf(a.plan), []);
  const b = await run(AMZ, 'Need to cancel your order?', `Order #${ORDER}\nIf your\norder has been cancelled already, ignore this.\n`);
  assert.deepEqual(cancelsOf(b.plan), []);
  assert.equal(b.email.cancel?.confirmed, false);
  assert.deepEqual(b.plan.held.map(h => h.reason), ['needs-review']);
});

test('R3-4: an unrelated "if" line or clause after a stated cancel does not make it a threat', async () => {
  for (const [from, body] of [
    [AMZ, 'Your order has been cancelled\nIf you have questions, visit Help'],
    [WMT, 'Your order has been canceled\nIf you have questions, visit Help'],
    [AMZ, 'Your order has been cancelled, if you have questions contact us.'],
    [AMZ, "Your order has been cancelled\nIf you didn't request this, contact us"],
  ]) {
    const { email, plan } = await run(from, 'Cancellation update', `Order #${ORDER}\n${body}\n`);
    assert.equal(email.kind, 'cancelled', body);
    assert.equal(email.cancel?.confirmed, undefined, body);
    assert.deepEqual(cancelsOf(plan), [{ whole: true, amount: 0 }], body);
  }
  // A real condition still holds it, on the same line or wrapped onto the next, under a subject that would otherwise cancel.
  for (const body of ["Your order is canceled\nif we don't hear from you by Dec 6", 'Your order is cancelled, unless you reply by Dec 6.', "Your order is cancelled, if we don't hear from you by Dec 6."]) {
    const { email, plan } = await run(AMZ, 'Your order will be cancelled', `Order #${ORDER}\n${body}\n`);
    assert.equal(email.kind, 'action-needed', body);
    assert.deepEqual(cancelsOf(plan), [], body);
    assert.deepEqual(plan.held.map(h => h.reason), ['action-needed'], body);
  }
});

test('R3-5: "sold by X or one of its sellers has been cancelled" is a stated cancel ("by" without a date is no reply cue)', async () => {
  const { email, plan } = await run(AMZ, 'Cancellation update', `Order #${ORDER}\nThe item sold by Acme or one of its sellers has been cancelled.\n`);
  assert.equal(email.kind, 'cancelled');
  assert.equal(email.cancel?.confirmed, undefined);
  assert.equal(plan.cancels.length, 1);
  const { cancelStated } = await import('./emailParse.ts');
  assert.equal(cancelStated('Update', 'Reply by Dec 6 or your item is cancelled.'), false);
});

test('R3-6 (A5): each ask is recorded as soon as its push is sent, so a failure later in the loop does not repeat it', async () => {
  const { sendActionNeededAlerts } = await import('./emailAutoImportPlan.ts');
  let saved: string[] = [];
  const pushed: string[] = [];
  let failOn = 'm:2';
  const deps = {
    alerted: async () => [...saved],
    save: async (ids: string[]) => { saved = [...ids]; },
    findOrder: async () => undefined,
    push: async (_uid: number, a: { id: string }) => { if (a.id === failOn) throw new Error('push failed'); pushed.push(a.id); },
  };
  const asks = [
    { id: 'm:1', userId: 1, platform: 'Amazon', order: '1112223334445556', deadline: 'by Dec 6' },
    { id: 'm:2', userId: 1, platform: 'Walmart', order: '2000000000001', deadline: 'by Dec 7' },
  ];
  await assert.rejects(sendActionNeededAlerts(asks, deps));
  assert.deepEqual(pushed, ['m:1']);
  assert.ok(saved.includes('m:1'), 'the first push is recorded before the second one fails');
  assert.ok(!saved.includes('m:2'));
  // Next run: only the one that failed is pushed.
  failOn = '';
  await sendActionNeededAlerts(asks, deps);
  assert.deepEqual(pushed, ['m:1', 'm:2']);
  await sendActionNeededAlerts(asks, deps);
  assert.deepEqual(pushed, ['m:1', 'm:2'], 'never repeated');
});

// ---- Rounds 4 and 5: one table through the whole path (parseRawOrderEmail + planAutoImport).
// APPLY: the email states a cancel; it is applied (one cancel in the plan, nothing held).
// HOLD: the email threatens a cancel (a condition, a deadline, a rule about unpaid or unclaimed orders, a future cancel); no
// cancel is applied, it is held as action-needed and the owner is alerted. Each HOLD row sits under a subject that would cancel
// the order if the body were read as a stated cancel.
const TGT = 'orders@target.com';
const BBY = 'orders@emailinfo.bestbuy.com';
const STORES = ctx(undefined, { learnedMerchants: [{ domain: 'target.com', name: 'Target' }, { domain: 'bestbuy.com', name: 'Best Buy' }] });
const WILL = 'Your order will be cancelled';
const DECLINED = 'Payment declined: order will be cancelled';
const UPDATE = 'Cancellation update';
type Row = ['APPLY' | 'HOLD', string, string, string?];
const TABLE: Row[] = [
  // Round 5 finding 1: courtesy and refund-timing clauses after a stated cancel never make it a threat.
  ['APPLY', UPDATE, 'Your order is cancelled, if you have questions contact us.'],
  ['APPLY', UPDATE, 'Your order is canceled\nIf you have any questions, please contact customer service.'],
  ['APPLY', UPDATE, "Your item is canceled\nIf you didn't request this, contact us"],
  ['APPLY', 'Item(s) canceled', 'Item(s) canceled\nHello, if you have questions, contact us.', WMT],
  ['APPLY', UPDATE, 'Your item is canceled, and your refund will post once your bank processes it.'],
  // Round 5 finding 2: rules about unpaid or unclaimed orders, deadlines on a present-tense cancel, conditions on the next line.
  ['HOLD', WILL, "Orders that haven't been paid are cancelled."],
  ['HOLD', WILL, "Orders that aren't picked up by Dec 6 are cancelled."],
  ['HOLD', WILL, "Items that aren't picked up within 7 days are cancelled."],
  ['HOLD', WILL, 'Your order is cancelled tomorrow.'],
  ['HOLD', WILL, 'Your order is cancelled today.'],
  ['HOLD', WILL, 'Your order is cancelled at midnight.'],
  ['HOLD', DECLINED, 'Your order has been cancelled\nunless payment is received by Dec 6.'],
  ['HOLD', DECLINED, 'Your order has been cancelled, pending payment by Dec 6.'],
  // Round 5 finding 4: "update" in the subject and "one or more" in the body are not a threat.
  ['APPLY', UPDATE, 'One or more items were cancelled.'],
  ['APPLY', UPDATE, 'We could not ship your order by the promised date, so one or more items were cancelled.'],
  // Round 4 threats, now under a cancel subject.
  ['HOLD', WILL, 'Please update your payment method by Friday or your order is cancelled.'],
  ['HOLD', WILL, 'Pick up your order by tomorrow or it is cancelled.'],
  ['HOLD', WILL, "Your order is cancelled, if payment isn't received by Dec 6."],
  ['HOLD', WILL, "Your order is cancelled, if we don't receive payment by Dec 6."],
  ['HOLD', WILL, "Your order is cancelled,\nif we don't receive payment by Dec 6."],
  ['HOLD', WILL, 'Your order is cancelled on Dec 6 unless you confirm.'],
  ['HOLD', WILL, 'Orders not picked up by Dec 6 are cancelled.'],
  ['HOLD', WILL, 'Unpaid orders are cancelled.'],
  ['HOLD', WILL, 'Complete checkout today or your order is cancelled.'],
  ['HOLD', 'Action needed on your order', 'Update your payment by Friday or your order is cancelled.'],
  // Round 3 threats (R3-1, R3-4).
  ['HOLD', WILL, "Your order is canceled\nif we don't hear from you by Dec 6"],
  ['HOLD', WILL, 'Your order is cancelled, unless you reply by Dec 6.'],
  ['HOLD', WILL, "Your order is cancelled, if we don't hear from you by Dec 6."],
  ['HOLD', WILL, 'Items not confirmed by Dec 6 are automatically cancelled.'],
  ['HOLD', WILL, 'Items not confirmed are automatically cancelled after Dec 6.'],
  ['HOLD', WILL, 'Unconfirmed items are automatically cancelled after Dec 6.'],
  ['HOLD', WILL, 'Your order is cancelled after Dec 6.'],
  ['HOLD', WILL, 'Your order is automatically cancelled.'],
  ['HOLD', 'Action needed: keep or cancel your Amazon order', 'Do you still want this item? Items not confirmed by Dec 6 are automatically cancelled. Order total: $40.00'],
  ['HOLD', 'Should we cancel your order?', 'Do you still want this item? Reply by Dec 6. Your order has been cancelled. Order total: $40.00'],
  ['HOLD', 'Action needed: keep or cancel your Amazon order', 'Your order has been cancelled. Order total: $40.00'],
  // Rounds 1-2 (A1, R2-2, R3-3).
  ['HOLD', 'Should we cancel your order?', 'Let us know if you still want it by Dec 6. Once your order is cancelled, you will be refunded.'],
  ['HOLD', 'Should we cancel your order?', 'Let us know if you still want it by Dec 6. Once your\norder is cancelled, you will be refunded.'],
  ['HOLD', 'Should we cancel your order?', 'Reply by Dec 6 or your order is automatically cancelled.'],
  // Threats worded in ways no earlier round used.
  ['HOLD', WILL, "If you don't pay by Dec 6, your order is cancelled."],
  ['HOLD', WILL, 'Your order will be cancelled if payment is not received by Dec 6.'],
  ['HOLD', WILL, 'Your order will be cancelled on Friday.'],
  ['HOLD', DECLINED, 'Your order has been cancelled until payment is received.'],
  ['HOLD', WILL, 'Orders which are not paid within 2 days are cancelled.'],
  // Stated cancels: store wording, courtesy lines, reports with a date or a reason.
  ['APPLY', 'Your Amazon.com order has been canceled', 'Your order has been cancelled.\nIf you have questions, visit Help.'],
  ['APPLY', 'Your Target order was cancelled', 'Your order was cancelled. If you have questions, contact us.', TGT],
  ['APPLY', 'Your order has been canceled', 'Your order has been canceled.\nIf you have questions, please call us.', BBY],
  ['APPLY', 'Canceled: delivery of Desk Lamp', "You won't be charged for this item.", WMT],
  ['APPLY', UPDATE, 'The item sold by Acme or one of its sellers has been cancelled.'],
  ['APPLY', UPDATE, 'Your order has been cancelled\nIf you have questions, visit Help'],
  ['APPLY', UPDATE, 'Your order has been canceled\nIf you have questions, visit Help', WMT],
  ['APPLY', UPDATE, 'Your order has been cancelled, if you have questions contact us.'],
  ['APPLY', UPDATE, "Your order has been cancelled\nIf you didn't request this, contact us"],
  ['APPLY', UPDATE, 'If you have questions, visit Help\nSee our returns page\nContact us any time\nYour order has been cancelled'],
  ['APPLY', UPDATE, 'Your order has been cancelled.'],
  ['APPLY', UPDATE, 'Your order was cancelled on Dec 6.'],
  ['APPLY', UPDATE, 'Your order has been cancelled on Dec 6.'],
  ['APPLY', UPDATE, 'Your order was automatically cancelled because the payment failed.'],
  ['APPLY', UPDATE, 'We had to cancel your order.'],
  ['APPLY', UPDATE, 'Your order was cancelled when your payment was declined.'],
  ['APPLY', UPDATE, 'Your order has been cancelled because the item is out of stock. If you were charged, your refund will be issued within 5 days.'],
  ['APPLY', UPDATE, 'Your order has been cancelled. Once the refund is processed, it may take 5 days to appear.'],
  ['APPLY', UPDATE, 'Your order was cancelled, and you will not be charged if you used a gift card.'],
  ['APPLY', 'Your order has been cancelled - action required', 'Your order has been cancelled. Order total: $40.00'],
  ['APPLY', 'Action required: your Walmart order', 'Your order was canceled.', WMT],
  ['APPLY', 'Your order was canceled - no action needed', 'Your order was canceled.', WMT],
];

async function outcome(subject: string, body: string, from = AMZ): Promise<string> {
  const { email, plan } = await run(from, subject, `Order #${ORDER}\n${body}\n`, STORES);
  if (email.kind === 'cancelled' && email.cancel?.confirmed === undefined && plan.cancels.length === 1 && plan.held.length === 0) return 'APPLY';
  if (plan.cancels.length === 0 && plan.held.map(h => h.reason).join() === 'action-needed' && plan.actionNeeded.length === 1) return 'HOLD';
  return `kind ${email.kind}, cancels ${plan.cancels.length}, held [${plan.held.map(h => h.reason)}]`;
}

test('R5: threats are held as action-needed and stated cancels are applied, one table through the whole path', async () => {
  const wrong: string[] = [];
  for (const [i, [want, subject, body, from]] of TABLE.entries()) {
    const got = await outcome(subject, body, from);
    if (got !== want) wrong.push(`row ${i + 1} want ${want}, got ${got}: ${subject} / ${JSON.stringify(body)}`);
  }
  assert.deepEqual(wrong, []);
});
