import { test } from 'node:test';
import assert from 'assert';
const load0 = () => import('./emailParse.ts');

test('emailKind detects receipt', async () => {
  const { emailKind } = await load0();
  assert.strictEqual(emailKind('here is your card receipt'), 'receipt');
});

test('isOrderEmail recognizes receipt kind', async () => {
  const { isOrderEmail } = await load0();
  // @ts-ignore
  assert.strictEqual(isOrderEmail({ platform: 'Unknown', orderNumber: undefined, kind: 'receipt' }), true);
});
