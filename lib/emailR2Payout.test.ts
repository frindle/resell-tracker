import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseRawOrderEmail } from './emailMessage.ts';
import { classifyNonOrder, parseBfmrNotice } from './emailNoise.ts';

// Escalation fixtures (shapes, synthetic): a placeholder in the subject becomes a plain word or figure.
function sample(name: string): { subject: string; body: string } {
  const [, , subj, , ...rest] = readFileSync(new URL(`./fixtures/escalations/${name}`, import.meta.url), 'utf8').split('\n');
  const subject = subj.replace(/^Subject:\s*/, '').replace(/<money>/g, '$5.00').replace(/<n>\+?/g, '5').replace(/<w>\+?/g, 'word');
  return { subject, body: rest.join('\n') };
}
const mail = (from: string, subject: string, body: string) => [`From: ${from}`, 'To: sam@orders.example.test', `Subject: ${subject}`,
  'Date: Mon, 30 Nov 2026 03:05:10 +0000', 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', '', body, ''].join('\r\n');
const BFMR = 'BFMR <no-reply@mail.buyformeretail.com>';
const BG = 'BuyingGroup <no-reply@buyinggroup.com>';
const CC = 'CardCenter <x@cardcenter.cc>';
const opts = { shared: true, bgReceipts: true, noise: true };
const run = (from: string, name: string) => { const s = sample(name); return parseRawOrderEmail(mail(from, s.subject, s.body), `k-${name.slice(0, 8)}`, opts); };

test('BFMR payout-up ads (d: already noise) stay noise', async () => {
  for (const f of ['c5cc85b71d07-triage-other-c5cc85b7.txt', '73846787a0e1-triage-other-73846787.txt', '338509d3ed53-triage-other-338509d3.txt']) {
    assert.equal((await run(BFMR, f))?.noise?.reason, 'promo', f);
  }
});

test('a BFMR payment received mail is still a remittance, not noise (d)', async () => {
  const r = await run(BFMR, 'bacd33f917bd-triage-other-bacd33f9.txt');
  assert.equal(r?.noise, undefined);
  assert.ok(r?.remittance);
});

test('a CardCenter payment notice is group-status noise: the CardCenter payment sync records that payment (#622)', async () => {
  const r = await run(CC, 'bacd33f917bd-triage-other-bacd33f9.txt');
  assert.equal(r?.noise?.reason, 'group-status');
  assert.equal(r?.remittance, undefined);
  assert.equal(classifyNonOrder(['x@cardcenter.cc'], 'Payment issue on your account'), null);
});

test('BFMR payment-details changed and payout-account updated are held notices, never noise (d, c)', async () => {
  for (const f of ['2bb8ba25d906-triage-other-2bb8ba25.txt', '78f34492d486-triage-other-78f34492.txt']) {
    const r = await run(BFMR, f);
    assert.equal(r?.bfmrNotice, true, f);
    assert.equal(r?.noise, undefined, f);
    assert.equal(r?.remittance, undefined, f);
  }
});

test('real payout mail is not taken as the account notice or as noise', () => {
  const senders = ['no-reply@mail.buyformeretail.com'];
  for (const s of ['Payout sent', 'Payout account updated: payout sent $5.00', 'Payment received']) assert.equal(parseBfmrNotice(senders, s, ''), false, s);
  assert.equal(classifyNonOrder(senders, 'Payout account updated'), null);
  assert.equal(classifyNonOrder(senders, 'Payout sent', 'Payment Sent\nTotal 3 $5.00'), null);
});

test('BuyingGroup claim and deadline notices are held alerts (d)', async () => {
  for (const f of ['6c1cf62c5606-triage-other-6c1cf62c.txt', '42ffda6e5f64-triage-other-42ffda6e.txt', '281ff98dc7ed-triage-other-281ff98d.txt']) {
    const r = await run(BG, f);
    assert.deepEqual(r?.bgUploadDeadline, { commitmentId: null }, f);
    assert.equal(r?.noise, undefined, f);
  }
});

test('other BFMR mail still parses as before', async () => {
  assert.equal(await parseRawOrderEmail(mail(BFMR, 'Warehouse closed on Friday', 'Our warehouse is closed this Friday.\n'), 'k-other', opts), null);
});
