import { isOrderEmail } from './emailParse.ts';
import assert from 'node:assert';
import test from 'node:test';

const GUARDS = ["isOrderEmail returns true for existing valid cases"];

test('isOrderEmail should return true for group sender emails with kind "ordered"', () => {
  const p = {
    platform: 'Unknown' as const,
    orderNumber: '' as string,
    kind: 'ordered' as any
  };
  assert.strictEqual(isOrderEmail(p), true, 'isOrderEmail should return true for kind "ordered" even if platform is Unknown and orderNumber is empty');
});

test('isOrderEmail should return true for group sender emails with kind "shipped"', () => {
  const p = {
    platform: 'Unknown' as const,
    orderNumber: '' as string,
    kind: 'shipped' as any
  };
  assert.strictEqual(isOrderEmail(p), true, 'isOrderEmail should return true for kind "shipped" even if platform is Unknown and orderNumber is empty');
});

test('isOrderEmail returns true for existing valid cases', () => {
  assert.strictEqual(isOrderEmail({ platform: 'amazon' as const, orderNumber: '123' }), true);
  assert.strictEqual(isOrderEmail({ platform: 'Unknown' as const, orderNumber: '123' }), true);
  assert.strictEqual(isOrderEmail({ platform: 'Unknown' as const, orderNumber: '', kind: 'payment' }), true);
});
