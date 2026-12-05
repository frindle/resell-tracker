import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runDeadlineCheckWith, PUSHOVER_MAX_MESSAGE, type DeadlineDeps } from './deadlineRemindersCore.ts';
import type { CommitmentRisk } from './commitmentExpiryRisk.ts';

const NOW = Date.parse('2026-12-04T20:00:00Z');
const risk = (id: number, label: string): CommitmentRisk => ({
  group: 'buyinggroup', id, label, cause: 'not_ordered', deadlineKind: 'expiry', deadlineDay: '2026-12-06', daysLeft: 2, overdue: false, unitsNeeded: 3,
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

test('order lines stay and the message fits 1024 characters when risks are many', async () => {
  const orders = Array.from({ length: 5 }, (_, i) => ({ userId: 1, itemDescription: 'X'.repeat(60) + i, orderNumber: null, deliveryDeadline: new Date(NOW - 86400000), platform: 'Amazon' }));
  const { deps, sent } = harness({ loadOrders: async () => orders, loadRisks: async () => Array.from({ length: 12 }, (_, i) => risk(i, 'L'.repeat(50))) });
  await runDeadlineCheckWith(deps);
  assert.ok(sent[0].message.length <= PUSHOVER_MAX_MESSAGE);
  assert.match(sent[0].message, /OVERDUE/);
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
