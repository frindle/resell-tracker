import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runDeadlineCheckWith, fitDigestLines, PUSHOVER_MAX_MESSAGE, type DeadlineDeps } from './deadlineRemindersCore.ts';
import type { CommitmentRisk } from './commitmentExpiryRisk.ts';

const NOW = Date.parse('2026-12-04T20:00:00Z');
const risk = (id: number, label: string): CommitmentRisk => ({
  group: 'buyinggroup', id, label, cause: 'not_ordered', deadlineKind: 'expiry', deadlineDay: '2026-12-06', daysLeft: 2, overdue: false, unitsNeeded: 3, orderIds: [],
});

function harness(over: Partial<DeadlineDeps> = {}) {
  const sent: { message: string; title?: string }[] = [];
  const settings = new Map<string, string>([['pushover_user_key', 'u'], ['pushover_app_token', 't']]);
  const deps: DeadlineDeps = {
    loadOrders: async () => [],
    loadStaleReturns: async () => [],
    loadUserIds: async () => [1],
    loadRisks: async () => [],
    getSetting: async (_u, k) => (settings.has(k) ? { value: settings.get(k)! } : null),
    upsertSetting: async (_u, k, v) => { settings.set(k, v); },
    send: async (_k, _t, message, title) => { sent.push({ message, title }); },
    now: () => NOW,
    ...over,
  };
  return { deps, sent, settings };
}

test('runDeadlineCheck puts at-risk commitments in the Pushover it sends', async () => {
  const { deps, sent, settings } = harness({ loadRisks: async () => [risk(1, 'Test Console'), risk(2, 'Other Thing')] });
  await runDeadlineCheckWith(deps);
  assert.equal(sent.length, 1);
  assert.match(sent[0].message, /BuyingGroup Test Console: due in 2d: not ordered yet \(3 units\)/);
  assert.match(sent[0].message, /BuyingGroup Other Thing/);
  assert.match(sent[0].title ?? '', /2 commitment\(s\) at risk/);
  assert.ok(settings.get('deadline_reminder_sent_on'));
  // Sends once a day.
  await runDeadlineCheckWith(deps);
  assert.equal(sent.length, 1);
});

test('whole lines only: the message fits 1024, no line is cut, the tail count is right, and the title matches the body', async () => {
  const mk = (n: number, deadline: number) => Array.from({ length: n }, (_, i) => ({ userId: 1, itemDescription: 'X'.repeat(60) + i, orderNumber: null, deliveryDeadline: new Date(deadline), platform: 'Amazon' }));
  // Deadlines are a calendar day at UTC midnight (lib/deliveryDeadline.ts): on Dec 4, Dec 3 is overdue and Dec 5 is near.
  const orders = [...mk(5, Date.UTC(2026, 11, 3)), ...mk(5, Date.UTC(2026, 11, 5))];
  const stale = Array.from({ length: 6 }, (_, i) => ({ userId: 1, itemDescription: 'S'.repeat(60) + i, orderNumber: null, platform: 'Amazon', openedAt: new Date(NOW - 20 * 86400000) }));
  const { deps, sent } = harness({ loadOrders: async () => orders, loadStaleReturns: async () => stale, loadRisks: async () => [risk(1, 'L'.repeat(50))] });
  await runDeadlineCheckWith(deps);
  const msg = sent[0].message;
  assert.ok(msg.length <= PUSHOVER_MAX_MESSAGE, String(msg.length));
  assert.match(msg, /OVERDUE/);
  // No line is cut mid-line: every line is a whole line the builder makes, or the tail.
  for (const l of msg.split('\n')) assert.match(l, /^(OVERDUE: X{60} \(was due [\d-]+\)|Due [\d-]+: X{60}|NO REFUND YET: S{60} \(return opened 20d ago\)|…and \d+ more( stale returns)?|\d+ commitment\(s\) at risk|BuyingGroup L{50}: .*\(3 units\)|\+\d+ more)$/, l);
  // The title says 1 commitment at risk, so the body shows it (the risk line or the summary line).
  assert.match(sent[0].title ?? '', /1 commitment\(s\) at risk/);
  assert.match(msg, /BuyingGroup L{50}|1 commitment\(s\) at risk/);
  // 5 + 5 order lines, 5 stale + "…and 1 more stale returns", 1 risk = 17 items; shown + the tail's N is always 17.
  const lines = msg.split('\n');
  const m = lines.at(-1)!.match(/^\+(\d+) more$/);
  assert.ok(m, 'ends with +N more');
  const shown = lines.slice(0, -1).filter(l => !/^\d+ commitment\(s\) at risk$/.test(l)).length;
  assert.equal(shown + Number(m![1]), 17);
});

test('fitDigestLines: never cuts a line, ends with an exact +N more, and the risk summary survives a full body', () => {
  const items = Array.from({ length: 10 }, (_, i) => ({ text: `Line ${i} ${'Z'.repeat(90)}`, weight: 1 }));
  const out = fitDigestLines(items, 300);
  assert.ok(out.length <= 300);
  const lines = out.split('\n');
  const kept = lines.filter(l => l.startsWith('Line '));
  assert.ok(kept.every(l => l.length === `Line 0 ${'Z'.repeat(90)}`.length));
  assert.equal(lines.at(-1), `+${10 - kept.length} more`);
  // Everything fits: no tail.
  assert.equal(fitDigestLines(items.slice(0, 2), 1024), items.slice(0, 2).map(i => i.text).join('\n'));
  // Risk items exist but none fits: the summary line replaces order lines, tail still exact.
  const withRisk = [...items, { text: `Risk ${'R'.repeat(90)}`, weight: 1 }];
  const o2 = fitDigestLines(withRisk, 300, 4, '5 commitment(s) at risk', 10);
  assert.ok(o2.length <= 300);
  assert.ok(o2.split('\n').includes('5 commitment(s) at risk'));
  const k2 = o2.split('\n').filter(l => l.startsWith('Line ')).length;
  assert.equal(o2.split('\n').at(-1), `+${10 + 1 + 4 - k2} more`);
});

test('nothing to report sends nothing', async () => {
  const { deps, sent } = harness();
  await runDeadlineCheckWith(deps);
  assert.equal(sent.length, 0);
});

test('one user whose risk load throws does not drop the later users risk lines', async () => {
  const { deps, sent } = harness({
    loadUserIds: async () => [1, 2],
    loadRisks: async (id) => { if (id === 1) throw new TypeError('boom'); return [risk(2, 'Second User Thing')]; },
  });
  const orig = console.error; console.error = () => {};
  try { await runDeadlineCheckWith(deps); } finally { console.error = orig; }
  assert.equal(sent.length, 1);
  assert.match(sent[0].message, /Second User Thing/);
});
