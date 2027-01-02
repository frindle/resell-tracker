import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validatePlanFile } from './stepPlan.ts';
import { checkInputs } from './plan2.ts';
import { isExtensionCommandType } from './extensionCommandTypes.ts';
import { REVIEWED_CODE_SOURCE } from './giftCardReview.ts';
import { scrubEgiftPayload } from './amazonEgift.ts';
import { planRetry } from './extensionCommandActions.ts';
import {
  costcoEgiftCommand, costcoRealPayloadWhere, checkCostcoEgiftCommand, costcoCard, parseCostcoTitle, saveCostcoEgift,
  FETCH_COSTCO_EGIFT, COSTCO_EGIFT_PLAN, type CostcoEgiftDeps,
} from './costcoEgift.ts';

// Synthetic values only.
const LINK = 'https://www.memberedelivery.com/?login=FAKE-LOGIN-TOKEN&lang=EN';
const EMAIL = 'someone@example.test';
const PIN16 = 'ABCD1234EFGH5678';
const JPG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]).toString('base64');
const planText = readFileSync(new URL('../config/plans.json', import.meta.url), 'utf8');
type Step = { id: string; do: string; [k: string]: unknown };
const plans = (JSON.parse(planText) as { plans: Record<string, { inputs: never; steps: Step[] }> }).plans;
const plan = plans[COSTCO_EGIFT_PLAN];

test('the plan passes the plan validator and FETCH_COSTCO_EGIFT maps to it', () => {
  const r = validatePlanFile(JSON.parse(planText));
  assert.ok(r.ok, r.ok ? '' : r.reason);
  if (!r.ok) return;
  assert.ok(r.file.plans2?.[COSTCO_EGIFT_PLAN]);
  assert.deepEqual(r.file.plans2![COSTCO_EGIFT_PLAN].hosts, ['www.memberedelivery.com']);
  assert.equal(r.file.commands?.[FETCH_COSTCO_EGIFT], COSTCO_EGIFT_PLAN);
  assert.equal(isExtensionCommandType(FETCH_COSTCO_EGIFT), true);
  // The old format-1 plan still serves the shadow dry runs.
  assert.ok(plans.costcoEgift);
});

test('the plan takes only a memberedelivery.com https link and a plain email', () => {
  const ok = (over: Record<string, unknown>) => checkInputs(plan as never, { orderId: 1, dryRun: 0, link: LINK, email: EMAIL, ...over }).ok;
  assert.equal(ok({}), true);
  assert.equal(ok({ dryRun: 1 }), true);
  for (const bad of ['http://www.memberedelivery.com/?login=x', 'https://evil.example/?login=x', 'https://www.memberedelivery.com.evil.example/?login=x']) assert.equal(ok({ link: bad }), false, bad);
  assert.equal(ok({ email: 'not an email' }), false);
  assert.equal(ok({ dryRun: 2 }), false);
});

test('the plan never clicks Send Gift: one click opens the card tab, one presses next', () => {
  const clicks: Step[] = [];
  const walk = (ss: Step[]) => { for (const s of ss) { if (s.do === 'click') clicks.push(s); for (const k of ['steps', 'then', 'else']) if (Array.isArray(s[k])) walk(s[k] as Step[]); } };
  walk(plan.steps);
  assert.deepEqual(clicks.map(c => c.id), ['access', 'cardNext']);
  assert.doesNotMatch(JSON.stringify(clicks), /send/i);
  assert.equal(clicks[0].follow, true);
});

// What the extension does with a plan regex: compiled with the 'i' flag and run over the page's text.
const rx = (src: string) => new RegExp(src, 'i'); // nosemgrep
const cardsStep = plan.steps.find(s => s.id === 'cards')!;
const inner = cardsStep.steps as Step[];
const fields = (inner.find(s => s.id === 'cardRead')!.fields) as Record<string, { regex?: string; group?: number }>;
const lastRx = rx(((inner.find(s => s.id === 'cardLast')!.when) as { text: string }).text);
const readPage = (text: string) => Object.fromEntries(Object.entries(fields).filter(([, f]) => f.regex).map(([k, f]) => {
  const m = rx(f.regex!).exec(text);
  return [k, m ? m[f.group ?? 1] : null];
}));

test('a page with only a PIN gives the PIN; a page with Code and PIN gives both; the instruction line is not a PIN', () => {
  const doorDash = '1 of 4\nDoorDash $50 eGift Cards\nEnter your gift card PIN\nPIN: ' + PIN16;
  assert.deepEqual([readPage(doorDash).code, readPage(doorDash).pin, readPage(doorDash).n, readPage(doorDash).of], [null, PIN16, '1', '4']);
  const uber = '2 of 4\nUber $25 eGift Card\nCode: TESTCODE-0001\nPIN: 4321';
  assert.deepEqual([readPage(uber).code, readPage(uber).pin], ['TESTCODE-0001', '4321']);
});

// A small stand-in for the run of the card loop: the extension runs the same steps against real pages.
function runLoop(items: number, pages: string[]) {
  let finished = false; let posted = 0; let at = 0;
  for (let i = 0; i < items; i++) {
    const text = pages[at];
    if (text === undefined) break;
    posted++;
    if (lastRx.test(text)) { finished = true; break; }
    at++; // the next button; when there is no next page the click fails (ended-early)
  }
  return { finished, posted };
}
const page = (n: number, of: number) => `${n} of ${of}\nExample $10 eGift Cards\nPIN: ${PIN16}`;

test('4 of 4 ends the run as done; a run that stops at 2 of 4 fails (the plan ends with a fail unless it saw the last card)', () => {
  const all = runLoop(4, [1, 2, 3, 4].map(n => page(n, 4)));
  assert.deepEqual(all, { finished: true, posted: 4 });
  const short = runLoop(4, [1, 2].map(n => page(n, 4)));
  assert.deepEqual(short, { finished: false, posted: 2 });
  // A next press that does not change the page cannot reach 4 of 4 in four turns either.
  assert.equal(runLoop(4, [page(1, 4), page(1, 4), page(1, 4), page(1, 4), page(4, 4)]).finished, false);
  assert.equal(lastRx.test('1 of 1'), true);
  assert.equal(lastRx.test('2 of 4'), false);
  const end = plan.steps[plan.steps.length - 1];
  assert.deepEqual(end.when, { not: { var: 'finished' } });
  assert.deepEqual((end.then as Step[])[0], { id: 'short', do: 'fail', code: 'ended-early' });
  assert.deepEqual(plan.steps.find(s => s.id === 'finished'), { id: 'finished', do: 'set', into: 'finished', value: false });
});

test('the plan shows the page to the owner while it waits (a bot check), and never tries to pass one', () => {
  const text = JSON.stringify(plan.steps);
  assert.match(text, /"show":true/);
  assert.doesNotMatch(text, /Incapsula/i);
});

test('the title gives the merchant and face value, the page the code or PIN', () => {
  assert.deepEqual(parseCostcoTitle('DoorDash $50 eGift Cards'), { merchant: 'DoorDash', value: 50 });
  assert.deepEqual(parseCostcoTitle('Uber Eats $1,250.50 eGift Card'), { merchant: 'Uber Eats', value: 1250.5 });
  assert.equal(parseCostcoTitle('Gift Cards'), null);
  // PIN only: the PIN is the card number and no PIN is stored.
  assert.deepEqual(costcoCard({ code: null, pin: PIN16, title: 'DoorDash $50 eGift Cards' }), { merchant: 'DoorDash', value: 50, cardNumber: PIN16, pin: null, codeSource: REVIEWED_CODE_SOURCE });
  // Code and PIN: both stored; PIN equal to the code: one.
  assert.equal(costcoCard({ code: 'TEST-CODE-1', pin: '4321', title: 'Uber $25 eGift Card' })!.pin, '4321');
  assert.equal(costcoCard({ code: 'TESTCODE1', pin: 'TESTCODE1', title: 'Uber $25 eGift Card' })!.pin, null);
  // No title on the card page: the redemption page's title is used; none at all: held for review.
  assert.equal(costcoCard({ code: 'TESTCODE1', title: null, itemTitle: 'Uber $25 eGift Card' })!.merchant, 'Uber');
  assert.equal(costcoCard({ code: 'TESTCODE1', title: null, itemTitle: null })!.value, 0);
  assert.equal(costcoCard({ code: null, pin: null }), null);
  assert.equal(costcoCard({ code: 'abc' }), null);
});

test('the command payload is the plan inputs; the queue finds real runs by text and never a dry run', () => {
  const c = costcoEgiftCommand(5, LINK, EMAIL);
  assert.deepEqual([c.type, c.targetBrowser], [FETCH_COSTCO_EGIFT, 'chrome']);
  assert.deepEqual(JSON.parse(c.payload), { orderId: 5, dryRun: 0, link: LINK, email: EMAIL });
  const dry = costcoEgiftCommand(5, LINK, EMAIL, true);
  const w = costcoRealPayloadWhere(5);
  const hits = (payload: string) => w.OR.some(o => typeof o.payload === 'string' ? o.payload === payload : payload.startsWith(o.payload.startsWith));
  assert.equal(hits(c.payload), true);
  assert.equal(hits(scrubEgiftPayload(c.payload)!), true);
  assert.equal(hits(dry.payload), false);
  assert.equal(hits(scrubEgiftPayload(dry.payload)!), false);
  assert.equal(hits(costcoEgiftCommand(50, LINK, EMAIL).payload), false);
  const gone = scrubEgiftPayload(c.payload)!;
  assert.ok(!gone.includes('FAKE-LOGIN-TOKEN') && !gone.includes('example.test'));
});

test('retry: a failed read is queued again from the order; a done one and a lost payload are not', () => {
  const failed = { id: 1, type: FETCH_COSTCO_EGIFT, payload: '{"orderId":7,"dryRun":0}', status: 'failed', targetBrowser: 'chrome' };
  assert.deepEqual(planRetry(failed, [failed]), { kind: 'costco', orderId: 7, dryRun: false });
  assert.deepEqual(planRetry({ ...failed, payload: '{"orderId":7,"dryRun":1}' }, []), { kind: 'costco', orderId: 7, dryRun: true });
  assert.deepEqual(planRetry({ ...failed, status: 'done' }, []), { kind: 'unsupported' });
  assert.deepEqual(planRetry({ ...failed, payload: null }, []), { kind: 'unsupported' });
  const pending = { ...failed, status: 'pending', payload: costcoEgiftCommand(7, LINK, EMAIL).payload };
  assert.deepEqual(planRetry(pending, [pending]), { kind: 'already', id: 1 });
});

type Saved = { userId: number; orderId: number; merchant: string; cardNumber: string; pin: string | null; image: boolean };
function mk(payload: string | null = costcoEgiftCommand(5, LINK, EMAIL).payload, status = 'running') {
  const saved: Saved[] = [];
  const deps: CostcoEgiftDeps = {
    findCommand: async () => ({ type: FETCH_COSTCO_EGIFT, payload, status }),
    saveCard: async (userId, orderId, card, image) => { saved.push({ userId, orderId, merchant: card.merchant, cardNumber: card.cardNumber, pin: card.pin, image: !!image }); return { status: 200, json: { saved: true } }; },
  };
  return { deps, saved };
}
const data = (over: Record<string, unknown> = {}) => ({ orderId: 5, code: null, pin: PIN16, title: 'DoorDash $50 eGift Cards', itemTitle: null, n: '1', of: '4', ...over });

test('a result is saved through the shared save, with the photo', async () => {
  const { deps, saved } = mk();
  const a = await saveCostcoEgift(deps, 1, 3, data(), [{ role: 'page', b64: JPG_B64 }]);
  assert.deepEqual(a, { status: 200, json: { saved: true } });
  assert.deepEqual(saved, [{ userId: 1, orderId: 5, merchant: 'DoorDash', cardNumber: PIN16, pin: null, image: true }]);
});

test('a dry run saves nothing and answers with counts only', async () => {
  const { deps, saved } = mk(costcoEgiftCommand(5, LINK, EMAIL, true).payload);
  const a = await saveCostcoEgift(deps, 1, 3, data(), [{ role: 'page', b64: JPG_B64 }]);
  assert.deepEqual(a, { status: 200, json: { ok: true, dryRun: true, cards: 1 } });
  assert.equal(saved.length, 0);
  assert.ok(!JSON.stringify(a).includes(PIN16));
});

test('results that do not match a running costcoEgiftCards command are refused and nothing is saved', async () => {
  assert.equal(checkCostcoEgiftCommand(null, data()), 'unknown command');
  const cases: [string, ReturnType<typeof mk>, number | null, Record<string, unknown>][] = [
    ['no command id', mk(), null, data()],
    ['not running', mk(undefined, 'done'), 3, data()],
    ['other order', mk(), 3, data({ orderId: 6 })],
    ['lost payload', mk(null), 3, data()],
    ['no code or pin', mk(), 3, data({ pin: null })],
  ];
  for (const [name, { deps, saved }, id, d] of cases) {
    const a = await saveCostcoEgift(deps, 1, id, d, []);
    assert.ok(a.status >= 400, name);
    assert.equal(saved.length, 0, name);
    assert.ok(!JSON.stringify(a).includes(PIN16), name);
  }
});
