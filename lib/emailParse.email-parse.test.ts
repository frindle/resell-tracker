import { test } from 'node:test';
import assert from 'assert';
const load0 = () => import('./emailParse.ts');

// --- Failing tests (must fail on current code) ---

test('emailKind: <w> order of <w>+ <n> is classified as ordered', async () => {
  const mod = await load0();
  const emailKind = mod.emailKind as (subject: string, store?: boolean) => string;
  // Subject matching "<w> order of <w>+ <n>" (e.g., "abc order of xyz 123456")
  // Currently returns 'other', should return 'ordered'
  const result = emailKind('abc order of xyz 123456');
  assert.strictEqual(result, 'ordered', 'subject "abc order of xyz 123456" should be ordered, not other');
});

test('extractCost: unlabelled dollar amounts extracted even when kind=other', async () => {
  const mod = await load0();
  const extractCost = mod.extractCost as (text: string, kind: string) => number;
  // Body has a bare dollar amount (no "order total", "grand total", "total", or "amount charged")
  // The labelled patterns won't match, so only the kind-based fallback kicks in
  const body = 'Your payment was processed successfully.\n\n$199.99';
  // With kind='other', extractCost should still extract the unlabelled dollar amount
  // (the fix relaxes the guard so known-store emails get their amounts extracted)
  const result = extractCost(body, 'other');
  assert.strictEqual(result, 199.99, 'extractCost with kind=other should extract unlabelled dollar amounts');
  // With kind='ordered', the same body should also extract the dollar amount
  const orderedResult = extractCost(body, 'ordered');
  assert.strictEqual(orderedResult, 199.99, 'extractCost with kind=ordered should extract unlabelled dollar amounts');
});

// --- Guard tests (must pass on current code and after fix) ---

const GUARDS = [
  'emailKind: existing ordered patterns still work',
  'emailKind: near-miss without number stays other',
  'emailKind: cancel patterns still work',
  'emailKind: shipped patterns still work',
];

test('emailKind: existing ordered patterns still work', async () => {
  const mod = await load0();
  const emailKind = mod.emailKind as (subject: string, store?: boolean) => string;
  assert.strictEqual(emailKind('Your order #123'), 'ordered');
  assert.strictEqual(emailKind('Thanks for your order, Sam'), 'ordered');
  assert.strictEqual(emailKind('Order confirmed'), 'ordered');
  assert.strictEqual(emailKind('order placed'), 'ordered');
  assert.strictEqual(emailKind('order received'), 'ordered');
});

test('emailKind: near-miss without number stays other', async () => {
  const mod = await load0();
  const emailKind = mod.emailKind as (subject: string, store?: boolean) => string;
  // "abc order of xyz" has no number — should stay 'other' (near-miss of new pattern)
  assert.strictEqual(emailKind('abc order of xyz'), 'other');
  // "order of widgets" without leading word — should stay 'other'
  assert.strictEqual(emailKind('order of widgets'), 'other');
});

test('emailKind: cancel patterns still work', async () => {
  const mod = await load0();
  const emailKind = mod.emailKind as (subject: string, store?: boolean) => string;
  assert.strictEqual(emailKind('Your order has been cancelled'), 'cancelled');
  assert.strictEqual(emailKind('Item canceled successfully'), 'cancelled');
  assert.strictEqual(emailKind('Cancellation'), 'cancelled');
});

test('emailKind: shipped patterns still work', async () => {
  const mod = await load0();
  const emailKind = mod.emailKind as (subject: string, store?: boolean) => string;
  assert.strictEqual(emailKind('Shipped: "Widget"'), 'shipped');
  assert.strictEqual(emailKind('Your order has shipped'), 'shipped');
  assert.strictEqual(emailKind('Out for delivery: "Widget"'), 'shipped');
  assert.strictEqual(emailKind('On its way'), 'shipped');
});
