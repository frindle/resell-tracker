import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseRawOrderEmail } from './emailMessage.ts';
import { parseRetailNotice } from './emailNoise.ts';
import { planAutoImport, type PlanContext } from './emailAutoImportPlan.ts';

// Samples are escalation fixtures (shapes, synthetic): a placeholder in the subject becomes a plain word or figure.
function sample(name: string): { subject: string; body: string } {
  const [, , subj, , ...rest] = readFileSync(new URL(`./fixtures/escalations/${name}`, import.meta.url), 'utf8').split('\n');
  const subject = subj.replace(/^Subject:\s*/, '').replace(/<money>/g, '$5.00').replace(/<date>/g, 'Dec 5').replace(/<n>\+?/g, '5').replace(/<w>\+?/g, 'word');
  return { subject, body: rest.join('\n') };
}
const mail = (from: string, subject: string, body: string) =>
  [`From: ${from}`, 'To: sam@orders.example.test', `Subject: ${subject}`, 'Date: Mon, 30 Nov 2026 03:05:10 +0000', 'Message-ID: <m@x.test>', 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', '', body, ''].join('\r\n');
const AMZ = 'Amazon.com <order-update@amazon.com>', WMT = 'Walmart <help@walmart.com>';
const run = (from: string, name: string) => { const s = sample(name); return parseRawOrderEmail(mail(from, s.subject, s.body), 'k', {}); };

test('Amazon "item(s) cancelled" subjects without a colon are the store\'s own stated cancel', async () => {
  for (const f of ['fc60c8432ef8-triage-amazon-fc60c843.txt', '25a2deb11cd4-triage-amazon-25a2deb1.txt', '6c5e9e5e36af-unconfirmed-cancel-amazon-6c5e9e5e.txt', '3883e586ccb1-unconfirmed-cancel-amazon-3883e586.txt']) {
    const r = await run(AMZ, f);
    assert.equal(r?.kind, 'cancelled', f);
    assert.notEqual(r?.cancel?.confirmed, false, f);
  }
});

test('Amazon "item cancelled" forms that parsed before still do', async () => {
  for (const s of ['Item cancelled', '2 items cancelled successfully: Widget', 'Item cancelled: Widget']) {
    const r = await parseRawOrderEmail(mail(AMZ, s, 'Your order was cancelled.\nOrder #111-0000000-0000000\n'), 'k', {});
    assert.notEqual(r?.cancel?.confirmed, false, s);
  }
  // Still held: a cancel word with a condition, from a sender that is not the store.
  const r = await parseRawOrderEmail(mail('Someone <x@elsewhere.test>', 'Item cancelled word', 'Your order was cancelled.'), 'k', {});
  assert.equal(r?.cancel?.confirmed, false);
});

test('Amazon delivery notices and Walmart return reminders / deliverable-items notices are recognized notices', async () => {
  for (const [from, f] of [[AMZ, 'dda2947396c5-triage-amazon-dda29473.txt'], [AMZ, '69eac3bb1c39-triage-amazon-69eac3bb.txt'], [AMZ, 'c0ce8559454a-triage-amazon-c0ce8559.txt'],
    [WMT, '64b84d5ac572-triage-walmart-64b84d5a.txt'], [WMT, 'cae533184923-triage-walmart-cae53318.txt']]) {
    const r = await run(from, f);
    assert.equal(r?.retailNotice, true, f);
    assert.equal(r?.noise, undefined, f);
  }
});

test('an Amazon Pay receipt (a payment to another merchant, which nothing reads) is a held notice (#624)', async () => {
  const r = await run(AMZ, '8765ecfc1ee5-triage-amazon-8765ecfc.txt');
  assert.equal(r?.kind, 'other');
  assert.equal(r?.retailNotice, true);
  assert.equal(parseRetailNotice('Walmart', 'other', 'Your payment to Word is complete'), false);
});

test('a retail notice is held once as an alert and writes nothing', async () => {
  const r = (await run(AMZ, 'dda2947396c5-triage-amazon-dda29473.txt'))!;
  const ctx: PlanContext = { rules: [{ userId: 1, pattern: 'sam@orders.example.test' }], onlyUserId: null, knownOrders: () => new Set(), shippingRules: () => [], now: Date.parse('2026-12-01T00:00:00Z') };
  const plan = planAutoImport([{ ...r, recipients: ['sam@orders.example.test'], date: '2026-11-30T03:05:10Z' }], ctx);
  assert.deepEqual(plan.held.map(h => [h.userId, h.reason]), [[1, 'needs-review']]);
  assert.equal(plan.users.size + plan.payments.length + plan.remittances.length + plan.noise.length, 0);
});

test('mail that reports money or an order event is never a retail notice', async () => {
  assert.equal(parseRetailNotice('Amazon', 'other', 'Delivered: your package'), false);
  assert.equal(parseRetailNotice('Amazon', 'refund', 'Delivery update'), false);
  assert.equal(parseRetailNotice('Walmart', 'refund', 'Your refund is on its way'), false);
  assert.equal(parseRetailNotice('Walmart', 'refund', 'Delivery items available'), false);
  assert.equal(parseRetailNotice('Walmart', 'other', 'Your refund is on its way'), false);
  assert.equal(parseRetailNotice('Costco', 'other', 'Delivery update'), false);
  // A Walmart refund notice (class d: already read) still parses as a refund with its amount.
  const s = sample('956d5f31544f-triage-walmart-956d5f31.txt');
  const r = await parseRawOrderEmail(mail(WMT, 'We issued a $5.00 refund for 2 items to your card', s.body.replace(/<[^>]*>/g, 'x')), 'k', {});
  assert.equal(r?.kind, 'refund');
  assert.equal(r?.retailNotice, undefined);
});
