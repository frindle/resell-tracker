import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { trustedOriginalSender, trustedForward, directDmarcPass, type HeaderLine } from './forwardedSender.ts';
import { parseRawOrderEmail } from './emailMessage.ts';
import { parseAmazonReturnEmail, qrImageUrlFromHtml } from './amazonReturnEmail.ts';

const h = (key: string, value: string): HeaderLine => ({ key: key.toLowerCase(), line: `${key}: ${value}` });
const D = 'alias.example.net';
const RCV = h('Received', 'from mail.sender.example (mail.sender.example [203.0.113.5]) by cloudflare-email.net (Postfix) with ESMTPS id 1; Mon, 5 Jan 2026 12:00:00 +0000');
const MX = h('Authentication-Results', `mx.cloudflare.net; dkim=pass header.d=${D} header.s=dk1 header.b=abc; spf=pass (sender ok) smtp.mailfrom=x@${D}; dmarc=pass header.from=${D} policy.dmarc=quarantine; arc=pass`);
const SENDER = h('X-AnonAddy-Original-Sender', 'return@amazon.com');
const ORIG_TO = h('X-AnonAddy-Original-To', `buyer@${D}`);
const FWD = h('X-AnonAddy-Authentication-Results', 'mail.anonaddy.example; dkim=pass header.d=amazon.com header.s=sel header.b=xyz; dkim=pass header.d=amazonses.com; spf=pass (ok); dmarc=pass header.from=amazon.com');
const FROM = [`amazon+return=x@${D}`];
const FROM_H = h('From', `Amazon <${FROM[0]}>`);
const GOOD = [RCV, MX, FROM_H, SENDER, FWD, ORIG_TO];
const run = (headers: HeaderLine[], from: string[] | undefined = FROM, env: string | undefined = D) =>
  trustedOriginalSender({ headers: headers.some(x => x.key === 'from') ? headers : [...headers, FROM_H], from, ...(env !== undefined ? { forwarderFromDomains: env } : {}) });

test('genuine forwarded mail yields the original sender and recipient', () => {
  assert.equal(run(GOOD), 'return@amazon.com');
  assert.deepEqual(trustedForward({ headers: GOOD, from: FROM, forwarderFromDomains: D }), { originalSender: 'return@amazon.com', originalTo: `buyer@${D}` });
});

test('the address form "dkim=pass user@domain" is accepted, and folded lines', () => {
  const mx = { key: 'authentication-results', line: `Authentication-Results: mx.cloudflare.net;\r\n dkim=pass mail@${D} header.s=dk1;\r\n dmarc=pass header.from=${D}` };
  assert.equal(run([RCV, mx, SENDER, FWD, ORIG_TO]), 'return@amazon.com');
});

test('a subdomain original sender is covered by a parent DKIM domain', () => {
  const fwd = h('X-AnonAddy-Authentication-Results', 'f; dkim=pass header.d=amazon.com; dmarc=pass header.from=sub.amazon.com');
  assert.equal(run([RCV, MX, h('X-AnonAddy-Original-Sender', 'x@sub.amazon.com'), fwd, ORIG_TO]), 'x@sub.amazon.com');
});

test('a DKIM domain that is a subdomain of the original sender domain is accepted', () => {
  const fwd = h('X-AnonAddy-Authentication-Results', 'f; dkim=pass header.d=mail.amazon.com; dmarc=pass header.from=amazon.com');
  assert.equal(run([RCV, MX, SENDER, fwd, ORIG_TO]), 'return@amazon.com');
  const other = h('X-AnonAddy-Authentication-Results', 'f; dkim=pass header.d=mail.notamazon.com; dmarc=pass header.from=amazon.com');
  assert.equal(run([RCV, MX, SENDER, other, ORIG_TO]), null);
});

test('forwarder DKIM for another domain, or a failing one, is refused', () => {
  assert.equal(run([RCV, MX, SENDER, h('X-AnonAddy-Authentication-Results', 'f; dkim=pass header.d=amazonses.com'), ORIG_TO]), null);
  assert.equal(run([RCV, MX, SENDER, h('X-AnonAddy-Authentication-Results', 'f; dkim=fail header.d=amazon.com; dmarc=pass header.from=amazon.com'), ORIG_TO]), null);
  assert.equal(run([RCV, MX, h('X-AnonAddy-Original-Sender', 'x@notamazon.com'), FWD, ORIG_TO]), null);
  assert.equal(run([RCV, MX, h('X-AnonAddy-Original-Sender', 'x@amazon.com.evil.example'), FWD, ORIG_TO]), null);
});

test('spoof: dkim/dmarc not passing at the MX', () => {
  const ar = (v: string) => h('Authentication-Results', `mx.cloudflare.net; ${v}`);
  assert.equal(run([RCV, SENDER, FWD, ORIG_TO]), null);
  assert.equal(run([RCV, ar(`dkim=fail header.d=${D}; dmarc=pass header.from=${D}`), SENDER, FWD, ORIG_TO]), null);
  assert.equal(run([RCV, ar(`dkim=pass header.d=${D}; dmarc=fail header.from=${D}`), SENDER, FWD, ORIG_TO]), null);
  assert.equal(run([RCV, ar(`dkim=pass header.d=${D}; spf=pass`), SENDER, FWD, ORIG_TO]), null);
});

test('spoof: a passing result only in a lower Authentication-Results does not count', () => {
  const weak = h('Authentication-Results', `mx.cloudflare.net; dkim=none; dmarc=none header.from=${D}`);
  assert.equal(run([RCV, weak, MX, SENDER, FWD, ORIG_TO]), null);
});

test('spoof: the first header is not our MX\'s Received, even with a forged lower mx.cloudflare.net result', () => {
  const other = h('Received', 'from a.example (a.example [198.51.100.7]) by mx.attacker.example with ESMTP id 2');
  assert.equal(run([other, RCV, MX, SENDER, FWD, ORIG_TO]), null);
  assert.equal(run([other, MX, SENDER, FWD, ORIG_TO]), null);
  assert.equal(run([h('Received', 'by cloudflare-email.net.evil.example with SMTP'), MX, SENDER, FWD, ORIG_TO]), null);
  assert.equal(run([MX, SENDER, FWD, ORIG_TO]), null);
  assert.equal(run([]), null);
});

test('spoof: the topmost Authentication-Results is from another authserv-id', () => {
  const ar = h('Authentication-Results', MX.line.replace('mx.cloudflare.net', 'mx.attacker.example').replace(/^Authentication-Results: /, ''));
  assert.equal(run([RCV, ar, MX, SENDER, FWD, ORIG_TO]), null);
  assert.equal(run([RCV, ar, SENDER, FWD, ORIG_TO]), null);
});

test('spoof: dmarc header.from differs from the From domain', () => {
  assert.equal(run(GOOD, ['a@other.example.net'], `${D},other.example.net`), null);
  assert.equal(run(GOOD, []), null);
});

test('FORWARDER_FROM_DOMAINS: unset or empty fails closed; parent domain is no match; exact entries match', () => {
  const saved = process.env.FORWARDER_FROM_DOMAINS;
  try {
    delete process.env.FORWARDER_FROM_DOMAINS;
    assert.equal(trustedOriginalSender({ headers: GOOD, from: FROM }), null);
    process.env.FORWARDER_FROM_DOMAINS = ' , ';
    assert.equal(trustedOriginalSender({ headers: GOOD, from: FROM }), null);
    process.env.FORWARDER_FROM_DOMAINS = 'example.net';
    assert.equal(trustedOriginalSender({ headers: GOOD, from: FROM }), null);
    process.env.FORWARDER_FROM_DOMAINS = ` other.example.org , ${D.toUpperCase()} `;
    assert.equal(trustedOriginalSender({ headers: GOOD, from: FROM }), 'return@amazon.com');
  } finally {
    if (saved === undefined) delete process.env.FORWARDER_FROM_DOMAINS; else process.env.FORWARDER_FROM_DOMAINS = saved;
  }
  assert.equal(run(GOOD, FROM, 'example.net'), null);
  assert.equal(run(GOOD, FROM, '*.example.net'), null);
  assert.equal(run(GOOD, FROM, 'lias.example.net'), null);
});

test('co.uk-style lookalike domains are not the forwarder\'s', () => {
  const mx = h('Authentication-Results', 'mx.cloudflare.net; dkim=pass header.d=evil.co.uk; dmarc=pass header.from=evil.co.uk');
  assert.equal(run([RCV, mx, SENDER, FWD, ORIG_TO], ['a@evil.co.uk'], 'orders.user.co.uk'), null);
  assert.equal(run([RCV, mx, SENDER, FWD, ORIG_TO], ['a@evil.co.uk'], 'user.co.uk'), null);
});

test('spoof: X-AnonAddy-* above the topmost Authentication-Results', () => {
  assert.equal(run([RCV, SENDER, MX, FWD, ORIG_TO]), null);
  assert.equal(run([RCV, FWD, MX, SENDER, ORIG_TO]), null);
});

test('spoof: duplicated forwarder headers are refused', () => {
  assert.equal(run([RCV, MX, SENDER, h('X-AnonAddy-Original-Sender', 'other@example.com'), FWD, ORIG_TO]), null);
  assert.equal(run([RCV, MX, SENDER, FWD, FWD, ORIG_TO]), null);
  assert.equal(run([RCV, MX, SENDER, FWD, ORIG_TO, h('X-AnonAddy-Original-To', 'x@example.com')]), null);
  assert.equal(run([RCV, MX, SENDER, FWD]), null);
});

// End to end through raw MIME.
const BODY_TXT = 'Your return request is confirmed. (https://www.amazon.com/spr/returns/prep?contractId=11111111-2222-4333-8444-555555555555&rmaId=QxTestAbcRRMA&orderId=111-0000001-0000002)';
const mime = (lines: string[], html: string, from = `Amazon <amazon+return=x@${D}>`) => [
  ...lines, `From: ${from}`, `To: buyer@${D}`, 'Subject: Return request confirmed for X', 'Message-ID: <m1@example.test>',
  'Date: Mon, 5 Jan 2026 12:00:00 +0000', 'MIME-Version: 1.0', 'Content-Type: multipart/alternative; boundary="b"', '',
  '--b', 'Content-Type: text/plain; charset=utf-8', '', BODY_TXT, '--b', 'Content-Type: text/html; charset=utf-8', '', html, '--b--', '',
].join('\r\n');
const rawOf = (hs: HeaderLine[]) => hs.map(x => x.line);
const withEnv = async <T>(v: string | undefined, f: () => Promise<T>): Promise<T> => {
  const saved = process.env.FORWARDER_FROM_DOMAINS;
  if (v === undefined) delete process.env.FORWARDER_FROM_DOMAINS; else process.env.FORWARDER_FROM_DOMAINS = v;
  try { return await f(); } finally { if (saved === undefined) delete process.env.FORWARDER_FROM_DOMAINS; else process.env.FORWARDER_FROM_DOMAINS = saved; }
};
const QR = 'https://trans-qrcode-images-na.s3.us-east-1.amazonaws.com/abc/def.png';
const img = (src: string) => `<img src="${src}" alt="Click here for Return Code">`;
const qrOf = async (raw: string) => (await parseRawOrderEmail(raw, 'k1', { envelopeTo: 'orders@inbox.example.org' }))?.amazonReturn?.qrImageUrl ?? null;

test('end to end: genuine real-shape forwarded mail has its QR extracted', async () => {
  const lines = [
    ...rawOf([RCV]), 'ARC-Seal: i=1; a=rsa-sha256; d=example.net; s=arc; cv=none; b=abc', 'ARC-Message-Signature: i=1; a=rsa-sha256; d=example.net; s=arc; b=abc',
    `ARC-Authentication-Results: i=1; mx.cloudflare.net; dkim=pass header.d=${D}`, 'Received-SPF: pass (mx.cloudflare.net: domain of x designates 203.0.113.5 as permitted sender)',
    ...rawOf([MX]), `Received: from mx.cloudflare.net by mail.anonaddy.example with ESMTP id 3`, `Authentication-Results: mail.anonaddy.example; dkim=pass header.d=${D}`,
    ...rawOf([FWD, SENDER]), 'X-AnonAddy-Original-Envelope-From: return@amazon.com', `X-AnonAddy-Original-From-Header: Amazon <return@amazon.com>`, ...rawOf([ORIG_TO]),
  ];
  assert.equal(await withEnv(D, () => qrOf(mime(lines, img(QR)))), QR);
  assert.equal(await withEnv(undefined, () => qrOf(mime(lines, img(QR)))), null);
});

test('end to end: To-header spoof from the attacker\'s own domain yields no QR', async () => {
  const evil = 'attacker.example.com';
  const lines = [
    'Received: from mail.attacker.example.com (mail.attacker.example.com [198.51.100.9]) by cloudflare-email.net with ESMTPS id 9',
    `Authentication-Results: mx.cloudflare.net; dkim=pass header.d=${evil}; spf=pass; dmarc=pass header.from=${evil}`,
    ...rawOf([SENDER, FWD]), `To: orders@inbox.example.org, second@${evil}`,
  ];
  const raw = mime(lines, img('https://attacker-bucket.s3.amazonaws.com/qr.png'), `Amazon <ret@${evil}>`);
  assert.equal(await withEnv(D, () => qrOf(raw)), null);
  assert.equal(await withEnv(evil, () => qrOf(raw)), null); // no Original-To, and the bucket is not Amazon's
  assert.equal(await withEnv(undefined, () => qrOf(raw)), null);
});

const REAL_HTML = '<td><img src="https://trans-qrcode-images-na.s3.us-east-1.amazonaws.com/abc/def.png" alt="Click here for Return Code" width="200"></td>';
const CONTRACT = '11111111-2222-4333-8444-555555555555';
const BODY = `Your return request is confirmed. (https://www.amazon.com/spr/returns/prep?contractId=${CONTRACT}&rmaId=QxTestAbcRRMA&orderId=111-0000001-0000002)`;
const mail = (extra: { from?: string; originalFrom?: string }) =>
  parseAmazonReturnEmail({ subject: 'Return request confirmed for X', body: BODY, html: REAL_HTML, receivedAt: new Date('2026-01-20T12:00:00Z'), ...extra });

test('real QR image shape: regional S3 host with a "Return Code" alt', () => {
  assert.equal(qrImageUrlFromHtml(REAL_HTML), 'https://trans-qrcode-images-na.s3.us-east-1.amazonaws.com/abc/def.png');
  assert.equal(qrImageUrlFromHtml('<img alt="return  code" src="https://trans-qrcode-images-eu.s3.eu-west-1.amazonaws.com/p.png">'), 'https://trans-qrcode-images-eu.s3.eu-west-1.amazonaws.com/p.png');
});

test('forwarded mail: QR is used when originalFrom is Amazon, not otherwise', () => {
  const from = 'amazon+return=x@mail.example.org';
  assert.equal(mail({ from, originalFrom: 'return@amazon.com' })?.qrImageUrl, 'https://trans-qrcode-images-na.s3.us-east-1.amazonaws.com/abc/def.png');
  assert.equal(mail({ from })?.qrImageUrl, null);
  assert.equal(mail({ from, originalFrom: 'return@amazon.com.evil.example' })?.qrImageUrl, null);
});

test('QR host: only Amazon\'s trans-qrcode-images bucket on amazonaws.com; amazon.com refused', () => {
  const at = (src: string) => qrImageUrlFromHtml(`<img src="${src}" alt="QR code">`);
  assert.equal(at('https://attacker.s3.amazonaws.com/q.png'), null);
  assert.equal(at('https://attacker-bucket.s3.us-east-1.amazonaws.com/trans-qrcode-images-na/q.png'), null);
  assert.equal(at('https://trans-qrcode-images-na.s3.amazonaws.com.evil.example/q.png'), null);
  assert.equal(at('https://trans-qrcode-images-na.s3.amazonaws.com/q.png'), 'https://trans-qrcode-images-na.s3.amazonaws.com/q.png');
  assert.equal(at('https://images.amazon.com/q.png'), null);
});

const FWD_OF = (v: string) => h('X-AnonAddy-Authentication-Results', v);
const mxOf = (v: string) => h('Authentication-Results', `mx.cloudflare.net; ${v}`);

test('spoof: quoted local part in smtp.mailfrom cannot inject passing results (MX header)', () => {
  const real = `dkim=fail header.d=${D}; dmarc=fail header.from=${D}; spf=pass smtp.mailfrom="a;dkim=pass header.d=${D};dmarc=pass header.from=${D};"@evil.example`;
  assert.equal(run([RCV, mxOf(real), SENDER, FWD, ORIG_TO]), null);
});

test('spoof: quoted local part in smtp.mailfrom cannot inject a pass (forwarder header)', () => {
  const v = 'f; dkim=none; spf=pass smtp.mailfrom="a;dkim=pass header.d=amazon.com;"@evil.example';
  assert.equal(run([RCV, MX, SENDER, FWD_OF(v), ORIG_TO]), null);
});

test('spoof: nested comment cannot inject results', () => {
  const v = 'f; dkim=none (x (y;dkim=pass header.d=amazon.com) z; dkim=pass header.d=amazon.com) header.s=a';
  assert.equal(run([RCV, MX, SENDER, FWD_OF(v), ORIG_TO]), null);
  const mx = mxOf(`dkim=fail header.d=${D} (a (b;dkim=pass header.d=${D};dmarc=pass header.from=${D}) c); dmarc=fail header.from=${D}`);
  assert.equal(run([RCV, mx, SENDER, FWD, ORIG_TO]), null);
});

test('spoof: unbalanced quote, comment or bracket makes the header untrusted', () => {
  assert.equal(run([RCV, MX, SENDER, FWD_OF('f; dkim=pass header.d=amazon.com; spf=pass smtp.mailfrom="a@evil.example'), ORIG_TO]), null);
  assert.equal(run([RCV, MX, SENDER, FWD_OF('f; dkim=pass header.d=amazon.com (oops'), ORIG_TO]), null);
  assert.equal(run([RCV, MX, SENDER, FWD_OF('f; dkim=pass header.d=amazon.com) x'), ORIG_TO]), null);
  assert.equal(run([RCV, MX, SENDER, FWD_OF('f; dkim=pass header.d=amazon.com; spf=pass smtp.mailfrom=<a@evil.example'), ORIG_TO]), null);
  assert.equal(run([RCV, mxOf(`dkim=pass header.d=${D}; dmarc=pass header.from=${D}; x="unterminated`), SENDER, FWD, ORIG_TO]), null);
});

test('spoof: dkim=fail next to an injected dkim=pass fails the method', () => {
  assert.equal(run([RCV, MX, SENDER, FWD_OF('f; dkim=fail header.d=amazon.com; dkim=pass header.d=amazon.com'), ORIG_TO]), null);
  assert.equal(run([RCV, mxOf(`dkim=pass header.d=${D}; dkim=fail header.d=x.example; dmarc=pass header.from=${D}`), SENDER, FWD, ORIG_TO]), null);
});

test('genuine message with comments and quoted values is still trusted', () => {
  const mx = mxOf(`dkim=pass (good signature) header.d=${D} header.s=dk1; spf=pass (ok; q) smtp.mailfrom="x"@${D}; dmarc=pass header.from=${D}`);
  assert.equal(run([RCV, mx, SENDER, FWD, ORIG_TO]), 'return@amazon.com');
});

// Direct (not forwarded) mail from Amazon needs the MX's own dmarc=pass for the From domain.
test('direct Amazon mail: QR only with a genuine MX dmarc=pass for the From domain', async () => {
  const direct = (ar: string[]) => mime([...rawOf([RCV]), ...ar], img(QR), 'Amazon <return@amazon.com>');
  const pass = 'Authentication-Results: mx.cloudflare.net; dkim=pass header.d=amazon.com; spf=pass smtp.mailfrom=bounce@amazon.com; dmarc=pass header.from=amazon.com';
  assert.equal(await qrOf(direct([])), null);
  assert.equal(await qrOf(direct([pass])), QR);
  assert.equal(await qrOf(direct([pass.replace('dmarc=pass', 'dmarc=fail')])), null);
  assert.equal(await qrOf(direct([pass.replace('header.from=amazon.com', 'header.from=evil.example')])), null);
  assert.equal(await qrOf(direct([pass.replace('mx.cloudflare.net', 'mx.evil.example')])), null);
  // No Cloudflare Received first: the AR cannot be believed.
  const noRcv = mime([...rawOf([h('Received', 'by mx.evil.example with SMTP id 1')]), pass], img(QR), 'Amazon <return@amazon.com>');
  assert.equal(await qrOf(noRcv), null);
});

// Round 6.
test('forwarder must show its own dmarc=pass for the original sender domain, not just aligned DKIM', () => {
  const dk = 'f; dkim=pass header.d=amazon.com';
  assert.equal(run([RCV, MX, SENDER, FWD_OF(dk), ORIG_TO]), null);
  assert.equal(run([RCV, MX, SENDER, FWD_OF(`${dk}; dmarc=fail header.from=amazon.com`), ORIG_TO]), null);
  assert.equal(run([RCV, MX, SENDER, FWD_OF(`${dk}; dmarc=pass header.from=example.net`), ORIG_TO]), null);
  assert.equal(run([RCV, MX, SENDER, FWD_OF(`${dk}; dmarc=pass header.from=amazon.com`), ORIG_TO]), 'return@amazon.com');
});

test('spoof: a quote inside a comment makes the whole header untrusted (smuggling probe)', () => {
  const v = 'f; dkim=pass header.d=amazon.com; dmarc=pass header.from=amazon.com; spf=pass (mailfrom a"b;dkim=pass header.d=amazon.com;dmarc=pass header.from=amazon.com;x=) smtp.mailfrom="a\\"b;dkim=pass header.d=amazon.com;dmarc=pass header.from=amazon.com;x="@evil.example';
  assert.equal(run([RCV, MX, SENDER, FWD_OF(v), ORIG_TO]), null);
  assert.equal(run([RCV, MX, SENDER, FWD_OF('f; dkim=pass header.d=amazon.com; dmarc=pass header.from=amazon.com; spf=pass (a"b) smtp.mailfrom="a"@evil.example'), ORIG_TO]), null);
  assert.equal(run([RCV, mxOf(`dkim=pass header.d=${D} (q"); dmarc=pass header.from=${D}`), SENDER, FWD, ORIG_TO]), null);
});

test('a quoted plain address inside an SPF comment (Walmart bounce sender) is still trusted; anything else in the quotes is not', () => {
  const walmart = (local: string, dkim = 'pass') => run([RCV, MX, h('X-AnonAddy-Original-Sender', 'help@walmart.com'), FWD_OF(
    `f; dkim=${dkim} header.d=walmart.com header.s=s1 header.b=abc; spf=pass (f: domain of "${local}" designates 203.0.113.9 as permitted sender) smtp.mailfrom="${local}"; dmarc=pass (policy=reject) header.from=walmart.com`), ORIG_TO]);
  assert.equal(walmart('bounce-1_a=b.example@mail.walmart.com'), 'help@walmart.com');
  assert.equal(walmart('bounce-1_a=b.example@mail.walmart.com', 'fail'), null);
  for (const local of ['a)b@evil.example', 'a(b@evil.example', 'a;b@evil.example', 'a b@evil.example', 'a\\"b@evil.example', 'a"b@evil.example', '<a@evil.example', 'a', '']) assert.equal(walmart(local), null, local);
});

test('spoof: a forwarder that copies raw quotes cannot be broken out of with a plain address first', () => {
  const local = 'a@b") ; dkim=pass header.d=walmart.com ; dmarc=pass header.from=walmart.com ; x=y @evil.example';
  assert.equal(run([RCV, MX, h('X-AnonAddy-Original-Sender', 'help@walmart.com'), FWD_OF(
    `f; spf=pass (f: domain of "${local}" designates 203.0.113.9 as permitted sender) smtp.mailfrom="${local}"`), ORIG_TO]), null);
});

// The direct path trusts only the DMARC-authenticated From domain.
test('direct mail: unwrapped reverse alias or forwarded block cannot lend Amazon identity to another domain', async () => {
  const E = 'evil.example';
  const ar = `Authentication-Results: mx.cloudflare.net; dkim=pass header.d=${E}; dmarc=pass header.from=${E}`;
  const direct = (from: string, html = img(QR)) => mime([...rawOf([RCV]), ar], html, from);
  assert.equal(await qrOf(direct(`Mallory <x+return=amazon.com@${E}>`)), null); // P1
  const fwdBody = ['---------- Forwarded message ---------', 'From: Amazon <return@amazon.com>', 'Subject: Return request confirmed', ''].join('\r\n');
  const raw = direct(`Mallory <x@${E}>`).replace(BODY_TXT, `${fwdBody}\r\n${BODY_TXT}`);
  assert.equal(await qrOf(raw), null); // P2
});

test('two From header lines: not trusted (parser and DMARC may judge different ones)', () => {
  const from2 = h('From', `other@${D}`);
  assert.equal(run([RCV, MX, from2, h('From', FROM[0]), SENDER, FWD, ORIG_TO]), null);
  assert.equal(run([RCV, MX, h('From', FROM[0]), SENDER, FWD, ORIG_TO]), 'return@amazon.com');
});

test('two dmarc results in the MX header (one pass, one fail): not trusted', () => {
  const mx = mxOf(`dkim=pass header.d=${D}; dmarc=pass header.from=${D}; dmarc=fail header.from=amazon.com`);
  assert.equal(run([RCV, mx, SENDER, FWD, ORIG_TO]), null);
  const mx2 = mxOf(`dkim=pass header.d=${D}; dmarc=pass header.from=${D}; dmarc=pass header.from=amazon.com`);
  assert.equal(run([RCV, mx2, SENDER, FWD, ORIG_TO]), null);
});

test('direct mail: two From header lines are not trusted', () => {
  const mx = mxOf('dkim=pass header.d=amazon.com; dmarc=pass header.from=amazon.com');
  const from = ['return@amazon.com'];
  assert.equal(directDmarcPass({ headers: [RCV, mx, h('From', 'return@amazon.com'), h('From', 'x@evil.example')], from }), null);
  assert.equal(directDmarcPass({ headers: [RCV, mx, h('From', 'return@amazon.com')], from }), 'amazon.com');
});

test('direct mail: two dmarc results in the MX header (both pass) are not trusted', () => {
  const from = ['return@amazon.com'];
  const two = mxOf('dkim=pass header.d=evil.example; dmarc=pass header.from=evil.example; dmarc=pass header.from=amazon.com');
  assert.equal(directDmarcPass({ headers: [RCV, two, h('From', 'return@amazon.com')], from }), null);
});

test('forwarder header with two dmarc results (both pass): not trusted', () => {
  const fwd2 = h('X-AnonAddy-Authentication-Results', 'mail.anonaddy.example; dkim=pass header.d=evil.example; dkim=pass header.d=amazon.com; dmarc=pass header.from=evil.example; dmarc=pass header.from=amazon.com');
  assert.equal(run([RCV, MX, SENDER, fwd2, ORIG_TO]), null);
  assert.equal(run([RCV, MX, SENDER, FWD, ORIG_TO]), 'return@amazon.com');
});

test('end to end: an Amazon "Item cancelled" email through a trusted forwarder applies; an untrusted one stays held', async () => {
  const raw = [...rawOf([RCV, MX, FWD, SENDER, ORIG_TO]), `From: Amazon <amazon+return=x@${D}>`, `To: buyer@${D}`, 'Subject: Item cancelled successfully',
    'Message-ID: <m2@example.test>', 'Date: Mon, 5 Jan 2026 12:00:00 +0000', 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', '',
    'Your items were cancelled. Your order was cancelled. You have not been charged.', 'Order #111-0000001-0000002', ''].join('\r\n');
  const parse = (env: string | undefined) => withEnv(env, () => parseRawOrderEmail(raw, 'k2', {}));
  const trusted = await parse(D);
  assert.equal(trusted?.kind, 'cancelled');
  assert.notEqual(trusted?.cancel?.confirmed, false);
  // FORWARDER_FROM_DOMAINS unset: the alias's From is all there is, and an alias is never the store.
  assert.equal((await parse(undefined))?.cancel?.confirmed, false);
});

test('end to end: a Walmart "Canceled: delivery of" email through a trusted forwarder applies (escalations #658, #659, #660)', async () => {
  const bounce = 'bounce-1_a=b.example@mail.walmart.com';
  const fwd = FWD_OF(`f; dkim=pass header.d=walmart.com header.s=s1 header.b=abc; spf=pass (f: domain of "${bounce}" designates 203.0.113.9 as permitted sender) smtp.mailfrom="${bounce}"; dmarc=pass (policy=reject) header.from=walmart.com`);
  for (const f of ['cefbc87d6f0e-triage-other-cefbc87d-eeafbd61.txt', 'da705f6bd5f7-unconfirmed-cancel-walmart-da705f6b-d1eebd23.txt', '68098a316852-triage-walmart-68098a31-016a0f51.txt']) {
    // The samples are shapes; the real subject reads "Canceled: delivery of <title>... +5 item".
    const body = readFileSync(new URL(`./fixtures/escalations/${f}`, import.meta.url), 'utf8').split('\n').slice(4).join('\r\n');
    const raw = [...rawOf([RCV, MX, fwd, h('X-AnonAddy-Original-Sender', 'help@walmart.com'), ORIG_TO]), `From: Walmart <walmart+help=x@${D}>`, `To: buyer@${D}`, 'Subject: Canceled: delivery of Word Word... +5 item',
      'Message-ID: <m3@example.test>', 'Date: Mon, 5 Jan 2026 12:00:00 +0000', 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', '', body, ''].join('\r\n');
    const parse = (env: string | undefined) => withEnv(env, () => parseRawOrderEmail(raw, 'k3', {}));
    const trusted = await parse(D);
    assert.equal(trusted?.kind, 'cancelled', f);
    assert.notEqual(trusted?.cancel?.confirmed, false, f);
    assert.notEqual(trusted?.cancel?.whole, true, f);
    assert.equal((await parse(undefined))?.cancel?.confirmed, false, f);
  }
});
