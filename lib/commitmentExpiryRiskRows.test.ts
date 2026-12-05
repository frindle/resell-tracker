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

test('BFMR: open reservations with neither deadline key give one count-only warning', () => {
  const none = bfmrRow({ raw: JSON.stringify({ other: 1 }) });
  assert.equal(bfmrDeadlineWarning([none, bfmrRow({ raw: null })]), '[commitment-risk] 2 open BFMR reservations have no tracking_deadline or order_deadline in raw');
  assert.equal(bfmrDeadlineWarning([none, bfmrRow()]), null);
  assert.equal(bfmrDeadlineWarning([]), null);
});
