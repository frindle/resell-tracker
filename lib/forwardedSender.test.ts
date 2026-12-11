import test from 'node:test';
import assert from 'node:assert/strict';
import { trustedOriginalSender, type HeaderLine } from './forwardedSender.ts';
import { parseAmazonReturnEmail, qrImageUrlFromHtml } from './amazonReturnEmail.ts';

const h = (key: string, value: string): HeaderLine => ({ key: key.toLowerCase(), line: `${key}: ${value}` });
const MX = h('Authentication-Results', 'mx.example.net; dkim=pass header.i=@mail.example.org header.s=dk1 header.b=abc; dmarc=pass header.from=mail.example.org policy.dmarc=quarantine; spf=pass (sender ok) smtp.mailfrom=x@mail.example.org');
const SENDER = h('X-AnonAddy-Original-Sender', 'return@amazon.com');
const FWD = h('X-AnonAddy-Authentication-Results', 'fwd.example.net; dkim=pass header.d=amazon.com header.s=sel header.b=xyz; dkim=pass header.d=amazonses.com; spf=pass (ok)');
const FROM = ['amazon+return=x@mail.example.org'];
const TO = ['inbox@orders.example.org'];
const run = (headers: HeaderLine[], from: string[] | undefined = FROM, to: string[] = TO) => trustedOriginalSender({ headers, from, to });

test('genuine forwarded mail yields the original sender', () => {
  assert.equal(run([MX, SENDER, FWD]), 'return@amazon.com');
});

test('the address form "dkim=pass user@domain" is accepted, and folded lines', () => {
  const mx = { key: 'authentication-results', line: 'Authentication-Results: mx.example.net;\r\n dkim=pass mail@mail.example.org header.s=dk1;\r\n dmarc=pass header.from=mail.example.org' };
  assert.equal(run([mx, SENDER, FWD]), 'return@amazon.com');
});

test('a subdomain original sender is covered by a parent DKIM domain', () => {
  assert.equal(run([MX, h('X-AnonAddy-Original-Sender', 'x@sub.amazon.com'), FWD]), 'x@sub.amazon.com');
});

test('forwarder DKIM for another domain, or a failing one, is refused', () => {
  assert.equal(run([MX, SENDER, h('X-AnonAddy-Authentication-Results', 'f; dkim=pass header.d=amazonses.com')]), null);
  assert.equal(run([MX, SENDER, h('X-AnonAddy-Authentication-Results', 'f; dkim=fail header.d=amazon.com')]), null);
  assert.equal(run([MX, h('X-AnonAddy-Original-Sender', 'x@notamazon.com'), FWD]), null);
  assert.equal(run([MX, h('X-AnonAddy-Original-Sender', 'x@amazon.com.evil.example'), FWD]), null);
});

test('spoof: forged headers with the attacker\'s own DMARC-passing domain', () => {
  const mx = h('Authentication-Results', 'mx.example.net; dkim=pass header.i=@evil.example.com; dmarc=pass header.from=evil.example.com');
  assert.equal(run([mx, SENDER, FWD], ['a@evil.example.com']), null);
});

test('spoof: no Cloudflare results, or dkim/dmarc not passing', () => {
  assert.equal(run([SENDER, FWD]), null);
  assert.equal(run([h('Authentication-Results', 'mx; dkim=fail header.i=@mail.example.org; dmarc=pass header.from=mail.example.org'), SENDER, FWD]), null);
  assert.equal(run([h('Authentication-Results', 'mx; dkim=pass header.i=@mail.example.org; dmarc=fail header.from=mail.example.org'), SENDER, FWD]), null);
  assert.equal(run([h('Authentication-Results', 'mx; dkim=pass header.i=@mail.example.org; spf=pass'), SENDER, FWD]), null);
});

test('spoof: a passing result only in a lower Authentication-Results does not count', () => {
  const weak = h('Authentication-Results', 'mx; dkim=none; dmarc=none header.from=mail.example.org');
  assert.equal(run([weak, MX, SENDER, FWD]), null);
});

test('spoof: X-AnonAddy-* above the topmost Authentication-Results', () => {
  assert.equal(run([SENDER, MX, FWD]), null);
  assert.equal(run([FWD, MX, SENDER]), null);
});

test('spoof: duplicated forwarder headers are refused', () => {
  assert.equal(run([MX, SENDER, h('X-AnonAddy-Original-Sender', 'other@example.com'), FWD]), null);
});

test('the From domain must be on the delivery address\'s site', () => {
  assert.equal(run([MX, SENDER, FWD], FROM, ['someone@other.example.net']), null);
  assert.equal(run([MX, SENDER, FWD], FROM, ['someone@mail.example.org']), 'return@amazon.com');
  assert.equal(run([MX, SENDER, FWD], []), null);
});

const REAL_HTML = '<td><img src="https://trans-qrcode-images-na.s3.us-east-1.amazonaws.com/abc/def.png" alt="Click here for Return Code" width="200"></td>';
const CONTRACT = '11111111-2222-4333-8444-555555555555';
const BODY = `Your return request is confirmed. (https://www.amazon.com/spr/returns/prep?contractId=${CONTRACT}&rmaId=QxTestAbcRRMA&orderId=111-0000001-0000002)`;
const mail = (extra: { from?: string; originalFrom?: string }) =>
  parseAmazonReturnEmail({ subject: 'Return request confirmed for X', body: BODY, html: REAL_HTML, receivedAt: new Date('2026-01-20T12:00:00Z'), ...extra });

test('real QR image shape: regional S3 host with a "Return Code" alt', () => {
  assert.equal(qrImageUrlFromHtml(REAL_HTML), 'https://trans-qrcode-images-na.s3.us-east-1.amazonaws.com/abc/def.png');
  assert.equal(qrImageUrlFromHtml('<img alt="return  code" src="https://bucket.s3.us-east-1.amazonaws.com/p.png">'), 'https://bucket.s3.us-east-1.amazonaws.com/p.png');
});

test('forwarded mail: QR is used when originalFrom is Amazon, not otherwise', () => {
  const from = 'amazon+return=x@mail.example.org';
  assert.equal(mail({ from, originalFrom: 'return@amazon.com' })?.qrImageUrl, 'https://trans-qrcode-images-na.s3.us-east-1.amazonaws.com/abc/def.png');
  assert.equal(mail({ from })?.qrImageUrl, null);
  assert.equal(mail({ from, originalFrom: 'return@amazon.com.evil.example' })?.qrImageUrl, null);
});
