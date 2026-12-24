import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ActionGroups, ActionItem } from './orderActions.ts';
import { buildDigestLines, lineLooksPrivate, dayWindow, daysToPost, postDigestLines, digestLinkFields, MAX_LINES, type DigestCounts } from './digestLines.ts';

const none: DigestCounts = {
  ordersAdded: {}, addedWithoutCard: 0, syncRuns: 0, syncOrdersChanged: 0,
  cardsSubmitted: 0, waitingToShip: 0, pastShipBy: 0, unseenErrors: 0,
};

test('a quiet day sends no lines and does not need Penn', () => {
  assert.deepEqual(buildDigestLines(none), { lines: [], needsYou: false });
});

test('routine counts, payout notes, inbox triage and the review line are never sent', () => {
  const g: ActionGroups = { dispute: [], manual: [], review: [{ orderId: 3, orderNumber: null, platform: 'Acme', group: 'BFMR', amount: 5, ageDays: 2, code: 'below_cost', reason: '', action: '' }] };
  const r = buildDigestLines({
    ordersAdded: { Lenovo: 1, Walmart: 3 }, addedWithoutCard: 2, syncRuns: 12, syncOrdersChanged: 9,
    cardsSubmitted: 4, waitingToShip: 3, pastShipBy: 0, unseenErrors: 5,
    payout: { lines: [], notes: ['5 BG payout requests open'], alert: false },
    triage: { found: 5, ignore: 3, ingest: 0, review: 2 },
    actions: g,
  });
  assert.deepEqual(r, { lines: [], needsYou: false });
});

test('a card CardCenter still has reported is an ALERT that passes the privacy check', () => {
  const { lines, needsYou } = buildDigestLines({ ...none, cardIssues: [{ orderId: 31, files: 2 }, { orderId: 32, files: 0 }] });
  assert.deepEqual(lines, [
    'ALERT #31: CardCenter reported a problem with a card. 2 files attached there; check its code and balance.',
    'ALERT #32: CardCenter reported a problem with a card. Attach a card image and the receipt there; check its code and balance.',
  ]);
  assert.equal(needsYou, true);
});

test('an order past its ship-by date is the only line, an ALERT, and needs Penn', () => {
  const { lines, needsYou } = buildDigestLines({ ...none, waitingToShip: 3, pastShipBy: 1 });
  assert.deepEqual(lines, ['ALERT 1 order past the ship-by date with no tracking.']);
  assert.equal(needsYou, true);
});

test('needs_you is true exactly when an ALERT line is sent', () => {
  const alertCases: Array<Partial<DigestCounts>> = [
    { pastShipBy: 1 },
    { payout: { lines: ['ALERT BG payout: 1 request voided.'], alert: true } },
  ];
  for (const x of alertCases) {
    const r = buildDigestLines({ ...none, ...x });
    assert.ok(r.lines.some(l => l.startsWith('ALERT ')));
    assert.equal(r.needsYou, true);
  }
  for (const x of [{}, { waitingToShip: 2 }, { payout: { lines: [], notes: ['5 BG payout requests open'], alert: false } }] as Array<Partial<DigestCounts>>) {
    const r = buildDigestLines({ ...none, ...x });
    assert.deepEqual(r.lines, []);
    assert.equal(r.needsYou, false);
  }
});

test('the 11-29 digest: only alerts, within the limits', () => {
  const item = (orderId: number, platform: string, group: string, ageDays: number, code: ActionItem['code'], amount: number): ActionItem =>
    ({ orderId, orderNumber: null, platform, group, amount, ageDays, code, reason: '', action: '' });
  const g: ActionGroups = {
    dispute: [item(907, 'Amazon', 'BFMR', 91, 'deposit_short', 90), item(975, 'Amazon', 'BFMR', 80, 'deposit_short', 80), item(926, 'Costco', 'CardCenter', 75, 'overdue', 70),
      item(930, 'Walmart', 'BFMR', 40, 'deposit_short', 60), item(931, 'Amazon', 'BFMR', 30, 'deposit_short', 50), item(932, 'Amazon', 'BFMR', 20, 'deposit_short', 40)],
    manual: [item(1101, 'Amazon', 'BuyingGroup', 6, 'bg_damaged', 30)],
    review: [],
  };
  const { lines, needsYou } = buildDigestLines({
    ordersAdded: { Amazon: 1, Walmart: 1 }, addedWithoutCard: 0, syncRuns: 27, syncOrdersChanged: 69, cardsSubmitted: 0, waitingToShip: 3, pastShipBy: 0, unseenErrors: 0,
    actions: g,
    payout: { lines: ['ALERT BG payout: 1 request voided.', 'ALERT BG payout: 2 requests still REQUESTED after 14 days.'], notes: ['5 BG payout requests open'], alert: true },
    triage: { found: 2, ignore: 0, ingest: 0, review: 2 },
  });
  assert.ok(lines.length >= 5 && lines.length <= MAX_LINES);
  assert.ok(lines.every(l => l.startsWith('ALERT ') && Array.from(l).length <= 200 && !lineLooksPrivate(l)));
  assert.ok(lines.includes('ALERT BG payout: 1 request voided.'));
  assert.equal(needsYou, true);
});

test('a line the queue would call private is rewritten or dropped, not sent', () => {
  // The queue refuses these (its rule, case-insensitive).
  for (const l of [
    'Order 2000157 shipped', 'paid $40', 'mail me@x', 'cost £5', 'cost €5', '¥300', '5¢ fee',
    'refund 12.50', 'refund 12,50', 'count 1,00', 'paid 40 USD', 'in eur', '3 Dollars', 'one dollar',
    'x (12.50)', '١٢٣٤٥٦',
  ]) assert.equal(lineLooksPrivate(l), true, l);
  // And lets these through.
  for (const l of [
    '12 runs, 99999 orders', 'count 1,000', 'v1.5 shipped', '12.5 hours', 'item12.50', '12.50x',
    'usdc', 'dollarstore', 'Euro shop', 'No new orders.', 'Order syncs: 3 runs, 12 orders added or updated.',
  ]) assert.equal(lineLooksPrivate(l), false, l);
  // An alert line the queue would refuse is dropped; the clean one is kept.
  const payout = { lines: ['ALERT Shop 1234567 stuck.', 'ALERT A@b stuck.', 'ALERT Gift $ shop stuck.', 'ALERT Walmart stuck.'], alert: true };
  assert.deepEqual(buildDigestLines({ ...none, payout }).lines, ['ALERT Walmart stuck.']);
});

test('a line is tested as cut, so a cut never ends on a refused word', () => {
  // [kept by the cut, cut off]: the whole name is clear, the cut ends on a refused word or amount.
  for (const [kept, rest] of [[' Eur', 'ostar'], [' dollar', 'store'], [' usd', 'c shop'], [' 12.50', '5']]) {
    const head = 'ALERT BG payout (';
    const name = 'x'.repeat(200 - head.length - kept.length) + kept + rest;
    const full = `${head}${name}).`;
    assert.equal(lineLooksPrivate(full), false, full);
    assert.equal(lineLooksPrivate(full.slice(0, 200)), true, kept);
    const r = buildDigestLines({ ...none, payout: { lines: [full], alert: true } });
    assert.deepEqual(r, { lines: [], needsYou: false }, kept);
  }
  // A line that stays clear when cut is kept, cut to 200.
  const { lines } = buildDigestLines({ ...none, payout: { lines: [`ALERT ${'x'.repeat(300)}`], alert: true } });
  assert.equal(lines.length, 1);
  assert.ok(Array.from(lines[0]).length <= 200);
});

test('a cut never splits a surrogate pair', () => {
  const { lines } = buildDigestLines({ ...none, payout: { lines: ['ALERT ' + 'x'.repeat(180) + '\u{1F600}'.repeat(20)], alert: true } });
  assert.equal(lines.length, 1);
  for (const l of lines) {
    assert.ok(Array.from(l).length <= 200);
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(l), false);
  }
});

test('never more than the queue allows', () => {
  const { lines } = buildDigestLines({ ...none, payout: { lines: Array.from({ length: 40 }, (_, i) => `ALERT BG payout ${String.fromCharCode(65 + (i % 26))}${i} stuck.`), alert: true } });
  assert.equal(lines.length, MAX_LINES);
  for (const l of lines) assert.ok(Array.from(l).length <= 200);
});

// All instants are UTC, so these hold whatever TZ the test process runs in.
test('day windows are LA calendar days', () => {
  const now = new Date(Date.UTC(2026, 10, 16, 11, 30)); // 03:30 LA, Nov 16
  assert.deepEqual(dayWindow(now, 0), { day: '2026-11-16', start: new Date(Date.UTC(2026, 10, 16, 8)), end: new Date(Date.UTC(2026, 10, 17, 8)) });
  assert.equal(dayWindow(now, 1).day, '2026-11-15');
  assert.equal(dayWindow(new Date(Date.UTC(2026, 10, 16, 7, 59)), 0).day, '2026-11-15'); // 23:59 LA
  assert.equal(dayWindow(new Date(Date.UTC(2026, 0, 1, 9)), 1).day, '2025-12-31');
});

test('DST days are 25 and 23 hours long', () => {
  const fall = dayWindow(new Date(Date.UTC(2026, 10, 1, 20)), 0); // Nov 1 2026, clocks go back
  assert.deepEqual([fall.start, fall.end], [new Date(Date.UTC(2026, 10, 1, 7)), new Date(Date.UTC(2026, 10, 2, 8))]);
  const spring = dayWindow(new Date(Date.UTC(2026, 2, 8, 20)), 0); // Mar 8 2026, clocks go forward
  assert.deepEqual([spring.start, spring.end], [new Date(Date.UTC(2026, 2, 8, 8)), new Date(Date.UTC(2026, 2, 9, 7))]);
});

test('yesterday is re-posted only until the digest has run', () => {
  assert.deepEqual(daysToPost(new Date(Date.UTC(2026, 10, 16, 8, 5))), [1, 0]); // 00:05 LA
  assert.deepEqual(daysToPost(new Date(Date.UTC(2026, 10, 16, 13, 59))), [1, 0]); // 05:59
  assert.deepEqual(daysToPost(new Date(Date.UTC(2026, 10, 16, 14, 0))), [0]); // 06:00
  assert.deepEqual(daysToPost(new Date(Date.UTC(2026, 10, 17, 7, 0))), [0]); // 23:00
});

function fakeFetch(status: number, body = '') {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(body, { status });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

test('the POST matches the queue contract', async () => {
  const f = fakeFetch(200, '{"ok":true}');
  const r = await postDigestLines('2026-11-15', ['No new orders.'], true, { url: 'http://q:7684/', token: 'tok' }, f.fn);
  assert.equal(r.result, 'sent');
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, 'http://q:7684/api/digest-lines');
  assert.equal(f.calls[0].init.method, 'POST');
  assert.deepEqual(f.calls[0].init.headers, { Authorization: 'Bearer tok', 'Content-Type': 'application/json' });
  assert.deepEqual(JSON.parse(String(f.calls[0].init.body)), { app: 'resell', day: '2026-11-15', lines: ['No new orders.'], needs_you: true });
});

test('no env, an older queue or a queue without its key is skipped quietly', async () => {
  const f = fakeFetch(200);
  assert.equal((await postDigestLines('2026-11-15', [], false, { url: 'http://q' }, f.fn)).result, 'skipped');
  assert.equal((await postDigestLines('2026-11-15', [], false, { token: 't' }, f.fn)).result, 'skipped');
  assert.equal(f.calls.length, 0);
  assert.deepEqual(await postDigestLines('2026-11-15', [], false, { url: 'http://q', token: 't' }, fakeFetch(404).fn), { result: 'skipped', status: 404 });
  assert.deepEqual(await postDigestLines('2026-11-15', [], false, { url: 'http://q', token: 't' }, fakeFetch(503).fn), { result: 'skipped', status: 503 });
});

test('a rejected or unreachable POST is reported, never thrown', async () => {
  assert.deepEqual(
    await postDigestLines('2026-11-15', [], false, { url: 'http://q', token: 't' }, fakeFetch(400, '{"error":"line 1 looks private"}').fn),
    { result: 'failed', status: 400, error: '{"error":"line 1 looks private"}' },
  );
  const down = (async () => { throw new Error('connect ECONNREFUSED'); }) as unknown as typeof fetch;
  assert.deepEqual(await postDigestLines('2026-11-15', [], false, { url: 'http://q', token: 't' }, down), { result: 'failed', error: 'connect ECONNREFUSED' });
});

test('DIGEST_LINK_BASE adds link fields only when it is a bare http(s) origin', async () => {
  const body = async (linkBase?: string) => {
    const f = fakeFetch(200, '{"ok":true}');
    await postDigestLines('2026-11-15', ['x'], false, { url: 'http://q', token: 't', linkBase }, f.fn);
    return JSON.parse(String(f.calls[0].init.body));
  };
  const plain = { app: 'resell', day: '2026-11-15', lines: ['x'], needs_you: false };
  assert.deepEqual(await body('http://192.0.2.5:3000'), { ...plain, link_base: 'http://192.0.2.5:3000', id_path: '/orders/{id}' });
  assert.deepEqual(await body('https://tracker.example/'), { ...plain, link_base: 'https://tracker.example', id_path: '/orders/{id}' });
  for (const bad of [undefined, '', 'http://h/x', 'javascript:x', 'ftp://h', 'http://h:99999x', 'tracker.example']) {
    assert.deepEqual(await body(bad), plain, String(bad));
  }
  assert.deepEqual(digestLinkFields('http://h//'), {});
});

test('the bank audit adds one alert line with counts only, and nothing when both are 0', () => {
  assert.deepEqual(buildDigestLines({ ...none, bankAudit: { unexplained: 0, problems: 0 } }), { lines: [], needsYou: false });
  const { lines, needsYou } = buildDigestLines({ ...none, bankAudit: { unexplained: 2, problems: 1 } });
  assert.equal(lines.filter(l => l.includes('Bank audit')).length, 1);
  assert.ok(lines.includes('ALERT Bank audit: 2 unexplained charges, 1 link problem.'));
  assert.equal(needsYou, true);
});

test('time-sensitive short pays lead the digest, ahead of other alerts, and need the owner', () => {
  const now = new Date('2026-06-20T12:00:00Z');
  const { lines, needsYou } = buildDigestLines({ ...none, pastShipBy: 2, timeSensitive: { now, items: [{ orderId: 9, kind: 'short_pay', since: new Date('2026-06-18T12:00:00Z') }] } });
  assert.match(lines[0], /^ALERT Time-sensitive, soonest first: #9 short pay \(12d left to dispute\)\.$/);
  assert.match(lines[1], /past the ship-by date/);
  assert.equal(needsYou, true);
});
