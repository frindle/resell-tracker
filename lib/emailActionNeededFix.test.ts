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
