import test from 'node:test';
import assert from 'node:assert/strict';
import { extensionOriginAllowed } from './extensionOrigin.ts';

test('with no secret, a web page origin cannot use the extension routes (finding 29)', () => {
  assert.equal(extensionOriginAllowed('https://evil.example', false), false);
  assert.equal(extensionOriginAllowed('http://192.168.1.50:3000', false), false);
  assert.equal(extensionOriginAllowed('null', false), false);
});

test('with no secret, the extension itself and origin-less callers still work', () => {
  assert.equal(extensionOriginAllowed('chrome-extension://abcdef', false), true);
  assert.equal(extensionOriginAllowed('moz-extension://abcdef', false), true);
  assert.equal(extensionOriginAllowed(undefined, false), true);
  assert.equal(extensionOriginAllowed('', false), true);
});

test('with a secret configured the secret is the gate', () => {
  assert.equal(extensionOriginAllowed('https://www.amazon.com', true), true);
});
