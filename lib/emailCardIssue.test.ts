import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRawOrderEmail } from './emailMessage.ts';
import { planAutoImport, actionNeededText, sendActionNeededAlerts, type PlanContext } from './emailAutoImportPlan.ts';
import { triageCandidates } from './inboxTriage.ts';

const NOW = Date.parse('2026-12-01T20:00:00Z');
const opts = { shared: true, bgReceipts: true, noise: true };
const BODY = 'an issue has been found with your card 111122223333\nplease add a card image and a proof of purchase; payment may be on hold\n';

function raw(from: string, subject: string, body = BODY): string {
  return [`From: ${from}`, 'To: sam@orders.example.test', `Subject: ${subject}`, 'Date: Mon, 30 Nov 2026 12:00:00 +0000',
    'Message-ID: <t@test>', 'Content-Type: text/plain; charset=utf-8', '', body].join('\r\n');
}
const ctx = (rules: PlanContext['rules'] = [{ userId: 1, pattern: 'sam@orders.example.test' }]): PlanContext =>
  ({ rules, onlyUserId: null, knownOrders: () => new Set(), shippingRules: () => [], now: NOW });
const parse = (from: string, subject: string) => parseRawOrderEmail(raw(from, subject), 'k1', opts);

test('a CardCenter "Card issue" mail is flagged, also forwarded; known CardCenter mail stays noise', async () => {
  assert.equal((await parse('support@cardcenter.cc', 'Card issue 111122223333'))?.cardIssue, true);
  assert.equal((await parse('support@cardcenter.cc', 'Fwd: Card issue 111122223333'))?.cardIssue, true);
  assert.equal((await parse('support@other.example', 'Card issue 111122223333'))?.cardIssue, undefined);
  for (const s of ['New sign-in to your account', 'Cards submitted', 'Payment 111122 for $12.50 USD']) {
    const e = await parse('support@cardcenter.cc', s);
    assert.ok(e?.noise, s);
    assert.equal(e?.cardIssue, undefined, s);
  }
});

test('the plan holds it as action-needed, pushes once, and triage opens nothing', async () => {
  const email = (await parse('support@cardcenter.cc', 'Card issue 111122223333'))!;
  const plan = planAutoImport([email], ctx());
  assert.equal(plan.actionNeeded.length, 1);
  assert.equal(plan.held.length, 1);
  assert.equal(plan.held[0].reason, 'action-needed');
  assert.equal(triageCandidates([['c1', email]]).length, 0);
  const sent: string[] = [];
  let saved: string[] = [];
  const deps = { alerted: async () => saved, save: async (ids: string[]) => { saved = ids; }, findOrder: async () => undefined, push: async (_u: number, _a: unknown, t: string) => { sent.push(t); } };
  await sendActionNeededAlerts(plan.actionNeeded, deps);
  await sendActionNeededAlerts(plan.actionNeeded, deps);
  assert.deepEqual(sent, ['CardCenter reported a problem with a card and may hold its payment. Open the email and answer it.']);
  assert.equal(actionNeededText(plan.actionNeeded[0]), sent[0]);
});

test('an unassigned one is held without a push', async () => {
  const email = (await parse('support@cardcenter.cc', 'Card issue 111122223333'))!;
  const plan = planAutoImport([email], ctx([]));
  assert.equal(plan.actionNeeded.length, 0);
  assert.equal(plan.held[0].reason, 'unassigned');
});

test('the card id comes from the "New comment" subject, also behind a reverse alias, and reaches the plan', async () => {
  const from = 'x+support=cardcenter.cc@alias.example.test';
  assert.equal((await parse(from, 'Card issue reported'))?.cardIssue, true);
  const email = (await parse(from, 'New comment on DoorDash $50.00 gift card (#1234567)'))!;
  assert.equal(email.ccCardId, '1234567');
  assert.equal(planAutoImport([email], ctx()).actionNeeded[0].ccCardId, '1234567');
  assert.equal((await parse('support@other.example', 'New comment on DoorDash $50.00 gift card (#1234567)'))?.cardIssue, undefined);
});
