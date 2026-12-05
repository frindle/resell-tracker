import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bfmrDeadlineWarning, buildRiskInputs, linkedOf, scanFilledOrderIds, trackingKeys, type RowLink, type RowOrder, type BfmrRow } from './commitmentExpiryRiskRows.ts';
import { commitmentRisks } from './commitmentExpiryRisk.ts';

// Made-up data only.
const NOW = new Date('2026-12-04T20:00:00Z');
const day = (iso: string) => new Date(`${iso}T00:00:00Z`);
const order = (id: number, o: Partial<RowOrder> = {}): RowOrder => ({ id, trackingNumbers: 'TRK' + id, locked: false, cancelled: false, lost: false, expectedDeliveryEnd: null, returns: [], ...o });
const lnk = (id: number, quantity: number, o: RowOrder): RowLink => ({ id, quantity, order: o });
const bfmrRow = (o: Partial<BfmrRow> = {}): BfmrRow => ({
  id: 1, itemName: 'Item', dealTitle: null, status: 'reserved', qty: 3, trackingNumber: null, bfmrOrderId: null,
  raw: JSON.stringify({ order_deadline: '2026-12-05' }), orderLinks: [], submittedShipments: [], ...o,
});

test('returned units on a linked order stop covering the commitment', () => {
  const o = order(1, { returns: [{ quantity: 2, status: 'received', commitmentLinkId: 7, bfmrLinkId: null }] });
  assert.equal(linkedOf([lnk(7, 4, o)], 'commitment', new Set())[0].units, 2);
  // A cancelled return does not count; a whole-order return (no link id) does.
  const c = order(2, { returns: [{ quantity: 4, status: 'cancelled', commitmentLinkId: 7, bfmrLinkId: null }] });
  assert.equal(linkedOf([lnk(7, 4, c)], 'commitment', new Set())[0].units, 4);
  const w = order(3, { returns: [{ quantity: 4, status: 'requested', commitmentLinkId: null, bfmrLinkId: null }] });
  assert.equal(linkedOf([lnk(7, 4, w)], 'commitment', new Set()).length, 0);
  const rows = { bg: [{ id: 1, dealTitle: 'Deal', status: 'ACTIVE', count: 4, fulfilled: 0, expiryDay: day('2026-12-06'), orderLinks: [lnk(7, 4, w)] }], sky: [], bfmr: [] };
  const risks = commitmentRisks(buildRiskInputs(rows, [], new Set()), NOW);
  assert.equal(risks[0].unitsNeeded, 4);
  assert.equal(risks[0].cause, 'not_ordered');
});

test('a delivered order covers despite a late merchant ETA; a part-delivered one does not', () => {
  const o = order(1, { trackingNumbers: ' trk1 , TRK 2', expectedDeliveryEnd: day('2026-12-20') });
  const row = (delivered: string[]) => commitmentRisks(buildRiskInputs({
    bg: [{ id: 1, dealTitle: 'Deal', status: 'ACTIVE', count: 2, fulfilled: 0, expiryDay: day('2026-12-06'), orderLinks: [lnk(1, 2, o)] }], sky: [], bfmr: [],
  }, [], new Set(delivered)), NOW);
  assert.equal(row(['TRK1', 'TRK2']).length, 0);
  assert.equal(row(['TRK1'])[0].cause, 'shipped_late');
  assert.deepEqual(trackingKeys([{ orderLinks: [lnk(1, 2, o)] }]).sort(), ['TRK1', 'TRK2']);
});

test('BigSky: 5 scanned units that matched no order plus one on-time linked order of 5 is not flagged', () => {
  const o = order(5, { trackingNumbers: 'LINKED5', expectedDeliveryEnd: day('2026-12-05') });
  const sky = {
    id: 1, itemName: 'Item', status: 'UNFULFILLED', commitmentAmount: 10, fulfilled: 5, dealExpiration: day('2026-12-06'),
    fulfillments: JSON.stringify([{ id: 'f1', quantity: 5, date: '2026-12-01', trackingNumbers: ['UNMATCHED9'] }]),
    orderLinks: [lnk(1, 5, o)],
  };
  const tracked = [{ id: 5, trackingNumbers: 'LINKED5' }];
  assert.equal(commitmentRisks(buildRiskInputs({ bg: [], sky: [sky], bfmr: [] }, tracked, new Set()), NOW).length, 0);
  // When the scan's tracking IS that order's tracking, the order is inside fulfilled: 5 still needed.
  const filled = { ...sky, fulfillments: JSON.stringify([{ id: 'f1', quantity: 5, date: '2026-12-01', trackingNumbers: ['LINKED5'] }]) };
  assert.deepEqual([...scanFilledOrderIds(filled.fulfillments, tracked)], [5]);
  const r = commitmentRisks(buildRiskInputs({ bg: [], sky: [filled], bfmr: [] }, tracked, new Set()), NOW);
  assert.equal(r[0].unitsNeeded, 5);
});

test('BFMR: qty 3 with one submitted shipment of 1 flags 2 units', () => {
  const r = commitmentRisks(buildRiskInputs({ bg: [], sky: [], bfmr: [bfmrRow({ submittedShipments: [{ qty: 1 }] })] }, [], new Set()), NOW);
  assert.equal(r.length, 1);
  assert.equal(r[0].unitsNeeded, 2);
  assert.equal(commitmentRisks(buildRiskInputs({ bg: [], sky: [], bfmr: [bfmrRow({ submittedShipments: [{ qty: 3 }] })] }, [], new Set()), NOW).length, 0);
  assert.equal(commitmentRisks(buildRiskInputs({ bg: [], sky: [], bfmr: [bfmrRow({ trackingNumber: 'ROW1' })] }, [], new Set()), NOW).length, 0);
});

test('BFMR: open reservations with neither deadline key give one warning with a count and ids', () => {
  const none = bfmrRow({ id: 4, raw: JSON.stringify({ other: 1 }) });
  assert.equal(
    bfmrDeadlineWarning([none, bfmrRow({ id: 5, raw: null })]),
    '[commitment-risk] 2 of 2 open BFMR reservations have no tracking_deadline or order_deadline in raw, so they are not checked (ids 4,5)',
  );
  // One reservation with a key does not hide the one without.
  assert.match(bfmrDeadlineWarning([none, bfmrRow()])!, /^\[commitment-risk\] 1 of 2 .*\(ids 4\)$/);
  // Rows with nothing outstanding (tracking at BFMR) need no deadline.
  assert.equal(bfmrDeadlineWarning([bfmrRow({ trackingNumber: 'ROW1', raw: null })]), null);
  assert.equal(bfmrDeadlineWarning([bfmrRow()]), null);
  assert.equal(bfmrDeadlineWarning([]), null);
});

test('BFMR probe: one unit ordered of 3, order deadline tomorrow, tracking in 10 days is flagged', () => {
  const row = bfmrRow({
    raw: JSON.stringify({ order_deadline: '2026-12-05', tracking_deadline: '2026-12-14' }),
    orderLinks: [lnk(1, 1, order(1))],
  });
  const r = commitmentRisks(buildRiskInputs({ bg: [], sky: [], bfmr: [row] }, [], new Set()), NOW);
  assert.equal(r.length, 1);
  assert.equal(r[0].deadlineKind, 'order');
  assert.equal(r[0].unitsNeeded, 2);
  // A reservation with only an order deadline is still judged on it.
  const only = bfmrRow({ raw: JSON.stringify({ order_deadline: '2026-12-05' }), orderLinks: [lnk(1, 1, order(1))] });
  assert.equal(commitmentRisks(buildRiskInputs({ bg: [], sky: [], bfmr: [only] }, [], new Set()), NOW).length, 1);
});

test('a whole-order return is spread over the links once, newest link first', () => {
  // 1-unit return on a 2+2 split order: 1 unit comes off, not 2 per link.
  const o = order(1, { returns: [{ quantity: 1, status: 'requested', commitmentLinkId: null, bfmrLinkId: null }] });
  const out = linkedOf([lnk(7, 2, o), lnk(8, 2, o)], 'commitment', new Set());
  assert.deepEqual(out.map(x => x.units), [2, 1]);
  assert.equal(out.reduce((s, x) => s + x.units, 0), 3);
  // Larger than one link: spills to the next; still the return's units in total.
  const big = order(2, { returns: [{ quantity: 3, status: 'received', commitmentLinkId: null, bfmrLinkId: null }] });
  const out2 = linkedOf([lnk(7, 2, big), lnk(8, 2, big)], 'commitment', new Set());
  assert.equal(out2.reduce((s, x) => s + x.units, 0), 1);
  // A link-specific return plus a whole-order one: each comes off once.
  const both = order(3, { returns: [
    { quantity: 1, status: 'received', commitmentLinkId: 7, bfmrLinkId: null },
    { quantity: 1, status: 'received', commitmentLinkId: null, bfmrLinkId: null },
  ] });
  assert.equal(linkedOf([lnk(7, 2, both), lnk(8, 2, both)], 'commitment', new Set()).reduce((s, x) => s + x.units, 0), 2);
  // Probe through the risk path: the 2+2 order with a 1-unit return still covers 3 of 4, not 0.
  const rows = { bg: [{ id: 1, dealTitle: 'Deal', status: 'ACTIVE', count: 3, fulfilled: 0, expiryDay: day('2026-12-06'), orderLinks: [lnk(7, 2, o), lnk(8, 2, o)] }], sky: [], bfmr: [] };
  assert.equal(commitmentRisks(buildRiskInputs(rows, [], new Set()), NOW).length, 0);
});
