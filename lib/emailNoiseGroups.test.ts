import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseRawOrderEmail } from './emailMessage.ts';
import { classifyNonOrder, parseBfmrNotice } from './emailNoise.ts';

// Samples are escalation fixtures (shapes, synthetic): a placeholder in the subject becomes a plain word or figure.
function sample(name: string): { subject: string; body: string } {
  const [, , subj, , ...rest] = readFileSync(new URL(`./fixtures/escalations/${name}`, import.meta.url), 'utf8').split('\n');
  return { subject: subj.replace(/^Subject:\s*/, '').replace(/<w>\+?/g, 'word'), body: rest.join('\n') };
}
const BG = ['no-reply@mail.buyinggroup.com'];
const BFMR = ['no-reply@mail.buyformeretail.com'];

test('BuyingGroup daily deal digests, the thank-you note and the how-it-works guide are promo noise', () => {
  for (const f of [
    'b20d7748fed9-unparsed-buyinggroup-b20d7748.txt', '8fa79e7d8293-unparsed-buyinggroup-8fa79e7d.txt', '9ad6215e2201-unparsed-buyinggroup-9ad6215e.txt',
    'f254cb989888-unparsed-buyinggroup-f254cb98.txt', 'c72bcdf8ab53-unparsed-buyinggroup-c72bcdf8.txt',
  ]) {
    const s = sample(f);
    assert.equal(classifyNonOrder(BG, s.subject, s.body)?.reason, 'promo', f);
  }
});

test('a BuyingGroup "<word> update" notice that asks for nothing is promo noise', () => {
  const s = sample('9a144af53a05-unparsed-buyinggroup-9a144af5.txt');
  assert.equal(s.subject, 'word update');
  assert.equal(classifyNonOrder(BG, s.subject, s.body)?.reason, 'promo');
});

test('a BuyingGroup payout or payment is never noise, even from a digest-looking mail', () => {
  const digest = sample('b20d7748fed9-unparsed-buyinggroup-b20d7748.txt').body;
  assert.equal(classifyNonOrder(BG, 'Payout sent', 'Payment Sent\nTotal 3 $120.00\n' + digest), null);
  assert.equal(classifyNonOrder(BG, 'Your payout was paid', digest.replace(/here are our/g, 'here we are')), null);
  assert.equal(classifyNonOrder(BG, 'Payment received', ''), null);
  // A receipt whose footer carries the guide wording but no sent-payment table: the subject alone keeps it out of noise.
  assert.equal(classifyNonOrder(BG, 'Your receipt from BuyingGroup', 'Earn more on deals, then request a payout.'), null);
  assert.equal(classifyNonOrder(BG, 'Payment update', 'Hello Sam'), null);
  assert.equal(classifyNonOrder(BG, 'Receipt update', 'Hello Sam'), null);
  // Where to ship is real news: a warehouse or address update is never filed as noise.
  assert.equal(classifyNonOrder(BG, 'Warehouse update', 'Hello Sam'), null);
  assert.equal(classifyNonOrder(BG, 'Shipping address update', 'Hello Sam'), null);
});

test('the BFMR community letter is policy noise; a payment next to the same wording is not', () => {
  const s = sample('cd53383ac67a-unparsed-buyformeretail-cd53383a.txt');
  assert.equal(classifyNonOrder(BFMR, s.subject, s.body)?.reason, 'policy');
  assert.equal(classifyNonOrder(BFMR, s.subject, 'Payment Sent\nTotal 3 $120.00\n' + s.body), null);
  assert.equal(classifyNonOrder(BFMR, 'Payout sent', s.body), null);
});

test('a BigSky payment receipt is a held notice, never noise, and writes nothing', async () => {
  const s = sample('f2a953c5a133-unparsed-bigskybuyers-f2a953c5.txt');
  assert.equal(classifyNonOrder(['no-reply@bigskybuyers.com'], s.subject, s.body), null);
  assert.equal(parseBfmrNotice(['no-reply@bigskybuyers.com'], s.subject, s.body), true);
  const raw = ['From: BigSky <no-reply@bigskybuyers.com>', 'To: sam@orders.example.test', `Subject: ${s.subject}`, 'Date: Mon, 30 Nov 2026 03:05:10 +0000',
    'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', '', s.body, ''].join('\r\n');
  const r = await parseRawOrderEmail(raw, 'k-bigsky', { shared: true, bgReceipts: true, noise: true });
  assert.equal(r?.bfmrNotice, true);
  assert.equal(r?.noise, undefined);
  assert.equal(r?.remittance, undefined);
});

test('other BigSky and BFMR mail is still not a notice', () => {
  assert.equal(parseBfmrNotice(['no-reply@bigskybuyers.com'], 'Your receipt', 'Thanks for your order'), false);
  assert.equal(parseBfmrNotice(['no-reply@bigskybuyers.com'], 'Welcome', 'payment sent'), false);
  assert.equal(parseBfmrNotice(['no-reply@mail.buyformeretail.com'], 'Payment details changed', ''), true);
  assert.equal(parseBfmrNotice(['x@unknown.example.test'], 'Your receipt', 'payment sent'), false);
});

test('the BuyingGroup holiday thank-you note stays noise when it says you were paid; a payment table or payout subject next to it is not', () => {
  const s = sample('f254cb989888-unparsed-buyinggroup-f254cb98.txt');
  const paidNote = s.body.replace('you <w> paid and', "you've been paid and");
  assert.equal(classifyNonOrder(BG, s.subject, paidNote)?.reason, 'promo');
  assert.equal(classifyNonOrder(BG, s.subject, 'Payment Sent\nTotal 2 $120.00\n' + paidNote), null);
  assert.equal(classifyNonOrder(BG, 'Your payout was sent', paidNote), null);
  assert.equal(classifyNonOrder(BG, 'Your payout', "Payment details\nyou've been paid and your payout is today"), null);
});
