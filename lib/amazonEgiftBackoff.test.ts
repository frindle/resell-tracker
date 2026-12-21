import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  onBlock, onSuccess, gateEgiftCommands, isSiteBlocked, parseBackoff, EMPTY_BACKOFF, BACKOFF_BASE_MS, BACKOFF_CAP_MS, CLAIM_GAP_MIN_MS, CLAIM_GAP_MAX_MS, type EgiftBackoff,
} from './amazonEgiftBackoff.ts';
import { FETCH_AMAZON_EGIFT, amazonEgiftCommand, queueEgiftLinks } from './amazonEgift.ts';

const planText = readFileSync(new URL('../config/plans.json', import.meta.url), 'utf8');
type Step = { id: string; do: string; code?: string; until?: { any: { text?: string }[] }; when?: { text?: string }; then?: Step[] };
const steps = (JSON.parse(planText) as { plans: { amazonEgift: { steps: Step[] } } }).plans.amazonEgift.steps;
const T0 = 1_000_000_000_000;

test('the card wait also ends on the block page, and the next step fails with site-blocked', () => {
  const page = 'Access Denied Error 15 Gift card viewing is temporarily unavailable. We\'re working to restore access as soon as possible.';
  const waitRx = new RegExp(steps.find(s => s.id === 'card')!.until!.any.find(c => c.text)!.text!);
  const blocked = steps.find(s => s.id === 'blocked')!;
  assert.ok(waitRx.test(page) && waitRx.test('This request was blocked by our security service'));
  assert.ok(new RegExp(blocked.when!.text!).test(page));
  assert.equal(blocked.then![0].code, 'site-blocked');
  assert.ok(steps.findIndex(s => s.id === 'blocked') < steps.findIndex(s => s.id === 'page'));
  assert.equal(waitRx.test('Your gift card number'), false);
});

test('only the extension\'s site-blocked failure counts as a block', () => {
  assert.equal(isSiteBlocked({ error: 'site-blocked at blockedFail' }), true);
  for (const r of [{ error: 'egift-not-found at card' }, { error: 'site-blockedX' }, null, 'site-blocked', {}]) assert.equal(isSiteBlocked(r), false);
});

test('cooldown doubles from 1 h, is capped at 12 h, a block inside a cooldown is not counted twice, and the cap is reported once', () => {
  let s: EgiftBackoff = EMPTY_BACKOFF;
  const waits: number[] = [];
  const capped: boolean[] = [];
  let now = T0;
  for (let i = 0; i < 8; i++) {
    const r = onBlock(s, now);
    s = r.state;
    capped.push(r.capped);
    waits.push(s.until - now);
    assert.equal(onBlock(s, now + 1000).state, s);
    now = s.until;
  }
  const H = BACKOFF_BASE_MS;
  assert.deepEqual(waits, [H, 2 * H, 4 * H, 8 * H, BACKOFF_CAP_MS, BACKOFF_CAP_MS, BACKOFF_CAP_MS, BACKOFF_CAP_MS]);
  assert.deepEqual(capped, [false, false, false, false, true, false, false, false]);
  assert.equal(BACKOFF_BASE_MS, 3_600_000);
  assert.equal(BACKOFF_CAP_MS, 12 * 3_600_000);
});

test('a successful capture resets the count and the cooldown', () => {
  const s = onSuccess({ blocks: 3, until: T0 + 1e6, lastClaim: T0, gap: 777 });
  assert.deepEqual(s, { blocks: 0, until: 0, lastClaim: T0, gap: 777 });
  assert.equal(onSuccess(EMPTY_BACKOFF), EMPTY_BACKOFF);
});

test('the claim gate: nothing during a cooldown, then one per random 3-15 min gap, other commands untouched', () => {
  const cmds = [{ type: 'X', id: 0 }, { type: FETCH_AMAZON_EGIFT, id: 1 }, { type: FETCH_AMAZON_EGIFT, id: 2 }];
  const ids = (r: { cmds: { id: number }[] }) => r.cmds.map(c => c.id);
  const cooling = { blocks: 1, until: T0 + BACKOFF_BASE_MS, lastClaim: 0, gap: 0 };
  assert.deepEqual(ids(gateEgiftCommands(cmds, FETCH_AMAZON_EGIFT, cooling, T0 + 1)), [0]);
  // The cooldown is over: the link's re-queued command is handed out, one only.
  const open = gateEgiftCommands(cmds, FETCH_AMAZON_EGIFT, cooling, cooling.until, () => 0.5);
  assert.deepEqual(ids(open), [0, 1]);
  assert.equal(open.state.lastClaim, cooling.until);
  const mid = (CLAIM_GAP_MIN_MS + CLAIM_GAP_MAX_MS) / 2;
  assert.equal(open.state.gap, mid);
  assert.deepEqual(ids(gateEgiftCommands(cmds, FETCH_AMAZON_EGIFT, open.state, cooling.until + mid - 1)), [0]);
  assert.deepEqual(ids(gateEgiftCommands(cmds, FETCH_AMAZON_EGIFT, open.state, cooling.until + mid)), [0, 1]);
  // The draw spans the whole range, and a row saved before `gap` existed waits the minimum.
  assert.equal(gateEgiftCommands(cmds, FETCH_AMAZON_EGIFT, EMPTY_BACKOFF, T0, () => 0).state.gap, CLAIM_GAP_MIN_MS);
  assert.equal(gateEgiftCommands(cmds, FETCH_AMAZON_EGIFT, EMPTY_BACKOFF, T0, () => 1).state.gap, CLAIM_GAP_MAX_MS);
  const old = { ...EMPTY_BACKOFF, lastClaim: T0 };
  assert.deepEqual(ids(gateEgiftCommands(cmds, FETCH_AMAZON_EGIFT, old, T0 + CLAIM_GAP_MIN_MS - 1)), [0]);
  assert.deepEqual(ids(gateEgiftCommands(cmds, FETCH_AMAZON_EGIFT, old, T0 + CLAIM_GAP_MIN_MS)), [0, 1]);
  assert.deepEqual(gateEgiftCommands([cmds[0]], FETCH_AMAZON_EGIFT, cooling, T0).state, cooling);
});

test('after a block the pending link gets a fresh command (held by the gate until the cooldown ends)', async () => {
  const made: string[] = [];
  const n = await queueEgiftLinks({
    pending: async () => [{ id: 9, orderId: 5, link: 'https://www.amazon.com/gc/n/TESTID0001' }],
    isActive: async () => false,
    queue: async (o, l, link) => { made.push(amazonEgiftCommand(o, l, link).type); },
  });
  assert.equal(n, 1);
  assert.deepEqual(made, [FETCH_AMAZON_EGIFT]);
});

test('a missing or broken state row reads as no blocks', () => {
  assert.deepEqual(parseBackoff(undefined), EMPTY_BACKOFF);
  assert.deepEqual(parseBackoff('nope'), EMPTY_BACKOFF);
  assert.deepEqual(parseBackoff('{"blocks":2,"until":5,"lastClaim":-1}'), { blocks: 2, until: 5, lastClaim: 0, gap: 0 });
  assert.equal(parseBackoff('{"gap":900000}').gap, 900000);
});
