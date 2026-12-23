import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseRawOrderEmail } from './emailMessage.ts';
import { classifyNonOrder } from './emailNoise.ts';
import { planAutoImport, needsAttention, type PlanContext } from './emailAutoImportPlan.ts';

// Samples are escalation fixtures (shapes, synthetic): a placeholder in the subject becomes a plain word or figure.
function sample(name: string): { subject: string; body: string } {
  const [, , subj, , ...rest] = readFileSync(new URL(`./fixtures/escalations/${name}`, import.meta.url), 'utf8').split('\n');
  const subject = subj.replace(/^Subject:\s*/, '').replace(/<money>/g, '$5.00').replace(/<date>/g, 'Dec 5').replace(/<n>\+?/g, '5').replace(/<w>\+?/g, 'word');
  return { subject, body: rest.join('\n') };
}

function mail(subject: string, body: string): string {
  return ['From: BFMR <no-reply@mail.buyformeretail.com>', 'To: sam@orders.example.test', `Subject: ${subject}`,
    'Date: Mon, 30 Nov 2026 03:05:10 +0000', 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', '', body, ''].join('\r\n');
}

const opts = { shared: true, bgReceipts: true, noise: true };
const run = (name: string) => { const s = sample(name); return parseRawOrderEmail(mail(s.subject, s.body), `k-${name.slice(0, 8)}`, opts); };

const PROMO = [
  '045820414a8c-unparsed-buyformeretail-04582041.txt', '1113750db6e0-unparsed-buyformeretail-1113750d.txt',
  'a97b4f8ae5fd-unparsed-buyformeretail-a97b4f8a.txt', '56844a506fd3-unparsed-buyformeretail-56844a50.txt',
  'e55804d5cfc1-unparsed-buyformeretail-e55804d5.txt', 'fa6c12f91bc8-unparsed-buyformeretail-fa6c12f9.txt',
  '4b994cfbcc3d-unparsed-buyformeretail-4b994cfb.txt', '92f5584efa1f-unparsed-buyformeretail-92f5584e.txt',
  'f148ced410c5-unparsed-buyformeretail-f148ced4.txt', 'fc3dd94e4140-unparsed-buyformeretail-fc3dd94e.txt',
  '98634b91fc3d-unparsed-buyformeretail-98634b91.txt', 'fa6c12f91bc8-unparsed-buyformeretail-fa6c12f9-1b7572d9.txt',
];
const NOTICE = [
  '347d381a3556-unparsed-buyformeretail-347d381a.txt', 'd9c655178467-unparsed-buyformeretail-d9c65517.txt',
  'f9929166c95a-unparsed-buyformeretail-f9929166.txt', '9a0dc4e00674-unparsed-buyformeretail-9a0dc4e0.txt',
  '512d6e220d49-unparsed-buyformeretail-512d6e22.txt', 'a9ac4a4660a1-unparsed-buyformeretail-a9ac4a46.txt',
  'f9fe23023266-unparsed-buyformeretail-f9fe2302.txt',
];

test('BFMR deal blasts, payout-up/down ads included, are noise', async () => {
  for (const f of PROMO) assert.equal((await run(f))?.noise?.reason, 'promo', f);
});

test('a BFMR holiday notice is noise (policy)', async () => {
  assert.equal((await run('990865851cc7-unparsed-buyformeretail-99086585.txt'))?.noise?.reason, 'policy');
});

test('a BFMR thank-you letter is noise (policy); a thank-you for tracking or money is not', async () => {
  const f = '7280353e787e-unparsed-buyformeretail-7280353e-cf1f58ea.txt';
  const r = await run(f);
  assert.equal(r?.noise?.reason, 'policy');
  assert.equal(r?.bfmrNotice, undefined);
  const senders = ['no-reply@mail.buyformeretail.com'];
  const { body } = sample(f);
  assert.equal(classifyNonOrder(senders, '🎁 Thank you for word the word a word! 🎁', body)?.reason, 'policy');
  for (const s of ['Thank you for submitting your tracking', 'Thank you for your payment', 'Thank you for your patience: payouts delayed', 'Thank you for your order']) {
    assert.equal(classifyNonOrder(senders, s, body), null, s);
  }
  assert.equal(classifyNonOrder(senders, 'Thank you for word the word a word', 'Payment Sent\nTotal 3 $120.00\n' + body), null);
});

test('BFMR deadline digests, payment-details changes and support replies are recognized notices', async () => {
  for (const f of NOTICE) {
    const r = await run(f);
    assert.equal(r?.bfmrNotice, true, f);
    assert.equal(r?.noise, undefined, f);
  }
});

test('a real BFMR payout or payment is never noise, even with a deal-like subject word', async () => {
  const senders = ['no-reply@mail.buyformeretail.com'];
  for (const s of ['Payout sent', 'Payment sent for your deals', 'Your payout of $120.00 was paid', 'Payment received']) assert.equal(classifyNonOrder(senders, s), null, s);
  assert.equal(classifyNonOrder(senders, 'Payout sent', 'Payment Sent\nTotal 3 $120.00'), null);
  assert.equal(classifyNonOrder(senders, 'Payout raised $5.00 above retail', 'we raised our payout for the following deal')?.reason, 'promo');
  // An ad wording next to a sent-payment table is still not noise.
  assert.equal(classifyNonOrder(senders, 'Payout sent', 'we raised our payout for the following deal\nPayment Sent\nTotal 3 $120.00'), null);
  // A new-deal footer under a bare payment table (no "payment sent" words) is still not noise.
  assert.equal(classifyNonOrder(senders, 'Your payout', 'Total 3 $120.00\nWe added a new deal for you'), null);
});

test('a BFMR notice is held once as an alert and writes nothing', async () => {
  const r = (await run('9a0dc4e00674-unparsed-buyformeretail-9a0dc4e0.txt'))!;
  const ctx: PlanContext = { rules: [{ userId: 1, pattern: 'sam@orders.example.test' }], onlyUserId: null, knownOrders: () => new Set(), shippingRules: () => [], now: Date.parse('2026-12-01T00:00:00Z') };
  const plan = planAutoImport([{ ...r, recipients: ['sam@orders.example.test'], date: '2026-11-30T03:05:10Z' }], ctx);
  assert.deepEqual(plan.held.map(h => [h.userId, h.reason]), [[1, 'needs-review']]);
  assert.ok(plan.held.every(h => needsAttention(h.reason)));
  assert.equal(plan.users.size + plan.payments.length + plan.remittances.length + plan.noise.length, 0);
});

test('other BFMR mail still parses as before: no notice, no noise', async () => {
  const r = await parseRawOrderEmail(mail('Warehouse closed on Friday', 'Hi Sam,\nOur warehouse is closed this Friday.\n'), 'k-other', opts);
  assert.equal(r, null);
});
