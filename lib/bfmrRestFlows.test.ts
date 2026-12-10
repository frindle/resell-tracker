import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RestNotSubmittedError,
  RestPartialAcceptError,
  acceptedRowsFromPartial,
  planReservationShipments,
  submitReservationRest,
  reconcileReservationRest,
  findMissingRestId,
  planOrderNumberPush,
  pushOrderNumberRest,
  planBulkShipments,
  pushTrackingRest,
} from './bfmrRestFlows.ts';
import type { FetchLike } from './bfmrRestSubmit.ts';

function fakeFetch(responses: Array<{ ok: boolean; status: number; body: any }>) {
  const calls: Array<{ url: string; init: { method?: string; headers?: Record<string, string>; body?: string } }> = [];
  let i = 0;
  const fetchImpl = async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
    calls.push({ url, init: { ...init } });
    const r = responses[Math.min(i, responses.length - 1)];
    i++;
    return { ok: r.ok, status: r.status, json: async () => r.body, text: async () => JSON.stringify(r.body) };
  };
  return { fetchImpl, calls };
}

const CRED = { apiKey: 'k', apiSecret: 's' };
const RES = { reserveId: 'R1', purchaseId: 'P1', bfmrOrderId: '111-1' };
const post = (valid: unknown[], invalid: unknown[]) => ({
  ok: true, status: 200, body: { reservations_response: { valid_items: valid, invalid_items: invalid } },
});

test('plan: one row', () => {
  const rows = planReservationShipments(RES, [{ qty: 2, trackingNumber: 'TBA1234567' }]);
  assert.deepEqual(rows, [
    { reserve_id: 'R1', purchase_id: 'P1', shipment_id: null, order_no: '111-1', tracking_number: 'TBA1234567', qty: 2 },
  ]);
  assert.equal('order_id' in rows[0], false);
});

test('plan: two rows, two trackings', () => {
  const rows = planReservationShipments(RES, [
    { qty: 1, trackingNumber: 'AAA11111' },
    { qty: 1, trackingNumber: 'BBB22222' },
  ]);
  assert.deepEqual(rows.map((r) => r.tracking_number), ['AAA11111', 'BBB22222']);
});

test('plan: case-variant trackings merge by summing qty', () => {
  const rows = planReservationShipments(RES, [
    { qty: 1, trackingNumber: 'TBA1' },
    { qty: 2, trackingNumber: 'tba1' },
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].qty, 3);
});

test('plan: missing purchaseId throws RestNotSubmittedError', () => {
  assert.throws(
    () => planReservationShipments({ ...RES, purchaseId: null }, [{ qty: 1, trackingNumber: 'TBA1' }]),
    (e: unknown) => RestNotSubmittedError.is(e) && /no purchaseId/.test((e as Error).message) && !(e instanceof TypeError),
  );
});

test('plan: builder error is wrapped', () => {
  assert.throws(
    () => planReservationShipments(RES, [{ qty: 0, trackingNumber: 'TBA1' }]),
    (e: unknown) => RestNotSubmittedError.is(e),
  );
});

test('submit: invalid only -> RestNotSubmittedError', async () => {
  const { fetchImpl } = fakeFetch([post([], [{ error: 'bad' }])]);
  await assert.rejects(
    submitReservationRest(fetchImpl, CRED, RES, [{ qty: 1, trackingNumber: 'TBA1' }]),
    (e: unknown) => RestNotSubmittedError.is(e) && /BFMR rejected/.test((e as Error).message),
  );
});

test('submit: valid+invalid -> partially accepted, not RestNotSubmittedError', async () => {
  const { fetchImpl } = fakeFetch([post([{ ok: 1 }], [{ error: 'bad' }])]);
  await assert.rejects(
    submitReservationRest(fetchImpl, CRED, RES, [{ qty: 1, trackingNumber: 'TBA1' }]),
    (e: unknown) => !RestNotSubmittedError.is(e) && /partially accepted/.test((e as Error).message),
  );
});

test('partial accept reports which rows BFMR holds so a retry cannot repeat them (finding 61)', async () => {
  const rows = [{ qty: 1, trackingNumber: 'TBA1' }, { qty: 1, trackingNumber: 'TBA2' }];
  // valid item names its tracking
  let r = fakeFetch([post([{ tracking_number: 'tba1' }], [{ tracking_number: 'TBA2', error: 'bad' }])]);
  await assert.rejects(submitReservationRest(r.fetchImpl, CRED, RES, rows), (e: unknown) =>
    RestPartialAcceptError.is(e) && e.accepted.length === 1 && e.accepted[0].trackingNumber === 'TBA1');
  // only the invalid item names a tracking: the other row was accepted
  r = fakeFetch([post([{ ok: 1 }], [{ tracking_number: 'TBA2', error: 'bad' }])]);
  await assert.rejects(submitReservationRest(r.fetchImpl, CRED, RES, rows), (e: unknown) =>
    RestPartialAcceptError.is(e) && e.accepted.map(a => a.trackingNumber).join() === 'TBA1');
  // no evidence either way: claim nothing
  assert.deepEqual(acceptedRowsFromPartial(rows, [{ ok: 1 }], [{ error: 'bad' }]), []);
  // a row with an empty tracking number is never counted as accepted
  const withBlank = [{ qty: 1, trackingNumber: '' }, { qty: 1, trackingNumber: 'TBA1' }];
  assert.deepEqual(acceptedRowsFromPartial(withBlank, [{ tracking_number: 'TBA1' }], []).map(r => r.trackingNumber), ['TBA1']);
  const three = [...withBlank, { qty: 1, trackingNumber: 'TBA2' }];
  assert.deepEqual(acceptedRowsFromPartial(three, [{ ok: 1 }], [{ tracking_number: 'TBA2' }]).map(r => r.trackingNumber), ['TBA1']);
});

test('submit: valid resolves with 1 call and planned body', async () => {
  const { fetchImpl, calls } = fakeFetch([post([{ ok: 1 }], [])]);
  const rows = [{ qty: 2, trackingNumber: 'TBA1' }];
  const out = await submitReservationRest(fetchImpl, CRED, RES, rows);
  assert.equal(out.valid.length, 1);
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(calls[0].init.body!).tracker_data, planReservationShipments(RES, rows));
});

test('submit: missing reserveId makes 0 fetch calls', async () => {
  const { fetchImpl, calls } = fakeFetch([post([], [])]);
  await assert.rejects(
    submitReservationRest(fetchImpl, CRED, { ...RES, reserveId: null }, [{ qty: 1, trackingNumber: 'TBA1' }]),
    (e: unknown) => RestNotSubmittedError.is(e),
  );
  assert.equal(calls.length, 0);
});

test('reconcile: mismatch after exactly 1 GET', async () => {
  const { fetchImpl, calls } = fakeFetch([
    { ok: true, status: 200, body: { my_tracker: [{ reserve_id: 'R1', purchase_id: 'P1', tracking_number: 'OTHER999' }] } },
  ]);
  const out = await reconcileReservationRest(fetchImpl, CRED, RES, 'TBA1');
  assert.equal(out.verdict, 'mismatch');
  assert.equal(calls.length, 1);
});

test('reconcile: case-variant tracking is ok', async () => {
  const { fetchImpl } = fakeFetch([
    { ok: true, status: 200, body: { my_tracker: [{ reserve_id: 'R1', purchase_id: 'P1', tracking_number: '1z99' }] } },
  ]);
  const out = await reconcileReservationRest(fetchImpl, CRED, RES, '1Z99');
  assert.equal(out.verdict, 'ok');
});

test('order push: create (purchaseId null) -> purchase_id null, qty number', () => {
  const { row } = planOrderNumberPush({ reserveId: 'R1', purchaseId: null, qty: 3 }, 3, '111-1');
  assert.equal(row.purchase_id, null);
  assert.equal(typeof row.qty, 'number');
  assert.equal(row.order_no, '111-1');
});

test('order push: update (purchaseId set) keeps purchase_id', () => {
  const { row } = planOrderNumberPush({ reserveId: 'R1', purchaseId: 'P9', qty: 3 }, 3, '111-1');
  assert.equal(row.purchase_id, 'P9');
});

test('order push: split flag', () => {
  const res = { reserveId: 'R1', purchaseId: null, qty: 3 };
  assert.equal(planOrderNumberPush(res, 2, '111-1').split, true);
  assert.equal(planOrderNumberPush(res, 3, '111-1').split, false);
});

test('order push: quantity over reservation qty throws, 0 fetch', async () => {
  const { fetchImpl, calls } = fakeFetch([post([{ ok: 1 }], [])]);
  await assert.rejects(
    pushOrderNumberRest(fetchImpl, CRED, { reserveId: 'R1', purchaseId: null, qty: 3 }, 4, '111-1'),
    /exceeds/,
  );
  assert.equal(calls.length, 0);
});

test('order push: dry run makes 0 fetch calls', async () => {
  const { fetchImpl, calls } = fakeFetch([post([{ ok: 1 }], [])]);
  const out = await pushOrderNumberRest(fetchImpl, CRED, { reserveId: 'R1', purchaseId: null, qty: 3 }, 2, '111-1', { dryRun: true });
  assert.equal(calls.length, 0);
  assert.equal(out.dryRun, true);
  assert.equal(out.split, true);
  assert.equal(out.bfmrQty, 3);
});

test('order push: real push POSTs once; invalid item throws BFMR rejected', async () => {
  const ok = fakeFetch([post([{ ok: 1 }], [])]);
  await pushOrderNumberRest(ok.fetchImpl, CRED, { reserveId: 'R1', purchaseId: null, qty: 3 }, 3, '111-1');
  assert.equal(ok.calls.length, 1);
  const bad = fakeFetch([post([], [{ e: 1 }])]);
  await assert.rejects(
    pushOrderNumberRest(bad.fetchImpl, CRED, { reserveId: 'R1', purchaseId: null, qty: 3 }, 3, '111-1'),
    /BFMR rejected/,
  );
});

const trow = (o: string, n: number, over: Record<string, unknown> = {}) => ({
  order_id: o, reserve_id: `R${o}${n}`, purchase_id: `P${o}${n}`, qty: 1, tracking_number: '', ...over,
});

test('bulk: two orders, one row each -> 2 rows', () => {
  const { rows, attributions } = planBulkShipments(
    [trow('A', 1), trow('B', 1)],
    { A: ['TBA1'], B: ['TBA2'] },
  );
  assert.equal(rows.length, 2);
  assert.equal(attributions.length, 2);
  assert.equal(rows[0].order_no, 'A');
});

test('bulk: order with 2 rows and 2 trackings -> distinct trackings', () => {
  const { rows } = planBulkShipments([trow('A', 1), trow('A', 2)], { A: ['TBA1', 'TBA2'] });
  assert.deepEqual(rows.map((r) => r.tracking_number), ['TBA1', 'TBA2']);
});

test('bulk: row already has tba1, map has TBA1 -> 0 rows', () => {
  const { rows } = planBulkShipments([trow('A', 1, { tracking_number: 'tba1' })], { A: ['TBA1'] });
  assert.equal(rows.length, 0);
});

test('bulk: tracking on a sibling row is not re-sent (case-insensitive)', () => {
  const { rows } = planBulkShipments(
    [trow('A', 1, { tracking_number: 'tba1' }), trow('A', 2)],
    { A: ['TBA1'] },
  );
  assert.equal(rows.length, 0);
});

test('bulk: row with no purchase_id is skipped', () => {
  const { rows } = planBulkShipments([trow('A', 1, { purchase_id: null })], { A: ['TBA1'] });
  assert.equal(rows.length, 0);
});

test('bulk: 120 orders -> 3 GETs, each <=50 orders[]', async () => {
  const map: Record<string, string[]> = {};
  for (let i = 0; i < 120; i++) map[`O${i}`] = ['TBA' + i];
  const { fetchImpl, calls } = fakeFetch([{ ok: true, status: 200, body: { my_tracker: [] } }]);
  const out = await pushTrackingRest(fetchImpl, CRED, map);
  assert.equal(out.length, 0);
  assert.equal(calls.length, 3);
  for (const c of calls) {
    assert.equal(c.init.method, 'GET');
    const n = new URL(c.url).searchParams.getAll('orders[]').length;
    assert.ok(n <= 50 && n > 0);
  }
});

test('bulk: a full page of 200 rows fetches the next page', async () => {
  const full = Array.from({ length: 200 }, (_, i) => ({ order_id: 'X', reserve_id: 'R' + i, purchase_id: 'P' + i, tracking_number: 'T' + i, qty: 1 }));
  const { fetchImpl, calls } = fakeFetch([
    { ok: true, status: 200, body: { my_tracker: full } },
    { ok: true, status: 200, body: { my_tracker: [] } },
  ]);
  await pushTrackingRest(fetchImpl, CRED, { X: ['T0'] });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((c) => new URL(c.url).searchParams.get('page_no')), ['1', '2']);
});

test('bulk: 0 planned rows -> no POST', async () => {
  const { fetchImpl, calls } = fakeFetch([{ ok: true, status: 200, body: { my_tracker: [trow('A', 1, { tracking_number: 'TBA1' })] } }]);
  await pushTrackingRest(fetchImpl, CRED, { A: ['tba1'] });
  assert.equal(calls.filter((c) => c.init.method === 'POST').length, 0);
});

test('bulk: POSTs planned rows and returns valid attributions', async () => {
  const { fetchImpl, calls } = fakeFetch([
    { ok: true, status: 200, body: { my_tracker: [trow('A', 1), trow('A', 2)] } },
    post([{ reserve_id: 'RA1', purchase_id: 'PA1' }], [{ reserve_id: 'RA2', purchase_id: 'PA2' }]),
  ]);
  const out = await pushTrackingRest(fetchImpl, CRED, { A: ['TBA1', 'TBA2'] });
  assert.equal(calls.length, 2);
  assert.deepEqual(out.map((a) => a.reserveId), ['RA1']);
});

test('findMissingRestId: check order', () => {
  assert.equal(findMissingRestId({ reserveId: null, purchaseId: null, bfmrOrderId: null }), 'bfmrOrderId');
  assert.equal(findMissingRestId({ reserveId: null, purchaseId: null, bfmrOrderId: 'x' }), 'reserveId');
  assert.equal(findMissingRestId({ reserveId: 'r', purchaseId: null, bfmrOrderId: 'x' }), 'purchaseId');
  assert.equal(findMissingRestId({ reserveId: 'r', purchaseId: 'p', bfmrOrderId: 'x' }), null);
});

// Symptom 1: BFMR answering 200 with no valid and no invalid item wrote nothing; it must not count as pushed.
test('order push: an empty BFMR reply is not a successful push', async () => {
  const empty = fakeFetch([post([], []), { ok: true, status: 200, body: { my_tracker: [] } }]);
  await assert.rejects(
    pushOrderNumberRest(empty.fetchImpl, CRED, { reserveId: 'R1', purchaseId: null, qty: 3 }, 3, '111-1'),
    /not confirm/,
  );
});

test('A4: an empty push reply is confirmed when BFMR has the order (lookup before deciding)', async () => {
  const f = fakeFetch([post([], []), { ok: true, status: 200, body: { my_tracker: [{ order_id: '1000001', reserve_id: 'R9001' }] } }]);
  const out = await pushOrderNumberRest(f.fetchImpl, CRED, { reserveId: 'R9001', purchaseId: null, qty: 3 }, 3, '1000001');
  assert.equal(out.split, false);
  assert.equal(f.calls.length, 2);
  assert.match(f.calls[1].url, /orders%5B%5D=1000001/);
});

test('A4: an empty push reply with the order absent from BFMR is still not confirmed', async () => {
  const f = fakeFetch([post([], []), { ok: true, status: 200, body: { my_tracker: [{ order_id: '1000002', reserve_id: 'R9002' }] } }]);
  await assert.rejects(
    pushOrderNumberRest(f.fetchImpl, CRED, { reserveId: 'R9001', purchaseId: null, qty: 3 }, 3, '1000001'),
    /not confirm/,
  );
});

const RES9 = { reserveId: 'R9001', purchaseId: null, qty: 3 };

test('C1: an empty push reply with a FAILED lookup (429/5xx/network/garbled) is unverified, not "not recorded"', async () => {
  const bad: Array<{ ok: boolean; status: number; body: unknown } | 'throw'> = [
    { ok: false, status: 429, body: {} },
    { ok: false, status: 500, body: {} },
    { ok: true, status: 200, body: { unexpected: true } },
    'throw',
  ];
  for (const b of bad) {
    const base = fakeFetch([post([], [])]);
    let n = 0;
    const fetchImpl: FetchLike = async (url, init) => {
      if (n++ === 0) return base.fetchImpl(url, init);
      if (b === 'throw') throw new Error('network down');
      return { ok: b.ok, status: b.status, json: async () => b.body, text: async () => '{}' };
    };
    const out = await pushOrderNumberRest(fetchImpl, CRED, RES9, 3, '1000001');
    assert.equal(out.unverified, true);
  }
});

test('C1: a present or confirmed push is not flagged unverified', async () => {
  const f = fakeFetch([post([], []), { ok: true, status: 200, body: { my_tracker: [{ order_id: '1000001', reserve_id: 'R9001' }] } }]);
  const out = await pushOrderNumberRest(f.fetchImpl, CRED, RES9, 3, '1000001');
  assert.equal(out.unverified, undefined);
  const g = fakeFetch([post([{ reserve_id: 'R9001' }], [])]);
  assert.equal((await pushOrderNumberRest(g.fetchImpl, CRED, RES9, 3, '1000001')).unverified, undefined);
});

const tracker = (rows: unknown[]) => ({ ok: true, status: 200, body: { my_tracker: rows } });

test('C6: precheck refuses when BFMR already holds a different non-empty order number', async () => {
  const f = fakeFetch([tracker([{ reserve_id: 'R9001', order_id: '1000002' }])]);
  await assert.rejects(
    pushOrderNumberRest(f.fetchImpl, CRED, RES9, 3, '1000001', { precheck: true }),
    (e: Error) => /1000002/.test(e.message) && /different/i.test(e.message),
  );
  assert.equal(f.calls.length, 1, 'nothing was posted');
  assert.equal(f.calls[0].init.method, 'GET');
});

test('C6: precheck lets the push through when BFMR has no number or the same number', async () => {
  for (const row of [{ reserve_id: 'R9001', order_id: '' }, { reserve_id: 'R9001', order_id: '1000001' }, { reserve_id: 'R9005', order_id: '1000009' }]) {
    const f = fakeFetch([tracker([row]), post([{ reserve_id: 'R9001' }], [])]);
    const out = await pushOrderNumberRest(f.fetchImpl, CRED, RES9, 3, '1000001', { precheck: true });
    assert.equal(out.split, false);
    assert.equal(f.calls.length, 2);
  }
});

test('D6: precheck that cannot read BFMR (503) does not refuse; the push goes through as unverified', async () => {
  const f = fakeFetch([{ ok: false, status: 503, body: {} }, post([{ reserve_id: 'R9001' }], [])]);
  const out = await pushOrderNumberRest(f.fetchImpl, CRED, RES9, 3, '1000001', { precheck: true });
  assert.equal(out.unverified, true);
  assert.equal(f.calls.length, 2);
});

test('D6: a 429 on the precheck lookup reports the push as unverified, not refused', async () => {
  const f = fakeFetch([{ ok: false, status: 429, body: {} }, post([{ reserve_id: 'R9001' }], [])]);
  const out = await pushOrderNumberRest(f.fetchImpl, CRED, RES9, 3, '1000001', { precheck: true });
  assert.equal(out.unverified, true);
  assert.equal(f.calls[1].init.method, 'POST');
});

test('D6: precheck stops paging once the reservation rows are found', async () => {
  const full = Array.from({ length: 200 }, (_, i) => ({ reserve_id: 'X' + i, order_id: '' }));
  full[5] = { reserve_id: 'R9001', order_id: '' };
  const f = fakeFetch([tracker(full), post([{ reserve_id: 'R9001' }], [])]);
  await pushOrderNumberRest(f.fetchImpl, CRED, RES9, 3, '1000001', { precheck: true });
  assert.equal(f.calls.length, 2, 'one GET page + the POST');
});

const SPLIT = [
  { reserve_id: 'R9001', purchase_id: 'P1', shipment_id: null, order_id: '1000001' },
  { reserve_id: 'R9001', purchase_id: '', shipment_id: '', order_id: '' },
];

test('D1: a split where the bought half has 1000001 lets 1000002 link to the leftover', async () => {
  const f = fakeFetch([tracker(SPLIT), post([{ reserve_id: 'R9001' }], [])]);
  const out = await pushOrderNumberRest(f.fetchImpl, CRED, RES9, 3, '1000002', { precheck: true });
  assert.equal(out.unverified, undefined);
  assert.equal(f.calls.length, 2);
});

test('D1: a real conflict on the leftover half is still refused', async () => {
  const rows = [SPLIT[0], { ...SPLIT[1], order_id: '1000003' }];
  const f = fakeFetch([tracker(rows)]);
  await assert.rejects(
    pushOrderNumberRest(f.fetchImpl, CRED, RES9, 3, '1000002', { precheck: true }),
    (e: Error) => /1000003/.test(e.message),
  );
});

test('D1: a real conflict on the bought half (purchaseId known) is still refused', async () => {
  const f = fakeFetch([tracker(SPLIT)]);
  await assert.rejects(
    pushOrderNumberRest(f.fetchImpl, CRED, { reserveId: 'R9001', purchaseId: 'P1', qty: 3 }, 3, '1000002', { precheck: true }),
    (e: Error) => /1000001/.test(e.message),
  );
});
