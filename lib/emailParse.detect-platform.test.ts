import { test } from 'node:test';
import assert from 'assert';
const load0 = () => import('./emailParse.ts');

test('detectPlatform recognizes buyformeretail in sender', async () => {
  const { detectPlatform } = await load0();
  assert.strictEqual(detectPlatform('buyformeretail', 'some subject'), 'BuyingGroup');
});

test('detectPlatform recognizes buyformeretail in subject', async () => {
  const { detectPlatform } = await load0();
  assert.strictEqual(detectPlatform('some sender', 'buyformeretail'), 'BuyingGroup');
});

const GUARDS = [
  "detectPlatform recognizes buyinggroup in sender",
  "detectPlatform recognizes buying group in subject"
];

test('detectPlatform recognizes buyinggroup in sender', async () => {
  const { detectPlatform } = await load0();
  assert.strictEqual(detectPlatform('buyinggroup@example.com', 'some subject'), 'BuyingGroup');
});

test('detectPlatform recognizes buying group in subject', async () => {
  const { detectPlatform } = await load0();
  assert.strictEqual(detectPlatform('some sender', 'buying group subject'), 'BuyingGroup');
});
