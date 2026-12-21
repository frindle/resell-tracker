import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validatePlanFile } from './stepPlan.ts';
import { checkInputs, INTERPRETER_VERSION } from './plan2.ts';
import { isExtensionCommandType } from './extensionCommandTypes.ts';
import { scrubEgiftPayload, type EgiftDeps } from './amazonEgift.ts';
import {
  uberEgiftCommand, uberEgiftPayloadPrefix, checkUberEgiftCommand, parseUberCard, saveUberEgift, FETCH_UBER_EGIFT,
} from './uberEgift.ts';

// Synthetic values only.
const ID = '00000000-0000-4000-8000-000000000000';
const LINK = `https://www.uber.com/gifts/redeem?transactionId=${ID}&productType=giftcard`;
const CARD = 'TEST-AAAA-BBBB';
const PIN = 'TP1234';
const JPG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).toString('base64');
const planText = readFileSync(new URL('../config/plans.json', import.meta.url), 'utf8');

test('both gift plans validate, need interpreter 5 (Amazon 6, for click.front), and their commands map to them', () => {
  assert.equal(INTERPRETER_VERSION, 6);
  const r = validatePlanFile(JSON.parse(planText));
  assert.ok(r.ok, r.ok ? '' : r.reason);
  if (!r.ok) return;
  for (const [name, min] of [['uberEgift', 5], ['amazonEgift', 6]] as const) {
    assert.ok(r.file.plans2?.[name], name);
    assert.equal((JSON.parse(planText) as { plans: Record<string, { minInterpreter: number }> }).plans[name].minInterpreter, min);
  }
  assert.equal(r.file.commands?.[FETCH_UBER_EGIFT], 'uberEgift');
  assert.equal(isExtensionCommandType(FETCH_UBER_EGIFT), true);
});

test('the Uber plan opens only /gifts/redeem on uber.com and never clicks anything but the open control', () => {
  const plan = (JSON.parse(planText) as { plans: Record<string, { hosts: string[]; inputs: never; steps: { do: string; text?: string }[] }> }).plans.uberEgift;
  const ok = (link: string) => checkInputs(plan, { orderId: 1, linkId: 2, link }).ok;
  assert.equal(ok(LINK), true);
  for (const bad of [`http://www.uber.com/gifts/redeem?transactionId=${ID}`, 'https://www.uber.com/trips', `https://evil.example/gifts/redeem?transactionId=${ID}`, `https://www.uber.com.evil.example/gifts/redeem?transactionId=${ID}`]) assert.equal(ok(bad), false, bad);
  const clicks = JSON.stringify(plan.steps).match(/"do":"click"/g) ?? [];
  assert.equal(clicks.length, 1);
  assert.doesNotMatch(JSON.stringify(plan.steps), /redeem/i);
});

test('the Uber plan shows the page to the owner while waiting, and the shot ends at the number and PIN', () => {
  const steps = JSON.stringify((JSON.parse(planText) as { plans: { uberEgift: { steps: unknown } } }).plans.uberEgift.steps);
  assert.match(steps, /"show":true/);
  assert.match(steps, /"do":"shoot","to":\[\{"selector":"#cardNumber2"\},\{"selector":"#pinContainer"\}\]/);
});

test('the queue builds one command per link whose payload is the plan inputs', () => {
  const c = uberEgiftCommand(5, 9, LINK);
  assert.deepEqual([c.type, c.targetBrowser], ['FETCH_UBER_EGIFT', 'chrome']);
  assert.deepEqual(JSON.parse(c.payload), { orderId: 5, linkId: 9, link: LINK });
  assert.ok(c.payload.startsWith(uberEgiftPayloadPrefix(5, 9)));
  assert.ok(!c.payload.startsWith(uberEgiftPayloadPrefix(5, 90)));
  assert.ok(!scrubEgiftPayload(c.payload)!.includes(ID));
});

test('the card title gives the merchant, the page the value, number and PIN', () => {
  assert.deepEqual(parseUberCard({ cardNumber: ' TEST AAAA ', pin: 'PIN: 12 34', value: '$25.00', title: 'Example Shop eGift Card' }),
    { merchant: 'Example Shop', value: 25, cardNumber: 'TESTAAAA', pin: '1234' });
  assert.equal(parseUberCard({ cardNumber: CARD, pin: PIN, value: '$25', title: 'Gift Card Pickup' }), null);
  assert.equal(parseUberCard({ cardNumber: '', pin: PIN, value: '$25', title: 'Shop eGift Card' }), null);
  assert.equal(parseUberCard({ cardNumber: CARD, pin: PIN, value: '', title: 'Shop eGift Card' }), null);
});

const row = (over: Partial<{ type: string; payload: string | null; status: string }> = {}) => ({ type: FETCH_UBER_EGIFT, payload: uberEgiftCommand(5, 9, LINK).payload as string | null, status: 'running', ...over });
const data = (over: Record<string, unknown> = {}) => ({ orderId: 5, linkId: 9, cardNumber: CARD, pin: PIN, value: '$25.00', title: 'Example Shop eGift Card', ...over });

test('the result must match a running uberEgift command', () => {
  assert.equal(checkUberEgiftCommand(row(), data()), null);
  assert.ok(checkUberEgiftCommand(null, data()));
  assert.ok(checkUberEgiftCommand(row({ status: 'done' }), data()));
  assert.ok(checkUberEgiftCommand(row({ type: 'FETCH_AMAZON_EGIFT' }), data()));
  assert.ok(checkUberEgiftCommand(row(), data({ orderId: 6 })));
  assert.ok(checkUberEgiftCommand(row(), data({ linkId: 10 })));
  assert.ok(checkUberEgiftCommand(row({ payload: scrubEgiftPayload(row().payload) }), data()));
});

type Opts = { link?: { status: string; giftCardId: number | null } | null; visible?: boolean; cmd?: ReturnType<typeof row> | null };
function mk(o: Opts = {}) {
  const commits: Parameters<EgiftDeps['commitCapture']>[0][] = [];
  const deps: EgiftDeps = {
    findCommand: async () => (o.cmd === undefined ? row() : o.cmd),
    orderVisibleTo: async () => o.visible ?? true,
    findLink: async () => (o.link === undefined ? { status: 'pending', giftCardId: null } : o.link),
    saveFile: async (_id, _b, ext) => `stored${ext}`,
    commitCapture: async a => { commits.push(a); return 77; },
  };
  return { deps, commits };
}

test('the endpoint creates the card with the title merchant and the face value, and keeps the shot', async () => {
  const { deps, commits } = mk();
  const a = await saveUberEgift(deps, 1, 3, data(), [{ role: 'page', b64: JPG_B64 }]);
  assert.deepEqual(a, { status: 200, json: { ok: true, giftCardId: 77, files: 1 } });
  assert.deepEqual([commits[0].merchant, commits[0].value, commits[0].cardNumber, commits[0].pin, commits[0].giftCardId], ['Example Shop', 25, CARD, PIN, null]);
  assert.deepEqual(commits[0].files, [{ filename: 'stored.jpg', originalName: 'uber-egift.jpg', mimeType: 'image/jpeg' }]);
});

test('refusals save nothing, and no answer carries the link', async () => {
  const cases: [string, Opts, Record<string, unknown>, { role: string; b64: string }[]][] = [
    ['no command', { cmd: null }, data(), []],
    ['other order', { visible: false }, data(), []],
    ['no link', { link: null }, data(), []],
    ['captured', { link: { status: 'captured', giftCardId: 77 } }, data(), []],
    ['no number', {}, data({ cardNumber: '' }), []],
    ['junk number', {}, data({ cardNumber: '<b>x</b>' }), []],
    ['junk pin', {}, data({ pin: 'a b!' }), []],
    ['no merchant in the title', {}, data({ title: 'Gift Card Pickup' }), []],
    ['page is not a pdf or image', {}, data(), [{ role: 'page', b64: Buffer.from('<html>').toString('base64') }]],
  ];
  const outs: unknown[] = [];
  for (const [name, o, d, f] of cases) {
    const { deps, commits } = mk(o);
    const a = await saveUberEgift(deps, 1, 3, d, f);
    outs.push(a);
    assert.ok(a.status >= 400, name);
    assert.equal(commits.length, 0, name);
  }
  assert.ok(!JSON.stringify(outs).includes(ID));
});
