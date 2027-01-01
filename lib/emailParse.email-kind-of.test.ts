import test from 'node:test';
import assert from 'node:assert/strict';
import { emailKind } from './emailParse.ts';

export const GUARDS = [
  "emailKind is exported",
  "GUARD: emailKind: subject containing 'shipped' is still shipped",
  "GUARD: emailKind: subject containing 'shipment' is still shipped",
  "GUARD: emailKind: subject with 'shipper' (singular) stays other",
  "GUARD: emailKind: 'has shipped' is still shipped",
  "GUARD: emailKind: ordered subjects remain ordered",
  "GUARD: emailKind: cancelled subjects remain cancelled",
  "GUARD: emailKind: refund subjects remain refund",
  "GUARD: emailKind: delivered subjects remain delivered",
  "GUARD: emailKind: delayed subjects remain delayed",
  "GUARD: emailKind: unrecognized subjects remain other",
];

// Verify the public API exists before using it
test('emailKind is exported', async () => {
  const mod = await import('./emailParse.ts');
  assert.strictEqual(typeof mod.emailKind, 'function', 'emailKind must be a function');
});

test('emailKind: "Delay in shipping" is a delay notice, not a shipment', () => {
  assert.strictEqual(emailKind('Delay in shipping Widget'), 'delayed');
  assert.strictEqual(emailKind('Shipped: "Widget" (delayed)'), 'shipped');
});

test("GUARD: emailKind: subject containing 'shipped' is still shipped", async () => {
  const mod = await import('./emailParse.ts');
  assert.strictEqual(mod.emailKind('Shipped: "Widget"'), 'shipped');
  assert.strictEqual(mod.emailKind('Your order has shipped'), 'shipped');
});

// Guard: existing "shipment" keyword must still work as before
test("GUARD: emailKind: subject containing 'shipment' is still shipped", async () => {
  const mod = await import('./emailParse.ts');
  assert.strictEqual(mod.emailKind('Your order is on its way — shipment confirmed'), 'shipped');
});

// Guard: near-miss "shipper" (singular) should stay 'other' since the Problem only adds "shipping"
test("GUARD: emailKind: subject with 'shipper' (singular) stays other", async () => {
  const mod = await import('./emailParse.ts');
  assert.strictEqual(mod.emailKind('Shipper notification'), 'other');
});

// Guard: "shipped" variants keep working
test("GUARD: emailKind: 'has shipped' is still shipped", async () => {
  const mod = await import('./emailParse.ts');
  assert.strictEqual(mod.emailKind('Your order has shipped'), 'shipped');
});

// Guard: "ordered" subjects are unchanged
test("GUARD: emailKind: ordered subjects remain ordered", async () => {
  const mod = await import('./emailParse.ts');
  assert.strictEqual(mod.emailKind('Ordered: "Widget" and 2 more items'), 'ordered');
  assert.strictEqual(mod.emailKind('Your Amazon.com order #111-2223334-4445556'), 'ordered');
});

// Guard: "cancelled" subjects are unchanged
test("GUARD: emailKind: cancelled subjects remain cancelled", async () => {
  const mod = await import('./emailParse.ts');
  assert.strictEqual(mod.emailKind('Your order has been cancelled'), 'cancelled');
});

// Guard: "refund" subjects are unchanged
test("GUARD: emailKind: refund subjects remain refund", async () => {
  const mod = await import('./emailParse.ts');
  assert.strictEqual(mod.emailKind('Your refund for Widget'), 'refund');
});

// Guard: "delivered" subjects are unchanged
test("GUARD: emailKind: delivered subjects remain delivered", async () => {
  const mod = await import('./emailParse.ts');
  assert.strictEqual(mod.emailKind('Delivered: "Widget"'), 'delivered');
  assert.strictEqual(mod.emailKind('Your order has been delivered'), 'delivered');
});

// Guard: "delayed" subjects are unchanged
test("GUARD: emailKind: delayed subjects remain delayed", async () => {
  const mod = await import('./emailParse.ts');
  assert.strictEqual(mod.emailKind('Your delivery is delayed'), 'delayed');
});

// Guard: unrecognized subjects stay 'other'
test("GUARD: emailKind: unrecognized subjects remain other", async () => {
  const mod = await import('./emailParse.ts');
  assert.strictEqual(mod.emailKind('Deals picked for you'), 'other');
});

// When run directly (not via `node --test`), print results
if (process.argv[1]?.endsWith('emailParse.email-kind-of.test.ts')) {
  console.log('Direct execution: use `node --experimental-strip-types --test emailParse.email-kind-of.test.ts`');
}

test('a cancelled return, or its pickup, is not a cancelled order (#741)', () => {
  for (const s of ['Return pickup canceled', 'Your return has been cancelled', 'Fwd: Return request canceled']) assert.equal(emailKind(s), 'other', s);
  for (const s of ['Canceled: items from your order', 'Your order was canceled and a return is not needed']) assert.equal(emailKind(s), 'cancelled', s);
});
