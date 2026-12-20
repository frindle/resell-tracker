import { test } from 'node:test';
import assert from 'assert';
const load0 = () => import('./emailParse.ts');

test('emailKind returns "ordered" for subject with "deal expired"', async () => {
  const { emailKind } = await load0();
  // @ts-ignore
  assert.strictEqual(emailKind('your commitment has been affected deal expired'), 'ordered');
});

test('isOrderEmail returns true for kind "ordered"', async () => {
  const { isOrderEmail } = await load0();
  // @ts-ignore
  assert.strictEqual(isOrderEmail({ platform: 'Unknown', orderNumber: '', kind: 'ordered' }), true);
});

const GUARDS = [
  'isOrderEmail returns false for other kinds',
];

test('isOrderEmail returns false for other kinds', async () => {
  const { isOrderEmail } = await load0();
  // @ts-ignore
  assert.strictEqual(isOrderEmail({ platform: 'Unknown', orderNumber: '', kind: 'shipped' }), false);
});
