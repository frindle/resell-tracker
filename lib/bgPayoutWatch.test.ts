import test from 'node:test';
import assert from 'node:assert/strict';
import { advanceWatch, watchLines, parseWatchState } from './bgPayoutWatch.ts';
import { lineLooksPrivate } from './digestPrivate.ts';

const NOW = Date.UTC(2026, 0, 20, 12, 0, 0);
const DAY = 86400000;
const pay = (id: string, status: string, created = '01-19-2026, 09:00:00') => ({ payment_id: id, status, created_dt: created });
const flags = { overCap: false };

test('the first run records state and reports nothing new', () => {
  const s = advanceWatch(null, [pay('p1', 'REQUESTED')], NOW, flags);
  assert.equal(s.events.length, 0);
  assert.equal(s.alerts.open, 1);
});
test('a new payment and a status change become events', () => {
  const a = advanceWatch(null, [pay('p1', 'REQUESTED')], NOW, flags);
  const b = advanceWatch(a, [pay('p1', 'SENT'), pay('p2', 'REQUESTED')], NOW + 1000, flags);
  assert.deepEqual(b.events.map(e => e.kind), ['changed', 'requested']);
  const l = watchLines(b, NOW + 2000);
  assert.ok(l.notes.some(x => /1 BG payout request made/.test(x)));
  assert.ok(l.notes.some(x => /changed status/.test(x)));
  assert.deepEqual(l.lines, []);
  assert.equal(l.alert, false);
});
test('a voided request alerts', () => {
  const a = advanceWatch(null, [pay('p1', 'REQUESTED')], NOW, flags);
  const b = advanceWatch(a, [pay('p1', 'VOIDED')], NOW + 1000, flags);
  assert.equal(b.events[0].kind, 'voided');
  const l = watchLines(b, NOW + 2000);
  assert.equal(l.alert, true);
  assert.ok(l.lines.some(x => x.startsWith('ALERT') && /voided/.test(x)));
});
test('still REQUESTED after 5 days alerts, at 4 days it does not', () => {
  const s5 = advanceWatch(null, [pay('p1', 'REQUESTED', '01-14-2026, 11:00:00')], NOW, flags);
  assert.equal(s5.alerts.stale, 1);
  assert.equal(watchLines(s5, NOW).alert, true);
  const s4 = advanceWatch(null, [pay('p1', 'REQUESTED', '01-16-2026, 11:00:00')], NOW, flags);
  assert.equal(s4.alerts.stale, 0);
});
test('over-cap raises an alert; old events age out', () => {
  const s = advanceWatch(null, [], NOW, { overCap: true });
  assert.equal(watchLines(s, NOW).alert, true);
  const a = advanceWatch(advanceWatch(null, [], NOW, flags), [pay('p1', 'REQUESTED')], NOW + 1000, flags);
  assert.equal(watchLines(a, NOW + 3 * DAY).notes.some(x => /made/.test(x)), false);
});
test('shadow marker shows a line', () => {
  const s = advanceWatch(null, [], NOW, { overCap: false, shadowWould: true });
  assert.ok(watchLines(s, NOW + 1000).notes.some(x => /shadow/.test(x)));
});
test('every line passes the queue privacy check', () => {
  const a = advanceWatch(null, [pay('p1', 'REQUESTED', '01-01-2026, 11:00:00')], NOW, flags);
  const b = advanceWatch(a, [pay('p1', 'VOIDED', '01-01-2026, 11:00:00'), pay('p2', 'REQUESTED', '01-01-2026, 11:00:00')], NOW + 1, { overCap: true, shadowWould: true });
  for (const l of [...watchLines(b, NOW + 2).lines, ...watchLines(b, NOW + 2).notes]) assert.equal(lineLooksPrivate(l), false, l);
});
test('state parses, bad json does not', () => {
  const s = advanceWatch(null, [pay('p1', 'SENT')], NOW, flags);
  assert.deepEqual(parseWatchState(JSON.stringify(s)), s);
  assert.equal(parseWatchState('{'), null);
  assert.equal(parseWatchState(null), null);
});
test('alerts carry the ALERT prefix; open requests are a routine note', () => {
  const a = advanceWatch(null, [pay('p1', 'REQUESTED', '01-01-2026, 11:00:00'), pay('p2', 'REQUESTED', '01-19-2026, 11:00:00')], NOW, { overCap: true });
  const l = watchLines(a, NOW);
  assert.ok(l.lines.length > 0);
  for (const x of l.lines) assert.ok(x.startsWith('ALERT '), x);
  assert.deepEqual(l.notes, ['2 BG payout requests open']);
});
