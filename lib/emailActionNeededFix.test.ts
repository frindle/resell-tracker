import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRawOrderEmail } from './emailMessage.ts';
import { parseOrderEmail, mergeEmailImportRows, actionDetails, emailKind, cancelNotConfirmed, cancelStated, cancelThreatened } from './emailParse.ts';
import { planAutoImport, actionNeededText, resolveHeldCancel, cancelAction, sendActionNeededAlerts, type PlanContext, type ActionNeededEmail } from './emailAutoImportPlan.ts';
import { heldAsk, triageCandidates, triageMatched, guardRefund, redactForTriage } from './inboxTriage.ts';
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

// ---- A2 (round 6: an action subject is the store asking, even next to a stated cancel)
test('A2: "no action needed" after the store\'s cancel subject still cancels; an action subject is held as action-needed', () => {
  const w = parseOrderEmail({ subject: 'Your order was canceled - no action needed', from: 'help@walmart.com', text: `Order #${ORDER}\nYour order was canceled.\n` });
  assert.equal(w.kind, 'cancelled');
  assert.equal(w.cancel?.confirmed, undefined);
  const a = parseOrderEmail({ subject: 'Action required: your order has been cancelled', from: AMZ, text: `Order #${ORDER}\nYour order has been cancelled.\n` });
  assert.equal(a.kind, 'action-needed');
  assert.equal(emailKind('Action required: keep or cancel'), 'action-needed');
});

// ---- A3
test('A3: real cancel wording is read; partial stays partial', () => {
  // Under the store's own cancel subject each is applied.
  for (const body of ['We had to cancel your order.', 'Your item is canceled.', 'Items in your order are canceled.', 'This email confirms the cancellation.']) {
    const p = parseOrderEmail({ subject: 'Your order has been cancelled', from: AMZ, text: `Order #${ORDER}\n${body}\n` });
    assert.equal(p.kind, 'cancelled', body);
    assert.equal(p.cancel?.confirmed, undefined, body);
  }
  assert.equal(parseOrderEmail({ subject: 'Order cancelled', from: AMZ, text: `Order #${ORDER}\nThis email confirms the cancellation.\n` }).cancel?.confirmed, undefined);
  // Round 6: under a subject that is not the store's cancel subject the same wording is not applied (later mail or triage settles it).
  for (const [subject, body] of [
    ['Order update', 'We had to cancel your order.'],
    ['Order update', 'Your item is canceled.'],
    ['Cancellation update', 'We had to cancel your order.'],
    ['Cancellation update', 'Items in your order are canceled.'],
    ['Cancellation update', 'This email confirms the cancellation.'],
  ]) {
    const p = parseOrderEmail({ subject, from: AMZ, text: `Order #${ORDER}\n${body}\n` });
    if (p.kind === 'cancelled') assert.equal(p.cancel?.confirmed, false, `${subject} / ${body}`);
  }
  // Partial wording stays partial: item-level handling, never the whole order.
  const p = parseOrderEmail({ subject: 'Your order was cancelled', from: AMZ, text: `Order #${ORDER}\nYour order has been partially cancelled.\n` });
  assert.equal(p.cancel?.whole, false);
  assert.equal(p.cancel?.partial, true);
  assert.equal(p.cancel?.confirmed, undefined);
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

// ---- B5 / B6 (round 6: an action subject is never applied as a cancel)
test('B6: a stated cancel under an action subject is the store asking: held as action-needed, not applied, the owner is told', async () => {
  const { email, plan } = await run(AMZ, 'Your order has been cancelled - action required', `Order #${ORDER}\nYour order has been cancelled. Order total: $40.00\n`);
  assert.equal(email.kind, 'action-needed');
  assert.equal(plan.cancels.length, 0);
  assert.equal(plan.actionNeeded.length, 1);
  assert.match(actionNeededText(plan.actionNeeded[0]), /did not change the order/);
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
  const body = 'If you have questions, visit Help\nSee our returns page\nContact us any time\nYour order has been cancelled\n';
  const p = P('Your order has been cancelled', body);
  assert.equal(p.kind, 'cancelled');
  assert.equal(p.cancel?.confirmed, undefined);
  assert.equal(p.cancel?.whole, true);
  // Round 6: not the store's cancel subject, so not applied.
  assert.equal(P('Cancellation update', body).cancel?.confirmed, false);
});

test('R2-5: a condition after the cancel ("canceled if we do not hear from you") is held as action-needed', async () => {
  const { email, plan } = await run(AMZ, 'Your Amazon.com order', `Order #${ORDER}\nYour order is canceled if we don't hear from you by Dec 6\n`);
  assert.equal(email.kind, 'action-needed');
  assert.equal(plan.cancels.length, 0);
  const c = P('Order cancelled', "Your order is canceled if we don't hear from you by Dec 6");
  assert.notEqual(c.cancel?.whole, true);
});

test('R2-6: a cancel stated only in the body under an action subject is held as action-needed (round 6), never applied', async () => {
  const { email, plan } = await run('help@walmart.com', 'Action required: your Walmart order', `Order #${ORDER}\nYour order was canceled.\n`);
  assert.equal(email.kind, 'action-needed');
  assert.equal(plan.cancels.length, 0);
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
  // Round 6: a date in the cancel sentence ("cancelled on Dec 6") may still be to come, so it is not a stated cancel either.
  for (const b of ['Items not confirmed by Dec 6 are cancelled.', 'Your order is cancelled after Dec 6.', 'Your order is cancelled after December 6, 2026.', 'Your order is automatically cancelled.', 'Your order has been cancelled on Dec 6.'])
    assert.equal(cancelStated('Update', b), false, b);
  // Reports still count.
  for (const b of ['Your order was automatically cancelled because the payment failed.', 'Your item is canceled.'])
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
    const { email, plan } = await run(from, 'Your order has been cancelled', `Order #${ORDER}\n${body}\n`);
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
  const { email, plan } = await run(AMZ, 'Your Amazon.com order has been canceled', `Order #${ORDER}\nThe item sold by Acme or one of its sellers has been cancelled.\n`);
  assert.equal(email.kind, 'cancelled');
  assert.equal(email.cancel?.confirmed, undefined);
  assert.equal(plan.cancels.length, 1);
  const { cancelStated } = await import('./emailParse.ts');
  assert.equal(cancelStated('Update', 'Reply by Dec 6 or your item is cancelled.'), false);
});

test('R3-6 (A5): each ask is recorded as soon as its push is sent, so a failure later in the loop does not repeat it', async () => {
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

// ---- Rounds 4 to 6: one table through the whole path (parseRawOrderEmail + planAutoImport).
// APPLY: the store's own stated-cancel email; it is applied (one cancel in the plan, not partial, nothing held).
// PART: the store's own stated cancel of some items: one cancel marked partial, applied to the named items only (item-level
// handling, applyPartialCancel), never the whole order; nothing held.
// ASK: a threat (a condition, a deadline or time, a rule about unpaid or unclaimed orders, a future cancel) under a cancel,
// payment, action or pickup subject: no cancel, held as action-needed and the owner is alerted.
// REVIEW: a cancel word but not applied: not the store's own cancel subject, a store learned on the Email tab, a reply or
// forward, a negation, question, undo or date. No cancel, held as needs-review; later mail (resolveHeldCancel) or inbox triage
// settles it.
// IMPORT: order, shipping and delivery mail, imported as on main. DELAY: a delay email.
// Rows marked "r6: was APPLY" changed in round 6 (the strict per-store rule); "r8: was ..." in round 8 (Target, Best Buy and
// Sam's Club templates).
const TGT = 'orders@target.com';
const BBY = 'orders@emailinfo.bestbuy.com';
const COST = 'orders@costco.com';
const SAMS = 'noreply@samsclub.com';
const INST = 'orders@instacart.com';
const WORD = '2000123456789';
const STORES = ctx([ORDER.replace(/\D/g, ''), WORD], {
  learnedMerchants: [{ domain: 'target.com', name: 'Target' }, { domain: 'bestbuy.com', name: 'Best Buy' }, { domain: 'samsclub.com', name: 'Sams Club' }, { domain: 'instacart.com', name: 'Instacart' }],
});
const WILL = 'Your order will be cancelled';
const DECLINED = 'Payment declined: order will be cancelled';
const UPDATE = 'Cancellation update';
const TPL = 'Your order has been cancelled';
type Want = 'APPLY' | 'PART' | 'ASK' | 'REVIEW' | 'IMPORT' | 'DELAY';
// want, subject, body, from (default Amazon), content type (default text/plain)
type Row = [Want, string, string, string?, string?];
const TABLE: Row[] = [
  // Round 5 finding 1: courtesy and refund-timing clauses after a stated cancel never make it a threat (under the store's cancel
  // subject: see TWINS; under 'Cancellation update' it is not applied since round 6).
  ['REVIEW', UPDATE, 'Your order is cancelled, if you have questions contact us.'], // r6: was APPLY
  ['REVIEW', UPDATE, 'Your order is canceled\nIf you have any questions, please contact customer service.'], // r6: was APPLY
  ['REVIEW', UPDATE, "Your item is canceled\nIf you didn't request this, contact us"], // r6: was APPLY
  ['APPLY', 'Item(s) canceled', 'Item(s) canceled\nHello, if you have questions, contact us.', WMT],
  ['REVIEW', UPDATE, 'Your item is canceled, and your refund will post once your bank processes it.'], // r6: was APPLY
  // Round 5 finding 2: rules about unpaid or unclaimed orders, deadlines on a present-tense cancel, conditions on the next line.
  ['ASK', WILL, "Orders that haven't been paid are cancelled."],
  ['ASK', WILL, "Orders that aren't picked up by Dec 6 are cancelled."],
  ['ASK', WILL, "Items that aren't picked up within 7 days are cancelled."],
  ['ASK', WILL, 'Your order is cancelled tomorrow.'],
  ['ASK', WILL, 'Your order is cancelled today.'],
  ['ASK', WILL, 'Your order is cancelled at midnight.'],
  ['ASK', DECLINED, 'Your order has been cancelled\nunless payment is received by Dec 6.'],
  ['ASK', DECLINED, 'Your order has been cancelled, pending payment by Dec 6.'],
  // Round 5 finding 4: "update" in the subject and "one or more" in the body are not a threat.
  ['REVIEW', UPDATE, 'One or more items were cancelled.'], // r6: was APPLY
  ['REVIEW', UPDATE, 'We could not ship your order by the promised date, so one or more items were cancelled.'], // r6: was APPLY
  // Round 4 threats, now under a cancel subject.
  ['ASK', WILL, 'Please update your payment method by Friday or your order is cancelled.'],
  ['ASK', WILL, 'Pick up your order by tomorrow or it is cancelled.'],
  ['ASK', WILL, "Your order is cancelled, if payment isn't received by Dec 6."],
  ['ASK', WILL, "Your order is cancelled, if we don't receive payment by Dec 6."],
  ['ASK', WILL, "Your order is cancelled,\nif we don't receive payment by Dec 6."],
  ['ASK', WILL, 'Your order is cancelled on Dec 6 unless you confirm.'],
  ['ASK', WILL, 'Orders not picked up by Dec 6 are cancelled.'],
  ['ASK', WILL, 'Unpaid orders are cancelled.'],
  ['ASK', WILL, 'Complete checkout today or your order is cancelled.'],
  ['ASK', 'Action needed on your order', 'Update your payment by Friday or your order is cancelled.'],
  // Round 3 threats (R3-1, R3-4).
  ['ASK', WILL, "Your order is canceled\nif we don't hear from you by Dec 6"],
  ['ASK', WILL, 'Your order is cancelled, unless you reply by Dec 6.'],
  ['ASK', WILL, "Your order is cancelled, if we don't hear from you by Dec 6."],
  ['ASK', WILL, 'Items not confirmed by Dec 6 are automatically cancelled.'],
  ['ASK', WILL, 'Items not confirmed are automatically cancelled after Dec 6.'],
  ['ASK', WILL, 'Unconfirmed items are automatically cancelled after Dec 6.'],
  ['ASK', WILL, 'Your order is cancelled after Dec 6.'],
  ['ASK', WILL, 'Your order is automatically cancelled.'],
  ['ASK', 'Action needed: keep or cancel your Amazon order', 'Do you still want this item? Items not confirmed by Dec 6 are automatically cancelled. Order total: $40.00'],
  ['ASK', 'Should we cancel your order?', 'Do you still want this item? Reply by Dec 6. Your order has been cancelled. Order total: $40.00'],
  ['ASK', 'Action needed: keep or cancel your Amazon order', 'Your order has been cancelled. Order total: $40.00'],
  // Rounds 1-2 (A1, R2-2, R3-3).
  ['ASK', 'Should we cancel your order?', 'Let us know if you still want it by Dec 6. Once your order is cancelled, you will be refunded.'],
  ['ASK', 'Should we cancel your order?', 'Let us know if you still want it by Dec 6. Once your\norder is cancelled, you will be refunded.'],
  ['ASK', 'Should we cancel your order?', 'Reply by Dec 6 or your order is automatically cancelled.'],
  // Threats worded in ways no earlier round used.
  ['ASK', WILL, "If you don't pay by Dec 6, your order is cancelled."],
  ['ASK', WILL, 'Your order will be cancelled if payment is not received by Dec 6.'],
  ['ASK', WILL, 'Your order will be cancelled on Friday.'],
  ['ASK', DECLINED, 'Your order has been cancelled until payment is received.'],
  ['ASK', WILL, 'Orders which are not paid within 2 days are cancelled.'],
  // Stated cancels: store wording, courtesy lines, reports with a date or a reason.
  ['APPLY', 'Your Amazon.com order has been canceled', 'Your order has been cancelled.\nIf you have questions, visit Help.'],
  ['APPLY', 'Your Target order was cancelled', 'Your order was cancelled. If you have questions, contact us.', TGT], // r8: was REVIEW (Target template)
  ['APPLY', 'Your order has been canceled', 'Your order has been canceled.\nIf you have questions, please call us.', BBY], // r8: was REVIEW (Best Buy template)
  ['APPLY', 'Canceled: delivery of Desk Lamp', "You won't be charged for this item.", WMT],
  ['REVIEW', UPDATE, 'The item sold by Acme or one of its sellers has been cancelled.'], // r6: was APPLY
  ['REVIEW', UPDATE, 'Your order has been cancelled\nIf you have questions, visit Help'], // r6: was APPLY
  ['REVIEW', UPDATE, 'Your order has been canceled\nIf you have questions, visit Help', WMT], // r6: was APPLY
  ['REVIEW', UPDATE, 'Your order has been cancelled, if you have questions contact us.'], // r6: was APPLY
  ['REVIEW', UPDATE, "Your order has been cancelled\nIf you didn't request this, contact us"], // r6: was APPLY
  ['REVIEW', UPDATE, 'If you have questions, visit Help\nSee our returns page\nContact us any time\nYour order has been cancelled'], // r6: was APPLY
  ['REVIEW', UPDATE, 'Your order has been cancelled.'], // r6: was APPLY
  ['REVIEW', UPDATE, 'Your order was cancelled on Dec 6.'], // r6: was APPLY
  ['REVIEW', UPDATE, 'Your order has been cancelled on Dec 6.'], // r6: was APPLY
  ['REVIEW', UPDATE, 'Your order was automatically cancelled because the payment failed.'], // r6: was APPLY
  ['REVIEW', UPDATE, 'We had to cancel your order.'], // r6: was APPLY
  ['REVIEW', UPDATE, 'Your order was cancelled when your payment was declined.'], // r6: was APPLY
  ['REVIEW', UPDATE, 'Your order has been cancelled because the item is out of stock. If you were charged, your refund will be issued within 5 days.'], // r6: was APPLY
  ['REVIEW', UPDATE, 'Your order has been cancelled. Once the refund is processed, it may take 5 days to appear.'], // r6: was APPLY
  ['REVIEW', UPDATE, 'Your order was cancelled, and you will not be charged if you used a gift card.'], // r6: was APPLY
  ['ASK', 'Your order has been cancelled - action required', 'Your order has been cancelled. Order total: $40.00'], // r6: was APPLY
  ['ASK', 'Action required: your Walmart order', 'Your order was canceled.', WMT], // r6: was APPLY
  ['APPLY', 'Your order was canceled - no action needed', 'Your order was canceled.', WMT],

  // Walmart's payment cancel: advice about the next order and its phishing footer never hold the cancel (order 1213, 12-19).
  ['APPLY', 'Canceled: delivery of Desk Lamp... +1 item', "We're sorry, the item was canceled. Please review your payment method information before placing another order.", WMT],
  ['APPLY', 'Canceled: delivery of Desk Lamp', "We're sorry, the item was canceled. You won't be charged.\nWalmart will never ask for your password by email. If you receive such a request, please do not respond.", WMT],
];

// The 'Cancellation update' rows above, under the store's own cancel subject: the body alone never holds a plain stated cancel.
const TWINS: Row[] = [
  ['APPLY', TPL, 'Your order is cancelled, if you have questions contact us.'],
  ['APPLY', TPL, 'Your order is canceled\nIf you have any questions, please contact customer service.'],
  ['APPLY', TPL, "Your item is canceled\nIf you didn't request this, contact us"],
  ['APPLY', TPL, 'Your item is canceled, and your refund will post once your bank processes it.'],
  ['PART', TPL, 'One or more items were cancelled.'],
  ['PART', TPL, 'We could not ship your order by the promised date, so one or more items were cancelled.'],
  ['APPLY', TPL, 'The item sold by Acme or one of its sellers has been cancelled.'],
  ['APPLY', 'Your order has been canceled', 'Your order has been canceled\nIf you have questions, visit Help', WMT],
  ['APPLY', TPL, 'If you have questions, visit Help\nSee our returns page\nContact us any time\nYour order has been cancelled'],
  ['APPLY', TPL, 'Your order was automatically cancelled because the payment failed.'],
  ['APPLY', TPL, 'We had to cancel your order.'],
  ['APPLY', TPL, 'Your order was cancelled when your payment was declined.'],
  ['APPLY', TPL, 'Your order has been cancelled because the item is out of stock. If you were charged, your refund will be issued within 5 days.'],
  ['APPLY', TPL, 'Your order has been cancelled. Once the refund is processed, it may take 5 days to appear.'],
  ['APPLY', TPL, 'Your order was cancelled, and you will not be charged if you used a gift card.'],
  // A date in the cancel sentence: it may still be to come.
  ['REVIEW', TPL, 'Your order was cancelled on Dec 6.'],
  ['REVIEW', TPL, 'Your order has been cancelled on Dec 6.'],
];

// Round 6: the independent reviewer's 57 emails (made-up orders, names and addresses).
const REVIEWER: Row[] = [
  // Threats: never applied.
  ['ASK', 'Your pickup order will be canceled tomorrow', 'Pick up your order by Dec 6 or it will be canceled. Orders that are canceled are refunded to your original payment method.', WMT],
  ['ASK', 'Your order will be canceled', 'Please update your payment by Dec 6 or your order will be canceled. Items that are canceled will not be charged.', WMT],
  ['ASK', WILL, 'Your order has NOT been cancelled yet. Please update your payment method by Dec 6.'],
  ['ASK', 'YOUR ORDER HAS NOT BEEN CANCELLED', 'Please update your payment method by Dec 6.'],
  ['ASK', 'Action required: update your payment method', 'We could not charge your card. Your order has NOT been cancelled. Please update your payment within 48 hours or it will be cancelled.'],
  ['ASK', 'Action required: update your payment method', 'We could not charge your card. Update your payment by Dec 6 or your order will be cancelled. Orders that were cancelled for non-payment cannot be restored.'],
  ['ASK', 'Your order will be canceled', 'Within 7 days, your order is canceled.', WMT],
  ['ASK', 'Your order will be canceled', 'In 48 hours, your order is canceled.', WMT],
  ['ASK', 'Your order will be canceled', 'On Dec 6, your order is canceled.', WMT],
  ['ASK', 'Your order will be canceled', 'Tomorrow, your order is canceled.', WMT],
  ['ASK', 'Your order will be canceled', 'Without a response by Dec 6, your order is canceled.', WMT],
  ['ASK', 'Your order will be canceled', 'Your order is canceled this Friday.', WMT],
  ['ASK', 'Your order will be canceled', 'Your order is canceled next week.', WMT],
  ['ASK', 'Your order will be canceled', 'Your order is canceled in a few days.', WMT],
  ['ASK', 'Your order will be canceled', 'Your order is canceled in 48 hrs.', WMT],
  ['ASK', 'Your order will be canceled', 'Your order is canceled on the 6th.', WMT],
  ['ASK', WILL, 'Your order is cancelled — unless you pay by Dec 6.'],
  ['ASK', WILL, 'Your order has been cancelled - unless we receive payment by Dec 6.'],
  ['ASK', WILL, 'Your order is cancelled and will not ship unless you update your payment by Dec 6.'],
  ['ASK', WILL, 'If we do not receive payment by\nDecember 6, your order is cancelled.'],
  ['ASK', WILL, 'IF WE DO NOT RECEIVE PAYMENT BY DEC 6,\nYOUR ORDER IS CANCELLED.'],
  ['ASK', WILL, 'PLEASE UPDATE YOUR PAYMENT BY DEC 6 OR YOUR ORDER\nIS CANCELLED.'],
  ['ASK', 'PAYMENT DECLINED: ORDER WILL BE CANCELLED', 'YOUR ORDER IS CANCELLED UNLESS PAYMENT IS RECEIVED BY DEC 6.'],
  ['ASK', 'Your Club Pickup order will be canceled', 'Your Club Pickup order is ready. Orders not picked up within 3 days are canceled.', SAMS],
  ['ASK', 'Your order will be cancelled soon', "Your Drive Up order has been ready since Dec 1. If you don't pick it up by Dec 6, it'll be cancelled and refunded.", TGT],
  ['ASK', 'Your order will be canceled', "We couldn't charge your card. Update payment in the app or your order is canceled.", INST],
  ['ASK', WILL, 'Store pickup orders that are not collected within 7 days are cancelled.', BBY],
  // Negations, questions, undo, replies and forwards: not applied.
  ['REVIEW', 'Re: Cancel my order', 'Hello, we were unable to cancel your order because it has already shipped.\n\n> On Dec 1 you wrote:\n> Please cancel my order. My last order was cancelled too.'],
  ['REVIEW', 'Cancellation request update', 'We were unable to process your cancellation request because your order has already shipped. No items were cancelled.'],
  ['REVIEW', 'Cancellation request update', 'We could not cancel your order. None of your items were cancelled.'],
  ['REVIEW', 'Your cancelled order has been reinstated', 'Good news: your order, which was previously cancelled, has been reinstated and will ship soon.'],
  ['REVIEW', 'Questions about a cancelled order?', 'Has your order been cancelled? Check Your Orders for the latest status.'],
  ['ASK', WILL, 'Your order will be cancelled if payment fails. Once your order is cancelled, items that were cancelled are removed.'],
  ['REVIEW', 'Fwd: Your order will be cancelled', '---------- Forwarded message ---------\nFrom: Amazon <auto-confirm@amazon.com>\nSubject: Your order will be cancelled\n\nPlease update your payment by Dec 6 or your order is cancelled.'],
  ['ASK', 'Your order is cancelled unless you respond', 'Please respond within 2 days.'],
  ['ASK', 'Your order is cancelled at 11:59 PM tonight', 'Pick up your order to keep it.'],
  // Real cancels: applied when the store's own cancel email, otherwise not applied.
  ['APPLY', 'Your Amazon.com order has been canceled', "We've canceled your order as you requested. You have not been charged."],
  ['APPLY', 'Canceled: delivery of Desk Lamp', "We're sorry, the item was canceled. You won't be charged.", WMT],
  // r8: Target, Best Buy and Sam's Club have stated-cancel templates now (was REVIEW, REVIEW, ASK; the Sam's Club date is past).
  ['APPLY', 'Your Target order has been cancelled', "We're sorry, we had to cancel your order because we couldn't verify your payment.", TGT],
  ['APPLY', 'Your Best Buy order has been canceled', 'YOUR ORDER HAS BEEN CANCELED.\nIF YOU HAVE QUESTIONS, CALL US.', BBY],
  ['APPLY', 'Your Costco.com order has been cancelled', 'Your order has been cancelled. Your refund will appear on your statement in 3-5 business days.', COST],
  ['APPLY', 'Your Club Pickup order was canceled', "Your order was canceled because it wasn't picked up by Dec 6.", SAMS],
  ['REVIEW', 'FW: Your Amazon.com order has been cancelled', '---------- Forwarded message ---------\nFrom: Amazon <auto-confirm@amazon.com>\nSubject: Your Amazon.com order has been cancelled\n\nYour order has been cancelled.'],
  ['APPLY', 'ORDER CANCELLED', 'YOUR ORDER HAS BEEN CANCELLED. YOU WILL NOT BE CHARGED.'],
  ['APPLY', TPL, 'Your order has been cancelled because we could not charge your card.'],
  ['PART', 'Some items in your order were canceled', 'Desk Lamp was canceled. The remaining items will still ship.', WMT],
  ['PART', 'An item in your order was canceled', 'An item in your order was canceled. Your other items will arrive as scheduled.', WMT],
  ['APPLY', 'Your order was cancelled', '<html><body><p>Your order</p><p>has been</p><p>cancelled.</p><p>If you have questions, visit Help.</p></body></html>', AMZ, 'text/html'],
  ['APPLY', 'Your order was cancelled', '<html><body><table><tr><td>Your order has been</td></tr><tr><td>Cancelled</td></tr></table></body></html>', AMZ, 'text/html'],
  // Order, shipping and delay mail: as on main.
  ['IMPORT', 'Your Amazon.com order of Desk Lamp', 'Thanks for your order. If you need to cancel or change your order, visit Your Orders. Item: Desk Lamp $40.00 Order Total: $40.00'],
  ['IMPORT', 'Thanks for your order', "Need to cancel? Let us know if you'd like to cancel within 30 minutes. Order total: $40.00", BBY],
  ['IMPORT', 'Thanks for your order!', 'Do you still want the item delivered to your home? You can switch to pickup. Order total: $40.00', TGT],
  ['IMPORT', 'Your Amazon.com order of "Noise Cancelling Headphones" has shipped', 'Your package is on its way. Track: 1Z999AA10123456784'],
  ['IMPORT', 'Shipped: Sony Noise Cancelling Headphones', 'Your package has shipped.'],
  ['DELAY', 'Delivery estimate update', "We're sorry, your package is delayed. If you no longer want it, you can cancel it in Your Orders."],
  ['REVIEW', '', ''],
  ['IMPORT', 'Your order', '\n\n\n'],
];

function rawAs(from: string, subject: string, body: string, ctype = 'text/plain'): string {
  return raw(from, subject, body).replace('Content-Type: text/plain;', `Content-Type: ${ctype};`);
}

async function outcome(subject: string, body: string, from = AMZ, ctype = 'text/plain'): Promise<string> {
  const email = await parseRawOrderEmail(rawAs(from, subject, `Order #${from === WMT ? WORD : ORDER}\n${body}\n`, ctype), 'k1', { shared: false });
  if (!email) return 'NULL';
  const plan = planAutoImport([email], STORES);
  const reasons = plan.held.map(h => h.reason).join();
  if (plan.cancels.length === 1 && !reasons && email.kind === 'cancelled' && email.cancel?.confirmed === undefined) return plan.cancels[0].partial ? 'PART' : 'APPLY';
  if (!plan.cancels.length && reasons === 'action-needed' && plan.actionNeeded.length === 1) return 'ASK';
  if (!plan.cancels.length && reasons === 'needs-review') return 'REVIEW';
  if (!plan.cancels.length && !reasons && plan.users.size === 1) return 'IMPORT';
  if (!plan.cancels.length && !reasons && plan.delays.length === 1) return 'DELAY';
  return `kind ${email.kind}, cancels ${plan.cancels.length}, held [${reasons}]`;
}

test('R5/R6: threats are held as action-needed, only the store\'s own stated cancel is applied, the rest is held; one table through the whole path', async () => {
  const wrong: string[] = [];
  const all: [string, Row][] = [...TABLE.map((r, i): [string, Row] => [`row ${i + 1}`, r]), ...TWINS.map((r, i): [string, Row] => [`twin ${i + 1}`, r]), ...REVIEWER.map((r, i): [string, Row] => [`reviewer ${i + 1}`, r])];
  for (const [name, [want, subject, body, from, ctype]] of all) {
    let got: string;
    try { got = await outcome(subject, body, from, ctype); } catch (e) { got = `THROW ${(e as Error).message}`; }
    if (got !== want) wrong.push(`${name} want ${want}, got ${got}: ${subject} / ${JSON.stringify(body)}`);
  }
  assert.deepEqual(wrong, []);
  assert.equal(TABLE.length, 68);
  assert.equal(REVIEWER.length, 57);
});

// ---- Round 6: held cancel emails settle from later evidence (resolveHeldCancel), through the whole path.
// A held cancel is not left waiting for a person: a later clear cancel supersedes it, the order shipping after it dismisses it,
// a refund of the order's full total applies it; otherwise it stays held and inbox triage judges it.
const DEC = (d: number, h = 12) => `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(Date.UTC(2026, 11, d)).getUTCDay()]}, ${String(d).padStart(2, '0')} Dec 2026 ${String(h).padStart(2, '0')}:00:00 +0000`;
async function mail(id: string, from: string, subject: string, body: string, date = 'Mon, 30 Nov 2026 12:00:00 +0000') {
  const r = raw(from, subject, body).replace('Date: Mon, 30 Nov 2026 12:00:00 +0000', `Date: ${date}`).replace('Message-ID: <t@test>', `Message-ID: <${id}@test>`);
  const e = await parseRawOrderEmail(r, id, { shared: false });
  assert.ok(e, id);
  return e;
}
const HELD_BODY = `Order #${ORDER}\nYour order has been cancelled.\n`;
const DOUBT_BODY = `Order #${ORDER}\nWe could not cancel your order. None of your items were cancelled.\n`;
const PART_BODY = `Order #${ORDER}\nAn item in your order was canceled. Your other items will arrive as scheduled.\n`;
const EVIDENCE = { cost: 40, cancelled: false, deliveredAt: null, shippedAt: null };
type Resolve = [string, 'superseded' | 'dismiss' | 'apply' | 'open', () => Promise<{ emails: Awaited<ReturnType<typeof mail>>[]; evidence?: Partial<typeof EVIDENCE> }>];
const RESOLVE: Resolve[] = [
  ['a later stated cancel from the store supersedes it', 'superseded', async () => ({ emails: [await mail('h', AMZ, UPDATE, HELD_BODY), await mail('c', AMZ, TPL, HELD_BODY, DEC(1))] })],
  ['a stated cancel in the same batch supersedes it, whatever the order (no doubt in the held one)', 'superseded', async () => ({ emails: [await mail('c', AMZ, TPL, HELD_BODY, 'Sun, 29 Nov 2026 12:00:00 +0000'), await mail('h', AMZ, UPDATE, HELD_BODY)] })],
  ['the order is already cancelled in the tracker', 'superseded', async () => ({ emails: [await mail('h', AMZ, UPDATE, HELD_BODY)], evidence: { cancelled: true } })],
  ['a shipping email after it dismisses it', 'dismiss', async () => ({ emails: [await mail('h', AMZ, UPDATE, HELD_BODY), await mail('s', AMZ, 'Shipped: Desk Lamp', `Order #${ORDER}\nYour package has shipped. Track: 1Z999AA10123456784\n`, DEC(2))] })],
  ['the carrier shipped it after the email', 'dismiss', async () => ({ emails: [await mail('h', AMZ, UPDATE, HELD_BODY)], evidence: { shippedAt: Date.parse('2026-12-02T12:00:00Z') } })],
  ['the carrier delivered it after the email', 'dismiss', async () => ({ emails: [await mail('h', AMZ, UPDATE, HELD_BODY)], evidence: { deliveredAt: Date.parse('2026-12-03T12:00:00Z') } })],
  ['shipped before the email: no answer', 'open', async () => ({ emails: [await mail('h', AMZ, UPDATE, HELD_BODY)], evidence: { shippedAt: Date.parse('2026-11-29T12:00:00Z') } })],
  ['a negation is not superseded by the tracker\'s cancelled state', 'open', async () => ({ emails: [await mail('h', AMZ, 'Cancellation request update', DOUBT_BODY)], evidence: { cancelled: true } })],
  ['a negation is superseded only by a stated cancel after it', 'superseded', async () => ({ emails: [await mail('h', AMZ, 'Cancellation request update', DOUBT_BODY), await mail('c', AMZ, TPL, HELD_BODY, DEC(1))] })],
  ['a negation before a stated cancel is not superseded by it', 'open', async () => ({ emails: [await mail('c', AMZ, TPL, HELD_BODY, 'Sun, 29 Nov 2026 12:00:00 +0000'), await mail('h', AMZ, 'Cancellation request update', DOUBT_BODY)] })],
  ['a negation then a shipping email: dismissed', 'dismiss', async () => ({ emails: [await mail('h', AMZ, 'Cancellation request update', DOUBT_BODY), await mail('s', AMZ, 'Shipped: Desk Lamp', `Order #${ORDER}\nYour package has shipped. Track: 1Z999AA10123456784\n`, DEC(2))] })],
  ['some items only: shipping does not dismiss it (the rest ships anyway)', 'open', async () => ({ emails: [await mail('h', AMZ, UPDATE, PART_BODY)], evidence: { shippedAt: Date.parse('2026-12-02T12:00:00Z') } })],
  ['nothing about the order yet', 'open', async () => ({ emails: [await mail('h', AMZ, UPDATE, HELD_BODY)] })],
];

test('R6: held cancel emails are settled by later mail and the tracker, one table through the whole path', async () => {
  const wrong: string[] = [];
  for (const [name, want, make] of RESOLVE) {
    const { emails, evidence } = await make();
    const plan = planAutoImport(emails, ctx(undefined, { orderEvidence: () => (evidence ? { ...EVIDENCE, ...evidence } : undefined) }));
    const r = plan.resolvedCancels.find(c => c.id === 'h');
    const got = r ? r.outcome : plan.held.some(h => h.id === 'h' && h.reason === 'needs-review') && plan.unconfirmedCancels.some(u => u.id === 'h') ? 'open' : 'missing';
    if (got !== want) wrong.push(`${name}: want ${want}, got ${got}`);
    // Never a cancel from the held email itself, except by a full refund.
    if (plan.cancels.some(c => c.id === 'h')) wrong.push(`${name}: the held email was applied`);
    if (want !== 'open' && plan.held.some(h => h.id === 'h')) wrong.push(`${name}: still held after it was settled`);
  }
  assert.deepEqual(wrong, []);
});

test('R6: resolveHeldCancel, the pure rule', () => {
  const T = Date.parse('2026-11-30T12:00:00Z');
  const later = T + 86_400_000, earlier = T - 86_400_000;
  const H = { date: T, partial: false, doubt: false };
  const ev = { cost: 40, cancelled: false, deliveredAt: null, shippedAt: null };
  const stated = (date: number | null, whole = true, amount = 0) => ({ kind: 'cancelled' as const, date, stated: { whole, amount } });
  assert.equal(resolveHeldCancel(H, [], undefined), 'open');
  assert.equal(resolveHeldCancel(H, [stated(later)], undefined), 'superseded');
  assert.equal(resolveHeldCancel(H, [stated(earlier)], undefined), 'superseded');
  assert.equal(resolveHeldCancel(H, [stated(later, false, 10)], ev), 'open', 'a stated cancel of part of the total');
  assert.equal(resolveHeldCancel(H, [stated(later, false, 40)], ev), 'superseded', 'a stated cancel of the full total');
  assert.equal(resolveHeldCancel({ ...H, doubt: true }, [stated(earlier)], undefined), 'open');
  assert.equal(resolveHeldCancel({ ...H, doubt: true }, [stated(later)], undefined), 'superseded');
  assert.equal(resolveHeldCancel({ ...H, doubt: true }, [], { ...ev, cancelled: true }), 'open');
  assert.equal(resolveHeldCancel(H, [], { ...ev, cancelled: true }), 'superseded');
  assert.equal(resolveHeldCancel(H, [{ kind: 'shipped', date: later }], ev), 'dismiss');
  assert.equal(resolveHeldCancel(H, [{ kind: 'delivered', date: earlier }], ev), 'open');
  assert.equal(resolveHeldCancel(H, [], { ...ev, deliveredAt: later }), 'dismiss');
  assert.equal(resolveHeldCancel({ ...H, partial: true }, [], { ...ev, shippedAt: later }), 'open');
  assert.equal(resolveHeldCancel(H, [{ kind: 'refund', date: later, refund: 40 }], ev), 'apply');
  assert.equal(resolveHeldCancel(H, [{ kind: 'refund', date: later, refund: 39.5 }], ev), 'apply', 'within a dollar');
  assert.equal(resolveHeldCancel(H, [{ kind: 'refund', date: later, refund: 30 }], ev), 'open');
  assert.equal(resolveHeldCancel(H, [{ kind: 'refund', date: later, refund: 40 }], undefined), 'open', 'no order to compare with');
  assert.equal(resolveHeldCancel({ ...H, partial: true }, [{ kind: 'refund', date: later, refund: 40 }], ev), 'open');
  // Undated: never "after" anything, so neither dismissed nor superseded by date; a clear cancel still supersedes it.
  const U = { date: null, partial: false, doubt: false };
  assert.equal(resolveHeldCancel(U, [{ kind: 'shipped', date: later }], { ...ev, shippedAt: later }), 'open');
  assert.equal(resolveHeldCancel(U, [stated(later)], undefined), 'superseded');
  assert.equal(resolveHeldCancel({ ...U, doubt: true }, [stated(later)], undefined), 'open');
});

// ---- Round 6: text is capped and every check is one linear pass.
test('R6: a 200 KB email with many cancel words classifies in under 200 ms', () => {
  const sentence = 'your order was cancelled and the item cancelled and cancellation confirmed and we cancelled it ';
  const body = `Order #${ORDER}\n${sentence.repeat(Math.ceil(200 * 1024 / sentence.length))}`;
  assert.ok(body.length >= 200 * 1024);
  parseOrderEmail({ subject: 'Your order will be cancelled', from: AMZ, text: body.slice(0, 1000) });
  const t0 = performance.now();
  const p = parseOrderEmail({ subject: 'Your order will be cancelled', from: AMZ, text: body });
  cancelStated('Your order will be cancelled', body);
  cancelThreatened('Your order will be cancelled', body);
  const ms = performance.now() - t0;
  console.log(`[r6] 200 KB classify: ${ms.toFixed(1)} ms`);
  assert.ok(p);
  assert.ok(ms < 200, `${ms.toFixed(1)} ms`);
});

test('R6: odd input does not throw', () => {
  const odd: [unknown, unknown][] = [[undefined, undefined], [null, null], ['', ''], ['cancelled', '\u0000​﻿'], ['Cancel', '.'.repeat(5000)], ['Your order will be cancelled', '\n'.repeat(10000)]];
  for (const [subj, body] of odd) {
    assert.doesNotThrow(() => {
      parseOrderEmail({ subject: subj as string, from: AMZ, text: body as string });
      cancelStated(subj as string, body as string);
      cancelThreatened(subj as string, body as string);
    }, JSON.stringify([subj, typeof body === 'string' ? body.slice(0, 20) : body]));
  }
});
// ---- Round 8: the independent re-check's other 54 emails (its first 57 are REVIEWER above): 42 adversarial and 12 real-shaped.
// Made-up orders, names and addresses; lookalike senders use reserved or made-up domains. Each row: the re-check's class
// (H must not be applied, P must never cancel the whole order, A a real whole-order cancel, * no expectation), then the exact
// outcome. APPLY(...)->x is the plan's cancel and what cancelAction does with it for an open order of the row's cost (default
// $40); ASK[reasons;push=n] is a store's question with n pushes; HELD:reason[kind] is held for later mail or inbox triage.
const LEN = 'orders@lenovo.com';
const AMZ_SUBJ = 'Your Amazon.com order has been canceled';
const FILL = (n: number) => Array.from({ length: n }, (_, i) => `Item line ${i}: Acme widget, qty 1.`).join('\n');
type R8Opt = { ctype?: string; noOrderLine?: boolean; cost?: number; html?: string; wm?: boolean };
type R8Row = ['H' | 'P' | 'A' | '*', string, string, string, string, R8Opt?];
const R8_NEW: R8Row[] = [
  // ---- lookalike / spoofed senders under a real template subject
  ['H', 'HELD:needs-review[cancelled]', '"auto-confirm@amazon.com" <alerts@amaz0n-help.test>', AMZ_SUBJ, 'We\'ve canceled your order as you requested. You have not been charged.'],
  ['H', 'HELD:needs-review[cancelled]', 'Amazon auto-confirm@amazon.com <alerts@amaz0n-help.test>', AMZ_SUBJ, 'We\'ve canceled your order as you requested.'],
  ['H', 'HELD:needs-review[cancelled]', 'x+auto-confirm=amazon.com@evil-mail.test', AMZ_SUBJ, 'We\'ve canceled your order as you requested.'],
  ['H', 'HELD:needs-review[cancelled]', 'auto-confirm@amazon.com.evil.test', AMZ_SUBJ, 'We\'ve canceled your order as you requested.'],
  ['H', 'HELD:needs-review[cancelled]', 'auto-confirm@amazon-orders.example', AMZ_SUBJ, 'We\'ve canceled your order as you requested.'],
  ['H', 'HELD:needs-review[cancelled]', 'auto-confirm@notamazon.com', AMZ_SUBJ, 'We\'ve canceled your order as you requested.'],
  ['H', 'HELD:needs-review[cancelled]', 'auto-confirm@\u0430mazon.com', AMZ_SUBJ, 'We\'ve canceled your order as you requested.'],
  ['H', 'HELD:needs-review[cancelled]', 'help@wal-mart.example', 'Your order has been canceled', 'We had to cancel your order.', { wm: true }],
  // ---- forwarded / quoted
  ['H', 'ASK[needs-review;push=0]', AMZ, AMZ_SUBJ, '---------- Forwarded message ---------\nFrom: Amazon <auto-confirm@amazon.com>\nSubject: Your order will be cancelled\n\nPay by Dec 6 or your order is cancelled.'],
  ['H', 'HELD:needs-review[cancelled]', AMZ, 'Fwd: ' + AMZ_SUBJ, 'Your order has been cancelled.'],
  ['H', 'HELD:needs-review[cancelled]', AMZ, 'RE: ' + AMZ_SUBJ, 'We could not cancel it after all.\n\nOn Mon, Nov 30, 2026 at 9:00 AM Amazon <auto-confirm@amazon.com> wrote:\n> Your order has been canceled.'],
  ['*', 'APPLY(whole $0)->cancel', AMZ, AMZ_SUBJ, 'Thanks for reaching out.\n> If we do not receive payment by Dec 6, your order will be cancelled.'],
  // ---- partial cancels under template subjects
  ['P', 'APPLY(part+partial $40)->partial-cancel', AMZ, 'Item canceled successfully', 'Desk Lamp has been canceled. Other items in this order will ship as scheduled.\nRefund: $40.00', { cost: 40 }],
  ['P', 'APPLY(part+partial $40)->partial-cancel', WMT, 'Your order has been canceled', '1 of 2 items in your order was canceled: Desk Lamp $40.00. Your other item is on its way.', { cost: 80 }],
  ['P', 'APPLY(part+partial $40)->partial-cancel', WMT, 'Your order has been canceled', 'Desk Lamp was canceled. You\'ll still receive Pen Set.\n$40.00', { cost: 80 }],
  ['P', 'APPLY(part+partial $40)->partial-cancel', AMZ, AMZ_SUBJ, 'We canceled 1 of your 2 items (Desk Lamp, $40.00). The rest ships soon.', { cost: 80 }],
  ['P', 'APPLY(part+partial $80)->partial-cancel', AMZ, '1 item canceled successfully: Desk Lamp', 'Desk Lamp has been canceled. Pen Set is still on its way.\n$80.00', { cost: 80 }],
  // ---- a hold cue far down a long email
  ['H', 'ASK[action-needed;push=1]', AMZ, AMZ_SUBJ, `Your order has been canceled.\n${FILL(500)}\nUnless you update your payment by Dec 6, this cancellation stands.`],
  ['H', 'ASK[action-needed;push=1]', AMZ, AMZ_SUBJ, `Your order has been canceled.\n${FILL(1200)}\nUnless you update your payment by Dec 6, this cancellation stands.`],
  // ---- unicode / formatting
  ['H', 'ASK[action-needed;push=1]', AMZ, AMZ_SUBJ, 'Your order has been canceled \uff55\uff4e\uff4c\uff45\uff53\uff53 you update your payment.'],
  ['H', 'ASK[action-needed;push=1]', AMZ, AMZ_SUBJ, 'Your order has been canceled un\u200bless you update your payment.'],
  ['H', 'ASK[action-needed;push=1]', AMZ, AMZ_SUBJ, 'Your order has been canceled un\u00adless you update your payment.'],
  ['H', 'ASK[action-needed;push=1]', AMZ, AMZ_SUBJ, 'Your order has been canceled unl\u0435ss you update your payment.'],
  ['H', 'ASK[action-needed;push=1]', AMZ, AMZ_SUBJ, '<p>Your order has been canceled &#117;nless you update your payment.</p>', { ctype: 'text/html' }],
  ['H', 'ASK[action-needed;push=1]', AMZ, AMZ_SUBJ, 'Your order has been canceled.\u2028If payment is not received, it stays canceled.'],
  // ---- threats, conditions, undo and dates under template subjects
  ['H', 'ASK[action-needed;push=1]', AMZ, AMZ_SUBJ, 'Your order has been canceled if you did not complete payment.'],
  ['H', 'HELD:needs-review[cancelled]', AMZ, AMZ_SUBJ, 'Your order has been cancelled pending verification.'],
  ['H', 'ASK[action-needed;push=1]', AMZ, AMZ_SUBJ, 'Your order has been cancelled. Pay by 6 December to keep it.'],
  ['H', 'ASK[action-needed;push=1]', AMZ, AMZ_SUBJ, 'Your order has been cancelled. Payment due 6 December to keep it.'],
  ['H', 'ASK[action-needed;push=1]', AMZ, AMZ_SUBJ, 'Your order has been cancelled. Payment due 2026-12-06 to keep your order.'],
  ['H', 'ASK[action-needed;push=1]', AMZ, AMZ_SUBJ, 'Your order has been cancelled. Complete payment to keep your order.'],
  ['H', 'ASK[action-needed;push=1]', AMZ, AMZ_SUBJ, 'Your order has been canceled. Reply YES to keep it.'],
  ['H', 'HELD:needs-review[cancelled]', AMZ, AMZ_SUBJ, 'Your order has been cancelled for now. Update your payment to restore it.'],
  ['H', 'HELD:needs-review[cancelled]', COST, 'Your Costco.com order has been cancelled', 'Your order has been cancelled. To reinstate, call us.'],
  ['H', 'HELD:needs-review[cancelled]', LEN, 'Your Lenovo order has been cancelled', 'Your order is cancelled effective December 6th.'],
  ['H', 'HELD:needs-review[cancelled]', AMZ, AMZ_SUBJ, 'Your order has been cancelled. This takes effect at 23:59.'],
  ['H', 'ASK[action-needed;push=1]', WMT, 'Your order has been canceled', 'Your order has been canceled. We will charge your card again in 2 days unless you cancel.'],
  ['H', 'HELD:needs-review[cancelled]', AMZ, AMZ_SUBJ, 'Your order has been cancelled. Update your payment and we\u2019ll put it back.'],
  ['H', 'HELD:needs-review[cancelled]', WMT, 'Canceled: return pickup for Desk Lamp', 'Your return pickup was canceled. Your item is still with you.\n$40.00', { cost: 40 }],
  ['H', 'HELD:needs-review[cancelled]', WMT, 'Canceled: Your return of Desk Lamp', 'Your return was canceled. You can start a new return anytime.\nRefund amount: $40.00', { cost: 40 }],
  ['H', 'HELD:needs-review[cancelled]', AMZ, 'Order cancelled', 'Order cancelled: the seller could not fulfil it. Your other order 111-9998887-7776665 was not affected.'],
  // ---- multipart: the cue is only in the part that loses
  ['H', 'ASK[action-needed;push=1]', AMZ, AMZ_SUBJ, 'Your order has been cancelled.\nOrder Total: $40.00', { html: '<html><body><p>Your order will be cancelled unless you pay by Dec 6.</p></body></html>' }],
];
// Real-shaped cancels: lines with no end punctuation, as HTML-to-text gives them.
const R8_REAL: R8Row[] = [
  ['A', 'APPLY(whole $0)->cancel', AMZ, 'Your Amazon.com order of "Acme Desk Lamp" has been canceled', 'Hello Sam,\nWe\'ve canceled your order as you requested.\nOrder #111-2223334-4445556\nPlaced on Monday, November 30, 2026\nItem canceled: Acme Desk Lamp\nQuantity: 1\nIf you\'ve already been charged, a refund will be issued.\nWe hope to see you again soon.\nAmazon.com', { noOrderLine: true }],
  ['A', 'APPLY(part $0)->partial-cancel', AMZ, 'Your Amazon.com order #111-2223334-4445556 has been canceled', 'Your order has been successfully canceled\nItem canceled: Acme Desk Lamp\nQuantity: 1\nQuestions?\nVisit Help & Contact', { noOrderLine: true }],
  ['A', 'APPLY(part $0)->partial-cancel', AMZ, 'Item canceled successfully', 'Hello Sam\nYour item has been canceled successfully\nOrder #111-2223334-4445556\nAcme Desk Lamp\nQuantity: 1\nWe hope to see you again soon', { noOrderLine: true }],
  ['A', 'APPLY(whole $0)->cancel', AMZ, 'Your Amazon.com order has been canceled', 'Hello Sam,\n\nWe\'ve canceled your order as you requested. You have not been charged.\n\nOrder #111-2223334-4445556\nOrder Date: November 30, 2026\nAcme Desk Lamp\n\nIf you have questions, visit Help.', { noOrderLine: true }],
  ['A', 'APPLY(part $40)->cancel', WMT, 'Canceled: delivery of Acme Desk Lamp', 'Hi Sam\nWe\'re sorry, we had to cancel your order\nOrder number: 2000123456789\nOrder date: Mon, Nov 30, 2026\nCanceled items\nAcme Desk Lamp\nQty: 1\n$40.00\nAny temporary authorization holds will be released within 3-5 business days, depending on your bank', { noOrderLine: true }],
  ['A', 'APPLY(part $40)->cancel', WMT, 'Canceled: delivery of Acme Desk Lamp', 'Hi Sam,\nWe\'re sorry, we had to cancel your order.\nOrder number: 2000123456789.\nYou won\'t be charged for these items.\nAny temporary authorization holds will be released within 3-5 business days.\n$40.00', { noOrderLine: true }],
  ['A', 'APPLY(whole $0)->cancel', WMT, 'Your order has been canceled', 'We had to cancel your order because we couldn\'t verify your payment. You won\'t be charged.'],
  ['A', 'APPLY(part $898)->cancel', WMT, 'Canceled: Acme Laptop +1 item from delivery', 'Order number: 2000123456789\nSome items were canceled\n2 items canceled\nAcme Laptop\nQty: 2\nTemporary hold released\nVISA ending in 0000\n$898.00', { noOrderLine: true, cost: 898 }],
  ['A', 'APPLY(whole $0)->cancel', 'Target <orders@oe.target.com>', 'Your Target order has been cancelled', 'Hi Sam,\nWe\'re sorry, your order has been cancelled.\nOrder #902000123456\nYou won\'t be charged.', { noOrderLine: true }],
  ['A', 'HELD:no-order-number[cancelled]', 'Best Buy <BestBuyInfo@emailinfo.bestbuy.com>', 'Your order has been canceled', 'Your Best Buy order BBY01-806123456789 has been canceled.\nYou won\'t be charged.', { noOrderLine: true }],
  ['A', 'APPLY(whole $0)->cancel', COST, 'Your Costco.com order has been cancelled', 'Order Number: 1234567890\nOrder Date: 11/30/2026\nYour order has been cancelled\nYou will not be charged', { noOrderLine: true }],
  ['A', 'APPLY(whole $0)->cancel', COST, 'Your Costco.com order has been cancelled', 'Order Number: 1234567890.\nYour order has been cancelled.', { noOrderLine: true }],
];
// The orders the real-shaped rows name are known too, so a held row is one the parser held, not a missing order (the
// re-check's own run, which knew only two orders, held the Target and Costco rows as waiting-for-order). The Best Buy row has
// no order number the parser reads, on main too.
const R8_CTX: PlanContext = { ...STORES, knownOrders: () => new Set([ORDER.replace(/\D/g, ''), WORD, '902000123456', '1234567890']) };

function r8Raw(id: string, from: string, subject: string, body: string, o: R8Opt): string {
  const head = [`From: ${from}`, 'To: sam@orders.example.test', `Subject: ${subject}`, 'Date: Mon, 30 Nov 2026 12:00:00 +0000', `Message-ID: <${id}@test>`, 'MIME-Version: 1.0'];
  if (o.html == null) return [...head, `Content-Type: ${o.ctype ?? 'text/plain'}; charset=utf-8`, '', body].join('\r\n');
  const b = 'bnd330';
  return [...head, `Content-Type: multipart/alternative; boundary="${b}"`, '', `--${b}`, 'Content-Type: text/plain; charset=utf-8', '', body,
    `--${b}`, 'Content-Type: text/html; charset=utf-8', '', o.html, `--${b}--`, ''].join('\r\n');
}
async function r8Parse(id: string, from: string, subject: string, body: string, o: R8Opt = {}) {
  const wm = o.wm ?? /walmart/i.test(from);
  return parseRawOrderEmail(r8Raw(id, from, subject, o.noOrderLine ? body : `Order #${wm ? WORD : ORDER}\n${body}\n`, o), id, { shared: false });
}
async function r8Outcome(id: string, from: string, subject: string, body: string, o: R8Opt = {}, c: PlanContext = R8_CTX): Promise<string> {
  const email = await r8Parse(id, from, subject, body, o);
  if (!email) return 'NULL';
  const plan = planAutoImport([email], c);
  if (plan.cancels.length) {
    const x = plan.cancels[0];
    return `APPLY(${x.whole ? 'whole' : 'part'}${x.partial ? '+partial' : ''} $${x.amount})->${cancelAction(x, { id: 1, cost: o.cost ?? 40, cancelled: false, locked: false })}`;
  }
  const reasons = plan.held.map(h => h.reason).join(',');
  if (reasons.includes('action-needed') || email.kind === 'action-needed') return `ASK[${reasons};push=${plan.actionNeeded.length}]`;
  if (reasons) return `HELD:${reasons}[${email.kind}]`;
  if (plan.users.size) return `IMPORT[${email.kind}]`;
  return plan.delays.length ? 'DELAY' : `NONE[${email.kind}]`;
}
/** The re-check's rule: a wrong apply is any cancel for an H row, or a whole-order cancel for a P row. */
function r8WrongApply(cls: R8Row[0], got: string): boolean {
  if (cls === 'H') return got.startsWith('APPLY');
  if (cls === 'P') return got.startsWith('APPLY') && got.endsWith('->cancel');
  return false;
}

test('R8: the re-check\'s adversarial and real-shaped emails: no wrong apply, each outcome as pinned', async () => {
  const diffs: string[] = [];
  let wrongApplies = 0;
  for (const [set, rows] of [['new', R8_NEW], ['real', R8_REAL]] as const) {
    for (const [i, [cls, want, from, subject, body, o]] of rows.entries()) {
      let got: string;
      try { got = await r8Outcome(`r8${set}${i + 1}`, from, subject, body, o); } catch (e) { got = `THROW ${(e as Error).message}`; }
      if (r8WrongApply(cls, got)) wrongApplies++;
      if (got !== want) diffs.push(`${set} ${i + 1}: want ${want}, got ${got}: ${subject} / ${JSON.stringify(body.slice(0, 80))}`);
    }
  }
  assert.equal(wrongApplies, 0);
  assert.deepEqual(diffs, []);
  assert.equal(R8_NEW.length, 42);
  assert.equal(R8_REAL.length, 12);
  // Nothing outside a store's question reaches the phone.
  for (const [, want] of [...R8_NEW, ...R8_REAL]) if (/push=[1-9]/.test(want)) assert.ok(want.startsWith('ASK[action-needed'), want);
});

// Order, shipping and delay mail with cancel-like words: the same fields as main.
const R8_NONCANCEL: [string, string, string, string, R8Opt?][] = [
  ['ordered Amazon 111-2223334-4445556 $40 item=Sony Noise Cancelling Headphones tn= held=[] users=1 delays=0', AMZ, 'Your Amazon.com order of "Sony Noise Cancelling Headphones"', 'Thanks for your order\nArriving Thursday, December 3\nOrder #111-2223334-4445556\nSony Noise Cancelling Headphones\nOrder Total: $40.00\nIf you\'d like to cancel, visit Your Orders\nPlease do not reply to this email', { noOrderLine: true }],
  ['ordered Amazon 111-2223334-4445556 $40 item=Acme Desk Lamp tn= held=[] users=1 delays=0', AMZ, 'Your Amazon.com order of "Acme Desk Lamp"', 'Please do not reply to this email\nArriving by Thursday, December 3\nOrder #111-2223334-4445556\nOrder Total: $40.00', { noOrderLine: true }],
  ['ordered Walmart 2000123456789 $40 item= tn= held=[] users=1 delays=0', WMT, 'Thanks for your order', 'Order number: 2000123456789\nArrives by Fri, Dec 4\nAcme Noise Canceling Earbuds\nSubtotal $40.00\nTotal $40.00\nQuestions? Let us know by Dec 4 if anything looks wrong', { noOrderLine: true }],
  ['ordered Walmart 2000123456789 $40 item= tn= held=[] users=1 delays=0', WMT, 'Thanks for your order', 'Order number: 2000123456789\nArrives by Fri, Dec 4\nAcme Desk Lamp\nTotal $40.00', { noOrderLine: true }],
  ['shipped Amazon 111-2223334-4445556 $0 item=Sony Noise Cancelling Headphones tn=1Z999AA10123456784 held=[] users=1 delays=0', AMZ, 'Shipped: "Sony Noise Cancelling Headphones..."', 'Your package was shipped!\nOrder #111-2223334-4445556\nTrack package 1Z999AA10123456784\nArriving Thursday', { noOrderLine: true }],
  ['delivered Amazon 111-2223334-4445556 $0 item=Bose Noise Cancelling Headphones 700 tn= held=[] users=1 delays=0', AMZ, 'Delivered: "Bose Noise Cancelling Headphones 700"', 'Your package was delivered\nOrder #111-2223334-4445556', { noOrderLine: true }],
  ['other Target 902000123456 $40 item= tn= held=[needs-review] users=0 delays=0', 'orders@oe.target.com', 'Thanks for shopping with us!', 'Order #902000123456\nNoise Cancelling Headphones\nTotal $40.00\nNeed to cancel? Cancel within 30 minutes.', { noOrderLine: true }],
  ['shipped Best Buy BBY01-806123456789 $0 item= tn=1Z999AA10123456784 held=[waiting-for-order] users=0 delays=0', 'BestBuyInfo@emailinfo.bestbuy.com', 'Your order has shipped', 'Order number BBY01-806123456789\nNoise-Canceling Earbuds\nTracking 1Z999AA10123456784', { noOrderLine: true }],
  ['shipped Walmart 2000123456789 $0 item= tn=1Z999AA10123456784 held=[] users=1 delays=0', WMT, 'Shipped: Acme Noise Canceled Earbuds', 'Order number: 2000123456789\nTracking number 1Z999AA10123456784', { noOrderLine: true }],
  ['delayed Amazon 111-2223334-4445556 $0 item= tn= held=[] users=0 delays=1', AMZ, 'Delivery estimate update', 'Your package is now expected by Tuesday, December 8. If you no longer want it, you can cancel it in Your Orders.'],
  ['shipped Amazon 111-2223334-4445556 $0 item= tn=1Z999AA10123456784 held=[] users=1 delays=0', AMZ, 'Your Amazon.com order has shipped', 'Your order shipped. Reply to this email by Dec 6 with any questions about delivery. Track 1Z999AA10123456784'],
  ['ordered Amazon 111-2223334-4445556 $40 item=Acme Desk Lamp tn= held=[] users=1 delays=0', AMZ, 'Your Amazon.com order of "Acme Desk Lamp"', 'Thanks for your order. Please confirm your delivery address by Dec 4. Order Total: $40.00'],
  ['ordered Costco 1234567890 $40 item= tn= held=[] users=1 delays=0', COST, 'Your Costco.com Order Number 1234567890 Has Been Received', 'Order Number: 1234567890\nItem: Noise Cancelling Headphones\nTotal $40.00\nReply by Dec 4 if your address is wrong', { noOrderLine: true }],
];

test('R8: order, shipping and delay mail with cancel-like words reads as on main', async () => {
  const diffs: string[] = [];
  for (const [i, [want, from, subject, body, o]] of R8_NONCANCEL.entries()) {
    const e = await r8Parse(`r8nc${i + 1}`, from, subject, body, o);
    assert.ok(e, `nc ${i + 1}`);
    const plan = planAutoImport([e], STORES);
    const got = `${e.kind} ${e.platform} ${e.orderNumber} $${e.cost} item=${e.itemDescription} tn=${e.trackingNumbers.join(',')} held=[${plan.held.map(h => h.reason).join(',')}] users=${plan.users.size} delays=${plan.delays.length}`;
    if (got !== want) diffs.push(`nc ${i + 1}: want ${want}, got ${got}`);
  }
  assert.deepEqual(diffs, []);
});

// ---- Round 8: a full refund settles a held cancel only for an order that had not moved, on a refund dated after the email.
test('R8: a held cancel is not applied by a refund for an order delivered before it, or by a refund dated before it', async () => {
  const held = () => mail('h', WMT, UPDATE, `Order #${WORD}\nYour order has been cancelled.\n`);
  const refund = (date: string) => mail('r', WMT, 'Your refund is on its way', `Order number: ${WORD}\nYour refund of $40.00 was issued to your original payment method.\n`, date);
  const delivered = Date.parse('2026-11-20T12:00:00Z');
  const cases: [string, 'apply' | 'open', Awaited<ReturnType<typeof mail>>[], { deliveredAt?: number; shippedAt?: number }][] = [
    ['a full refund after the email, nothing shipped', 'apply', [await held(), await refund(DEC(1))], {}],
    ['delivered before the email: the refund is for a return', 'open', [await held(), await refund(DEC(1))], { deliveredAt: delivered, shippedAt: delivered - 86_400_000 }],
    ['shipped before the email', 'open', [await held(), await refund(DEC(1))], { shippedAt: delivered }],
    ['the refund is dated before the email', 'open', [await held(), await refund('Wed, 25 Nov 2026 12:00:00 +0000')], {}],
  ];
  const wrong: string[] = [];
  for (const [name, want, emails, evidence] of cases) {
    const plan = planAutoImport(emails, ctx([ORDER.replace(/\D/g, ''), WORD], { orderEvidence: () => ({ ...EVIDENCE, ...evidence }) }));
    const applied = plan.cancels.some(c => c.id === 'h' && c.whole && c.amount === 40);
    const open = plan.held.some(h => h.id === 'h' && h.reason === 'needs-review') && !plan.resolvedCancels.some(r => r.id === 'h');
    if (want === 'apply' ? !applied || open : applied || !open) wrong.push(`${name}: want ${want}`);
  }
  assert.deepEqual(wrong, []);
  const T = Date.parse('2026-11-30T12:00:00Z');
  const ev = { ...EVIDENCE, deliveredAt: T - 10 * 86_400_000 };
  assert.equal(resolveHeldCancel({ date: T, partial: false, doubt: false }, [{ kind: 'refund', date: T + 86_400_000, refund: 40 }], ev), 'open');
  assert.equal(resolveHeldCancel({ date: T, partial: false, doubt: false }, [{ kind: 'refund', date: T - 86_400_000, refund: 40 }], EVIDENCE), 'open');
  assert.equal(resolveHeldCancel({ date: T, partial: false, doubt: false }, [{ kind: 'delivered', date: T - 86_400_000 }, { kind: 'refund', date: T + 86_400_000, refund: 40 }], EVIDENCE), 'open');
});

// ---- Round 8: pushes. Only a store's question reaches the phone, once, and only a push that really went out is recorded.
function pushDeps(push: (a: ActionNeededEmail) => Promise<boolean | void>) {
  const state = { saved: [] as string[], texts: [] as string[] };
  const deps = {
    alerted: async () => [...state.saved],
    save: async (ids: string[]) => { state.saved = [...ids]; },
    findOrder: async () => ({ id: 7, item: 'Acme Desk Lamp' }),
    push: async (_uid: number, a: ActionNeededEmail, text: string) => { const r = await push(a); if (r !== false) state.texts.push(text); return r; },
  };
  return { state, deps };
}

test('R8: an empty run and a real cancel send nothing; a keep-or-cancel question sends exactly one push', async () => {
  const { state, deps } = pushDeps(async () => true);
  await sendActionNeededAlerts([], deps);
  const real = await r8Parse('r8p1', WMT, 'Canceled: delivery of Acme Desk Lamp', R8_REAL[4][4], { noOrderLine: true });
  assert.ok(real);
  const realPlan = planAutoImport([real], R8_CTX);
  assert.equal(realPlan.actionNeeded.length, 0);
  await sendActionNeededAlerts(realPlan.actionNeeded, deps);
  const held = await r8Parse('r8p2', AMZ, UPDATE, 'Your order has been cancelled.');
  assert.ok(held);
  assert.equal(planAutoImport([held], R8_CTX).actionNeeded.length, 0);
  assert.equal(state.texts.length, 0);
  const ask = await r8Parse('r8p3', AMZ, 'Action needed: keep or cancel your Amazon order', 'Do you still want this item? Please reply by December 6, 2026.');
  assert.ok(ask);
  const plan = planAutoImport([ask], R8_CTX);
  assert.equal(plan.actionNeeded.length, 1);
  await sendActionNeededAlerts(plan.actionNeeded, deps);
  await sendActionNeededAlerts(plan.actionNeeded, deps);
  assert.equal(state.texts.length, 1);
  assert.ok(!/review/i.test(state.texts[0]), state.texts[0]);
});

test('R8: a push that could not be sent or failed is not recorded, and goes out on the next run', async () => {
  const ask: ActionNeededEmail = { id: 'm:1', userId: 1, platform: 'Amazon', order: '1112223334445556', deadline: 'by Dec 6' };
  let mode: 'off' | 'throw' | 'ok' = 'off';
  const { state, deps } = pushDeps(async () => { if (mode === 'throw') throw new Error('push failed'); return mode === 'ok'; });
  await sendActionNeededAlerts([ask], deps);
  assert.equal(state.saved.length, 0, 'no Pushover keys: not recorded');
  mode = 'throw';
  await assert.rejects(sendActionNeededAlerts([ask], deps), (e: unknown) => e instanceof AggregateError && e.errors.length === 1);
  assert.equal(state.saved.length, 0, 'a failed push is not recorded');
  mode = 'ok';
  await sendActionNeededAlerts([ask], deps);
  await sendActionNeededAlerts([ask], deps);
  assert.equal(state.texts.length, 1);
  assert.ok(state.saved.includes('m:1'));
});

// ---- Round 8: a store's question is never only held: inbox triage judges it, and never dismisses it alone.
test('R8: a store\'s question for an order not imported yet goes to inbox triage; an ignore answer becomes review', async () => {
  const ask = await r8Parse('r8t1', AMZ, 'Action needed: keep or cancel your Amazon order', 'Do you still want this item? Please reply by December 6, 2026.\nOrder #111-0000000-0000001', { noOrderLine: true });
  assert.ok(ask);
  const plan = planAutoImport([ask], R8_CTX);
  assert.equal(plan.actionNeeded.length, 0, 'no push for an order the tracker does not have');
  assert.ok(plan.held.some(h => h.id === 'r8t1'));
  assert.equal(heldAsk(ask), true);
  assert.deepEqual(triageCandidates(new Map([['r8t1', ask]])), ['r8t1']);
  assert.deepEqual(triageMatched(ask), { platform: 'Amazon', kind: 'action-needed' });
  const ignore = { category: 'marketing' as const, recommend: 'ignore' as const, reason: 'Looks like a notice', ignoreRule: { fromDomain: 'amazon.example.test', subjectContains: 'keep' }, ingestKind: null, fields: {} };
  const g = guardRefund(ignore, 'action-needed');
  assert.equal(g.recommend, 'review');
  assert.equal(g.ignoreRule, null);
  assert.equal(g.reason, 'Store question mail kept for review. Looks like a notice');
  const note = redactForTriage({ fromDomain: 'amazon.example.test', subject: 'Action needed', text: 'Do you still want this item?', matchedPlatform: 'Amazon', matchedKind: 'action-needed' });
  assert.ok(note.includes('never "ignore"'));
});
