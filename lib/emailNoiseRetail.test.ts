import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { classifyNonOrder } from './emailNoise.ts';

// Samples are shaped (see lib/fixtures/escalations): the subject line is read back as a subject.
const subjectOf = (name: string) => readFileSync(new URL(`./fixtures/escalations/${name}`, import.meta.url), 'utf8').split('\n')[2].replace(/^Subject:\s*/, '').replace(/<w>\+?/g, 'Thursday');

test('Amazon "shipping address updated" notices are not noise: the order parser reads them', () => {
  for (const f of ['9e15048bbb07-triage-amazon-9e15048b.txt', 'f105e4ef8f5b-triage-amazon-f105e4ef.txt']) {
    assert.equal(classifyNonOrder(['store-news@amazon.com'], subjectOf(f)), null, f);
  }
});

test('Amazon mail that is not an address-update notice is not noise', () => {
  assert.equal(classifyNonOrder(['x@amazon.com'], 'Shipped: your order'), null);
  assert.equal(classifyNonOrder(['x@amazon.com'], 'Your Amazon.com order has shipped'), null);
  assert.equal(classifyNonOrder(['x@amazon.com'], 'Shipping address updated, refund issued'), null);
  assert.equal(classifyNonOrder(['order-update@amazon.com'], 'Shipping address updated: Wireless Earbuds'), null);
  assert.equal(classifyNonOrder(['x@unknown.example.test'], 'Shipping address updated'), null);
});
