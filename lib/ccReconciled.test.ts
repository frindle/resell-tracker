import test from 'node:test';
import assert from 'node:assert/strict';
import { parseReconciled, planFetches, nextReconciled, payKey, nextDueAt } from './ccReconciled.ts';

type P = { id: number; name: string; status: string };
// Two payments never share an id, and a payment name is not its key.
const idOf = (name: string) => [...name].reduce((n, c) => n * 31 + c.charCodeAt(0), 7) % 1_000_000;
const pay = (name: string, status: string, id = idOf(name)): P => ({ id, name, status });
const k = (name: string) => payKey(pay(name, 'Completed'));

// A stand-in for one sync run: fetches what the plan says, reconciles a Completed payment unless its listing is unmatched,
// and rolls the card amounts up per order. The card data lives outside the run, as the database does.
function run(payments: P[], stored: string[], cards: Map<string, { order: number; paid: number; matched: boolean }[]>, full = false) {
  const plan = planFetches(payments, new Set(stored), full);
  const done: string[] = [];
  const notDone: string[] = [];
  for (const p of plan.fetch) {
    const lines = cards.get(p.name) ?? [];
    if (p.status !== 'Completed') continue;
    (lines.every(l => l.matched) ? done : notDone).push(payKey(p));
  }
  const totals = new Map<number, number>();
  for (const lines of cards.values()) for (const l of lines) totals.set(l.order, (totals.get(l.order) ?? 0) + l.paid);
  return { fetched: plan.fetch.map(p => p.name), skipped: plan.skipped.map(p => p.name), stored: nextReconciled(stored, done, notDone), totals };
}

const cards = () => new Map([
  ['P1-20990101', [{ order: 1, paid: 10, matched: true }]],
  ['P2-20990102', [{ order: 1, paid: 5, matched: true }, { order: 2, paid: 7.5, matched: true }]],
  ['P3-20990103', [{ order: 3, paid: 20, matched: true }]],
]);
const listed = () => [pay('P1-20990101', 'Completed'), pay('P2-20990102', 'Completed'), pay('P3-20990103', 'Sent')];

test('a second run fetches no Completed detail and gives the same order totals', () => {
  const first = run(listed(), [], cards());
  assert.deepEqual(first.fetched, ['P1-20990101', 'P2-20990102', 'P3-20990103']);
  const second = run(listed(), first.stored, cards());
  assert.deepEqual(second.fetched, ['P3-20990103']); // only the Sent one
  assert.deepEqual(second.skipped, ['P1-20990101', 'P2-20990102']);
  assert.deepEqual([...second.totals], [...first.totals]);
});

test('a new Completed payment is still fetched', () => {
  const first = run(listed(), [], cards());
  const more = [...listed(), pay('P4-20990104', 'Completed')];
  const c = cards();
  c.set('P4-20990104', [{ order: 4, paid: 3, matched: true }]);
  assert.ok(run(more, first.stored, c).fetched.includes('P4-20990104'));
});

test('a Completed payment with an unmatched listing is fetched again until it matches', () => {
  const c = cards();
  c.set('P2-20990102', [{ order: 1, paid: 5, matched: true }, { order: 2, paid: 7.5, matched: false }]);
  const first = run(listed(), [], c);
  assert.ok(!first.stored.includes(k('P2-20990102')));
  assert.ok(run(listed(), first.stored, c).fetched.includes('P2-20990102'));
  c.get('P2-20990102')![1].matched = true;
  const fixed = run(listed(), first.stored, c);
  assert.ok(fixed.stored.includes(k('P2-20990102')));
  assert.ok(!run(listed(), fixed.stored, c).fetched.includes('P2-20990102'));
});

test('the full flag fetches everything', () => {
  const first = run(listed(), [], cards());
  const full = run(listed(), first.stored, cards(), true);
  assert.equal(full.fetched.length, 3);
  assert.equal(full.skipped.length, 0);
});

test('Scheduled and Sent payments are never skipped, even when named in the setting', () => {
  const plan = planFetches([pay('A', 'Scheduled'), pay('B', 'Sent'), pay('C', 'Completed')], new Set([k('A'), k('B'), k('C')]), false);
  assert.deepEqual(plan.fetch.map(p => p.name), ['A', 'B']);
});

test('the stored list is capped, newest kept, and a bad setting reads as empty', () => {
  const names = Array.from({ length: 10 }, (_, i) => `P${i}`);
  assert.deepEqual(nextReconciled(names.slice(0, 6), names.slice(6), [], 4), ['P6', 'P7', 'P8', 'P9']);
  assert.deepEqual(parseReconciled('not json'), []);
  assert.deepEqual(parseReconciled('{"a":1}'), []);
  assert.deepEqual(parseReconciled('["x",3]'), ['x']);
});

test('the skip list is keyed by payment id: a different payment with the same name is not skipped', () => {
  const plan = planFetches([pay('P1-20990101', 'Completed', 11), pay('P1-20990101', 'Completed', 12)], new Set(['11']), false);
  assert.deepEqual(plan.skipped.map(p => p.id), [11]);
  assert.deepEqual(plan.fetch.map(p => p.id), [12]);
});

test('a payment dropped from the list (a card was edited, deleted or added) is fetched again and can match the right card', () => {
  const c = cards();
  const first = run(listed(), [], c);
  assert.ok(!run(listed(), first.stored, c).fetched.includes('P1-20990101'));
  // dropReconciled empties the stored list; the next run fetches every payment.
  assert.deepEqual(run(listed(), [], c).fetched, ['P1-20990101', 'P2-20990102', 'P3-20990103']);
});

test('nextDueAt: half paid, the rest on a later payment: due on that payment', () => {
  const jan = new Date('2027-01-28T12:00:00Z'), feb = new Date('2027-02-10T12:00:00Z');
  assert.equal(nextDueAt(8, 4, { count: 4, earliest: jan }, false), jan);
  assert.equal(nextDueAt(8, 2, { count: 6, earliest: jan }, false), jan);
  // A card on no payment yet: keep the order's own date.
  assert.equal(nextDueAt(8, 4, { count: 3, earliest: feb }, false), null);
  assert.equal(nextDueAt(8, 4, undefined, false), null);
  assert.equal(nextDueAt(8, 8, { count: 0, earliest: null }, true), null);
});
