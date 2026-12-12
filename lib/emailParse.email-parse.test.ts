import { test } from 'node:test';
import assert from 'assert';
const load0 = () => import('./emailParse.ts');

// --- Failing tests (must fail on current code) ---

test('emailKind: "<site> order of <item>" subject is ordered', async () => {
  const mod = await load0();
  const emailKind = mod.emailKind as (subject: string, store?: boolean) => string;
  // Subject matching "<w> order of <w>+ <n>" (e.g., "abc order of xyz 123456")
  // Currently returns 'other', should return 'ordered'
  assert.strictEqual(emailKind('Shop.com order of Wireless Earbuds Pro 2'), 'ordered');
  assert.strictEqual(emailKind('Shop.com order of Widget'), 'ordered');
});

test('extractCost: a labelled total is read whatever the kind', async () => {
  const mod = await load0();
  const extractCost = mod.extractCost as (text: string, kind: string) => number;
  assert.strictEqual(extractCost('Item subtotal $10.00\nOrder total $12.34', 'ordered'), 12.34);
  // An unlabelled amount in a non-order email is not a cost (promo and notice emails carry prices).
  assert.strictEqual(extractCost('Deals for you: $199.99', 'other'), 0);
});

// --- Guard tests (must pass on current code and after fix) ---

const GUARDS = [
  'emailKind: existing ordered patterns still work',
  'emailKind: "order of" subjects about later events keep their event',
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

test('emailKind: "order of" subjects about later events keep their event', async () => {
  const mod = await load0();
  const emailKind = mod.emailKind as (subject: string, store?: boolean) => string;
  assert.strictEqual(emailKind('Your order of Widget has shipped'), 'shipped');
  assert.strictEqual(emailKind('Cancellation of your order of Widget'), 'cancelled');
  assert.strictEqual(emailKind('Refund for your order of Widget'), 'refund');
  assert.strictEqual(emailKind('Weekly deals for you'), 'other');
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
