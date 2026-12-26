import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planMoneyMessages, moneyDigestLines, mondayOf, type PlanInput, type ToldRow } from './moneyAlertPlan.ts';
import { lineLooksPrivate } from './digestLines.ts';
import type { MoneyItem } from './moneyMissing.ts';

const at = (s: string) => new Date(s); // June: LA is UTC-7
const WED = at('2026-06-17T19:00:00Z'); // Wednesday noon LA
const item = (n: number, over: Partial<MoneyItem> = {}): MoneyItem => ({ key: `order:${n}:unpaid`, reason: 'never_paid', orderId: n, group: 'Group A', amountCents: 1000 * n, since: '2026-01-01T00:00:00Z', ageDays: n, deadline: null, detail: 'x', ...over });
const plan = (items: MoneyItem[], over: Partial<PlanInput> = {}) => planMoneyMessages({ items, told: new Map(), firstDone: true, sentOn: null, weekOf: mondayOf(WED), now: WED, ...over });
const told = (...keys: string[]) => new Map<string, ToldRow>(keys.map(k => [k, { toldAt: WED, urgentToldAt: null }]));

test('first run: 400 items are one summary by reason that marks them all', () => {
  const items = Array.from({ length: 400 }, (_, i) => item(i + 1));
  const p = plan(items, { firstDone: false });
  assert.equal(p.fresh!.keys.length, 400);
  assert.match(p.fresh!.title, /^Money missing: \$802,000\.00$/);
  assert.match(p.fresh!.text, /400 items still owed, the oldest 400 days/);
  assert.ok(p.fresh!.text.length <= 1024);
  assert.equal(p.weekly, null);
});

test('new items are one message; told ones are not in it; at most one a day', () => {
  const p = plan([item(1), item(2), item(3)], { told: told('order:1:unpaid') });
  assert.deepEqual(p.fresh!.keys, ['order:2:unpaid', 'order:3:unpaid']);
  assert.match(p.fresh!.title, /2 new, \$50\.00/);
  assert.match(p.fresh!.text, /Still owed in all: \$60\.00/);
  assert.equal(plan([item(1)], { told: told('order:1:unpaid') }).fresh, null);
  assert.equal(plan([item(1)], { sentOn: '2026-06-17' }).fresh, null);
});

test('a long list stays within the limit of Pushover and says how many are not shown', () => {
  const p = plan(Array.from({ length: 60 }, (_, i) => item(i + 1, { group: 'A group with quite a long name indeed' })));
  assert.ok(p.fresh!.text.length <= 1024);
  assert.match(p.fresh!.text, /52 more/);
});

test('urgent within 3 days of the deadline, once, with high priority, and not after it', () => {
  const soon = item(1, { deadline: '2026-06-20' });
  const p = plan([soon], { told: told(soon.key) });
  assert.equal(p.urgent!.priority, 1);
  assert.match(p.urgent!.text, /claim by about 6\/20/);
  assert.equal(p.fresh, null);
  assert.equal(plan([soon], { told: new Map([[soon.key, { toldAt: WED, urgentToldAt: WED }]]) }).urgent, null);
  assert.equal(plan([item(1, { deadline: '2026-06-21' })], { told: told(soon.key) }).urgent, null);
  assert.equal(plan([item(1, { deadline: '2026-06-16' })], { told: told(soon.key) }).urgent, null);
});

test('a new item that is already urgent is told by the urgent message only', () => {
  const p = plan([item(1, { deadline: '2026-06-18' })]);
  assert.ok(p.urgent);
  assert.equal(p.fresh, null);
});

test('weekly total once per LA week, and none when nothing is owed', () => {
  const MON = at('2026-06-22T16:30:00Z');
  const w = plan([item(1)], { told: told('order:1:unpaid'), now: MON, weekOf: '2026-06-15' });
  assert.match(w.weekly!.title, /Still owed: \$10\.00/);
  assert.equal(plan([item(1)], { told: told('order:1:unpaid'), now: MON, weekOf: '2026-06-22' }).weekly, null);
  assert.equal(plan([], { now: MON, weekOf: '2026-06-15' }).weekly, null);
  // Off on Monday: Tuesday still sends it.
  assert.ok(plan([item(1)], { told: told('order:1:unpaid'), now: at('2026-06-23T16:30:00Z'), weekOf: '2026-06-15' }).weekly);
  assert.equal(mondayOf(at('2026-06-22T05:00:00Z')), '2026-06-15'); // Sunday evening in LA
});

test('nothing at night', () => {
  const p = plan([item(1, { deadline: '2026-06-18' })], { now: at('2026-06-17T10:00:00Z') });
  assert.deepEqual(p, { urgent: null, fresh: null, weekly: null });
});

test('the email lines are counts only and pass its privacy rule', () => {
  const items = [item(1, { group: 'Secret Group', deadline: '2026-06-18' }), item(2)];
  const lines = moneyDigestLines(items, items, '2026-06-22', WED);
  assert.equal(lines.length, 2);
  for (const l of lines) { assert.equal(lineLooksPrivate(l), false, l); assert.ok(!/\$|#|Secret/.test(l), l); assert.match(l, /^ALERT /); }
  assert.match(lines[0], /2 new items, 1 with the claim window closing/);
  assert.equal(moneyDigestLines(items, [], '2026-06-17', WED).length, 0);
});
