// Track Carrier as a signed plan: the trackCarrier plan in config/plans.json validates and carries every carrier
// word as data; an extension that cannot run it gets the TRACK_CARRIER command instead. Every number is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validatePlanFile, parseNegotiation } from './stepPlan.ts';
import { checkInputs, validatePlan2, type Plan2 } from './plan2.ts';
import { CARRIER_STATUS_WORDS, hasCarrierStatusWord } from './carrierPage.ts';
import {
  CARRIER_PLAN, CARRIER_PLAN_PAYLOAD_MARK, NEGOTIATION_MAX_AGE_MS, carrierPageUrl, carrierPlanPayload, checkCarrierPlanCommand, countQueuedItems,
  supportsTrackCarrierPlan, type SeenNegotiation,
} from './carrierPlan.ts';

const raw = JSON.parse(readFileSync(new URL('../config/plans.json', import.meta.url), 'utf8'));
const NUM = 'ZZ1234567890';
const NOW = new Date('2026-12-01T12:00:00Z');
const walk = (steps: any[], out: any[] = []): any[] => { for (const s of steps) { out.push(s); walk(s.then ?? [], out); walk(Array.isArray(s.else) ? s.else : [], out); } return out; };

test('the trackCarrier plan validates, needs the pause step and the pageWindow capability, and is served as available', () => {
  const r = validatePlanFile(raw);
  assert.equal(r.ok, true, r.ok ? '' : r.reason);
  const f = (r as { file: { plans2: Record<string, Plan2>; unavailable: Record<string, string> } }).file;
  assert.ok(f.plans2[CARRIER_PLAN], JSON.stringify(f.unavailable));
  assert.deepEqual(f.unavailable ?? {}, {});
  const p = raw.plans[CARRIER_PLAN];
  assert.deepEqual(p.hosts, ['www.fedex.com', 'www.ups.com']);
  assert.deepEqual([...p.needs].sort(), ['pageWindow', 'pause']);
  assert.ok(p.minInterpreter >= 3);
});

test('the plan holds the carrier words: the status words the parser uses, no-result, bot and title words', () => {
  const steps = walk(raw.plans[CARRIER_PLAN].steps);
  const settle = steps.find(s => s.id === 'settle');
  const ready = settle.until.any[0].text as string;
  const re = new RegExp(ready, 'i');
  for (const w of CARRIER_STATUS_WORDS) assert.match(`Tracking\n${w}\nmore`, re, w);
  // The plan and the parser agree on what a rendered result is.
  for (const t of ['Delivered', 'In transit', 'Signed for by: A.TESTER', 'How was your delivery?', 'nothing here']) assert.equal(re.test(t), hasCarrierStatusWord(t), t);
  const none = new RegExp(settle.until.any[1].text, 'i');
  assert.ok(none.test('We can’t find that tracking number. Please check'));
  assert.ok(none.test('Duplicate results found'));
  assert.ok(none.test('More than one shipment was found with the following tracking number(s)'));
  assert.ok(!none.test('Signed for by: A.TESTER'));
  const wall = steps.find(s => s.id === 'walled').when.any;
  const botText = new RegExp(wall[0].text, 'i');
  const botTitle = new RegExp(wall[1].title, 'i');
  assert.ok(botText.test('Access Denied') && botText.test('Are you a robot?'));
  assert.ok(!botText.test('Your Privacy Choices'), 'footer words are title-only');
  assert.ok(botTitle.test('Cookie consent') && botTitle.test('Blocked'));
  assert.ok(!botTitle.test('FedEx Tracking'));
});

test('the plan reads the page text and posts it with the carrier, number and url; no-result and bot walls fail with a code', () => {
  const steps = walk(raw.plans[CARRIER_PLAN].steps);
  const post = steps.find(s => s.do === 'post');
  assert.equal(post.to, 'result');
  assert.deepEqual(Object.keys(post.data).sort(), ['carrier', 'text', 'trackingNumber', 'url']);
  assert.deepEqual(steps.filter(s => s.do === 'fail').map(s => s.code).sort(), ['bot-check', 'no-result', 'page-timeout']);
  assert.ok(steps.filter(s => s.do === 'wait').every(s => s.optional === true), 'a timeout branches instead of failing blindly');
});

test('a mutated plan is refused: a step the interpreter lacks, an off-host open, a bad regex', () => {
  const mutate = (f: (p: any) => void) => { const c = JSON.parse(JSON.stringify(raw.plans[CARRIER_PLAN])); f(c); return validatePlan2(c); };
  assert.equal(validatePlan2(raw.plans[CARRIER_PLAN]).ok, true);
  assert.equal(mutate(p => { p.steps[0].do = 'teleport'; }).ok, false);
  assert.equal(mutate(p => { p.steps[1].url = 'https://evil.example.org/x'; }).ok, false);
  assert.equal(mutate(p => { walk(p.steps).find(s => s.id === 'settle').until.any[0].text = '('; }).ok, false);
  assert.equal(mutate(p => { p.steps[0].maxMs = 1; }).ok, false);
  assert.equal(mutate(p => { delete p.hosts; }).ok, false);
});

test('the inputs the scheduler sends pass the plan, and others do not', () => {
  const plan = raw.plans[CARRIER_PLAN] as Plan2;
  for (const item of [{ carrier: 'fedex' as const, trackingNumber: NUM }, { carrier: 'ups' as const, trackingNumber: '1ZZZ00000000000000' }]) {
    const inputs = (JSON.parse(carrierPlanPayload(item)) as { inputs: Record<string, unknown> }).inputs;
    assert.equal(checkInputs(plan, inputs).ok, true, item.carrier);
  }
  const good = JSON.parse(carrierPlanPayload({ carrier: 'fedex', trackingNumber: NUM })).inputs;
  assert.equal(checkInputs(plan, { ...good, carrier: 'dhl' }).ok, false);
  assert.equal(checkInputs(plan, { ...good, trackingNumber: 'lower case' }).ok, false);
  assert.equal(checkInputs(plan, { ...good, pageUrl: 'https://evil.example.org/track' }).ok, false);
  assert.equal(checkInputs(plan, { ...good, pageUrl: 'https://www.fedex.com/account/orders' }).ok, false);
});

test('page urls and the RUN_PLAN payload', () => {
  assert.equal(carrierPageUrl({ carrier: 'fedex', trackingNumber: NUM }), `https://www.fedex.com/fedextrack/?trknbr=${NUM}`);
  assert.equal(carrierPageUrl({ carrier: 'ups', trackingNumber: NUM }), `https://www.ups.com/track?tracknum=${NUM}`);
  const text = carrierPlanPayload({ carrier: 'ups', trackingNumber: NUM });
  assert.ok(text.includes(CARRIER_PLAN_PAYLOAD_MARK), 'the queue finds these commands by this text');
  assert.equal(JSON.parse(text).plan, CARRIER_PLAN);
});

const ADVERT = { interp: 3, steps: ['open', 'wait', 'pause'], caps: ['debugger', 'pageWindow'] };
const seen = (over: Partial<SeenNegotiation> = {}): SeenNegotiation => ({ ...ADVERT, at: NOW.getTime() - 3600_000, etag: '"v4"', ...over });

test('capability fallback: only an extension with the interpreter, step, capability and the current plan file gets the plan', () => {
  assert.equal(supportsTrackCarrierPlan(seen(), '"v4"', NOW), true);
  assert.equal(supportsTrackCarrierPlan(null, '"v4"', NOW), false, 'never seen: legacy command');
  assert.equal(supportsTrackCarrierPlan(seen({ interp: 2 }), '"v4"', NOW), false, 'interpreter 2 (1.8.x)');
  assert.equal(supportsTrackCarrierPlan(seen({ interp: null }), '"v4"', NOW), false);
  assert.equal(supportsTrackCarrierPlan(seen({ caps: ['debugger'] }), '"v4"', NOW), false, 'no pageWindow');
  assert.equal(supportsTrackCarrierPlan(seen({ steps: ['open', 'wait'] }), '"v4"', NOW), false, 'no pause');
  assert.equal(supportsTrackCarrierPlan(seen({ etag: null }), '"v4"', NOW), false, 'has not confirmed the plan file yet');
  assert.equal(supportsTrackCarrierPlan(seen({ etag: '"v3"' }), '"v4"', NOW), false, 'holds an older plan file');
  assert.equal(supportsTrackCarrierPlan(seen(), null, NOW), false, 'the tracker has no valid plan file');
  assert.equal(supportsTrackCarrierPlan(seen({ at: NOW.getTime() - NEGOTIATION_MAX_AGE_MS - 1 }), '"v4"', NOW), false, 'stale');
  assert.equal(supportsTrackCarrierPlan(seen({ at: NOW.getTime() + 3_600_000 }), '"v4"', NOW), false, 'from the future');
});

test('what the extension advertises on its plan fetch reaches the check', () => {
  const n = parseNegotiation('?interp=3&steps=open,wait,pause&caps=debugger,pageWindow');
  assert.equal(supportsTrackCarrierPlan({ ...n, at: NOW.getTime(), etag: '"v4"' }, '"v4"', NOW), true);
  const old = parseNegotiation('?interp=2&steps=open,wait');
  assert.equal(supportsTrackCarrierPlan({ ...old, at: NOW.getTime(), etag: '"v4"' }, '"v4"', NOW), false);
});

test('plan commands count toward the daily cap like the old command', () => {
  const legacy = JSON.stringify({ userId: 1, items: [{ carrier: 'fedex', trackingNumber: NUM }, { carrier: 'ups', trackingNumber: NUM }], statusWords: [] });
  const one = carrierPlanPayload({ carrier: 'fedex', trackingNumber: NUM });
  assert.equal(countQueuedItems([legacy, one, one, null, 'junk']), 4);
  assert.equal(countQueuedItems([JSON.stringify({ plan: 'amazonReturnLabel', inputs: {} })]), 0);
});

test('a plan result is saved only for the running RUN_PLAN command that asked for that number', () => {
  const payload = carrierPlanPayload({ carrier: 'fedex', trackingNumber: NUM });
  const row = (over: Record<string, unknown> = {}) => ({ type: 'RUN_PLAN', payload, status: 'running', ...over });
  const data = { carrier: 'fedex', trackingNumber: NUM, url: carrierPageUrl({ carrier: 'fedex', trackingNumber: NUM }), text: 'Delivered' };
  assert.equal(checkCarrierPlanCommand(row(), data), null);
  assert.match(checkCarrierPlanCommand(null, data)!, /unknown command/);
  assert.match(checkCarrierPlanCommand(row({ status: 'done' }), data)!, /not running/);
  assert.match(checkCarrierPlanCommand(row({ type: 'TRACK_CARRIER' }), data)!, /not a plan command/);
  assert.match(checkCarrierPlanCommand(row({ payload: JSON.stringify({ plan: 'amazonReturnLabel', inputs: {} }) }), data)!, /another plan/);
  assert.match(checkCarrierPlanCommand(row(), { ...data, trackingNumber: 'ZZ9999999999' })!, /does not match/);
  assert.match(checkCarrierPlanCommand(row(), { ...data, carrier: 'ups' })!, /does not match/);
  assert.match(checkCarrierPlanCommand(row(), { ...data, text: '' })!, /text required/);
  assert.match(checkCarrierPlanCommand(row({ payload: 'junk' }), data)!, /not valid/);
});
