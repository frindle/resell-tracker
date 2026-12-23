import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { emailReceiptPdf, receiptBodyText } from './emailReceiptPdf.ts';

const raw = readFileSync(new URL('./fixtures/cashstar/receipt.eml', import.meta.url));

test('the receipt email becomes a PDF, the same bytes every time', async () => {
  const a = await emailReceiptPdf(raw);
  assert.ok(a && a.subarray(0, 4).toString() === '%PDF');
  assert.deepEqual(await emailReceiptPdf(raw), a);
});

test('the prepared text has no URL, shows the order number, and uses only Latin-1', () => {
  const t = receiptBodyText('Order TESTORDERXQ1 see https://bestbuy.cashstar.com/gift-card/view/FAKE1/ or www.example.test/x now ☃ ®\r\n\r\n\r\n\r\nend');
  assert.equal(t, 'Order TESTORDERXQ1 see [link] or [link] now ? ®\n\nend');
  assert.doesNotMatch(t, /https?:/i);
  assert.equal(receiptBodyText('Here is your Best Buy\u00ae e-gift card receipt'), 'Here is your Best Buy\u00ae e-gift card receipt');
  assert.equal(receiptBodyText('a'.repeat(40_000)).length, 30_000);
  assert.equal(receiptBodyText('open bestbuy.cashstar.test/gift-card/view/FAKE2/ now'), 'open [link] now');
  assert.equal(receiptBodyText('view/\nFAKEtoken0123456789ab end'), 'view/\n[code] end');
  assert.equal(receiptBodyText('Your \u201ccard\u201d \u2013 it\u2019s here\u2026'), 'Your "card" - it\'s here...');
});

test('an empty or unreadable message gives null', async () => {
  assert.equal(await emailReceiptPdf(Buffer.alloc(0)), null);
  assert.equal(await emailReceiptPdf(Buffer.from('Subject: x\r\n\r\n')), null);
});
