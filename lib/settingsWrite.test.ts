import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shouldWriteSetting } from './settingsWrite.ts';
import { encryptSetting } from './secrets.ts';

process.env.EXTENSION_DATA_KEY = 'ab'.repeat(32);

test('already-encrypted secret is not written again', () => {
  const stored = encryptSetting('test-password-1');
  assert.ok(stored.startsWith('v1:'));
  assert.equal(shouldWriteSetting('cc_password', stored, stored), false);
  // even when it differs from what is stored, ciphertext is never re-encrypted
  assert.equal(shouldWriteSetting('bigsky_password', stored, encryptSetting('other')), false);
});

test('a new plaintext secret is written', () => {
  const stored = encryptSetting('test-password-1');
  assert.equal(shouldWriteSetting('cc_password', 'brand-new-password', stored), true);
  assert.equal(shouldWriteSetting('cc_password', 'brand-new-password', null), true);
});

test('unchanged legacy plaintext is skipped', () => {
  assert.equal(shouldWriteSetting('bg_password', 'same', 'same'), false);
});

test('non-sensitive keys always write', () => {
  assert.equal(shouldWriteSetting('cc_email', 'user@example.test', 'user@example.test'), true);
});
