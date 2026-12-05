import { ordersForTracking, storedFulfillments } from './bigskyCommitments.ts';
import { bfmrRiskInput, parseDeadline, type RiskInput, type RiskLinkedOrder } from './commitmentExpiryRisk.ts';

// Shapes the rows lib/commitmentExpiryRiskDb.ts reads into RiskInputs. Pure (no prisma), so the unit tests run it.

export type RowReturn = { quantity: number; status: string; commitmentLinkId: number | null; bfmrLinkId: number | null };
export type RowOrder = {
  id: number; trackingNumbers: string | null; locked: boolean; cancelled: boolean; lost: boolean;
  expectedDeliveryEnd: Date | null; returns: RowReturn[];
};
export type RowLink = { id: number; quantity: number; order: RowOrder };

// Same normalisation as carrierKey in lib/carrierQueue.ts (that file imports prisma, so it is not reused here).
const trackingKey = (s: string) => String(s ?? '').trim().replace(/\s+/g, '').toUpperCase();
const keysOf = (o: RowOrder) => (o.trackingNumbers ?? '').split(',').map(trackingKey).filter(Boolean);

/** Every tracking key on these links' orders, for the carrier-delivered lookup. */
export function trackingKeys(rows: readonly { orderLinks: readonly RowLink[] }[]): string[] {
  const out = new Set<string>();
  for (const r of rows) for (const l of r.orderLinks) for (const k of keysOf(l.order)) out.add(k);
  return [...out];
}

/**
 * Linked orders that are neither cancelled nor lost, minus returned units (a return that is not cancelled, for this link
 * or for the whole order), with the carrier's delivered flag. `delivered` holds the tracking keys the carrier delivered.
 */
export function linkedOf(links: readonly RowLink[], kind: 'commitment' | 'bfmr', delivered: ReadonlySet<string>): RiskLinkedOrder[] {
  const out: RiskLinkedOrder[] = [];
  for (const l of links) {
    const o = l.order;
    if (o.cancelled || o.lost) continue;
    const returned = o.returns
      .filter(r => r.status !== 'cancelled' && ((kind === 'commitment' ? r.commitmentLinkId : r.bfmrLinkId) === l.id || (r.commitmentLinkId == null && r.bfmrLinkId == null)))
      .reduce((s, r) => s + r.quantity, 0);
    const units = l.quantity - returned;
    if (units <= 0) continue;
    const keys = keysOf(o);
    out.push({
      orderId: o.id, units,
      hasTracking: o.locked || keys.length > 0,
      etaEnd: o.expectedDeliveryEnd,
      delivered: keys.length > 0 && keys.every(k => delivered.has(k)),
    });
  }
  return out;
}

/** The order ids a BigSky commitment's scans filled (as app/api/bigsky/commitments/route.ts). */
export function scanFilledOrderIds(fulfillmentsJson: string | null, orders: readonly { id: number; trackingNumbers: string | null }[]): Set<number> {
  return new Set(storedFulfillments(fulfillmentsJson).flatMap(f => ordersForTracking(orders, f.trackingNumbers).map(o => o.id)));
}

function bfmrDeadlines(raw: string | null): { tracking: Date | null; order: Date | null } {
  if (!raw) return { tracking: null, order: null };
  try {
    const j = JSON.parse(raw) as Record<string, unknown>;
    return { tracking: parseDeadline(j.tracking_deadline), order: parseDeadline(j.order_deadline) };
  } catch { return { tracking: null, order: null }; }
}

/**
 * The key names tracking_deadline / order_deadline are unconfirmed in the repo, so when open reservations exist but none
 * carries either, return one log line (a count only) so the silence is visible; otherwise null.
 */
export function bfmrDeadlineWarning(rows: readonly { raw: string | null }[]): string | null {
  if (rows.length === 0) return null;
  const none = rows.filter(r => { const d = bfmrDeadlines(r.raw); return !d.tracking && !d.order; }).length;
  return none === rows.length ? `[commitment-risk] ${none} open BFMR reservations have no tracking_deadline or order_deadline in raw` : null;
}

export type BgRow = { id: number; dealTitle: string; status: string; count: number; fulfilled: number; expiryDay: Date | null; orderLinks: RowLink[] };
export type SkyRow = { id: number; itemName: string; status: string; commitmentAmount: number; fulfilled: number; fulfillments: string | null; dealExpiration: Date | null; orderLinks: RowLink[] };
export type BfmrRow = {
  id: number; itemName: string | null; dealTitle: string | null; status: string; qty: number; trackingNumber: string | null;
  bfmrOrderId: string | null; raw: string | null; orderLinks: RowLink[]; submittedShipments: { qty: number }[];
};

export function buildRiskInputs(
  rows: { bg: readonly BgRow[]; sky: readonly SkyRow[]; bfmr: readonly BfmrRow[] },
  orders: readonly { id: number; trackingNumbers: string | null }[],
  delivered: ReadonlySet<string>,
): RiskInput[] {
  const inputs: RiskInput[] = [];
  for (const c of rows.bg) {
    inputs.push({ group: 'buyinggroup', id: c.id, label: c.dealTitle, status: c.status, committed: c.count, fulfilled: c.fulfilled, deadline: c.expiryDay, deadlineKind: 'expiry', linked: linkedOf(c.orderLinks, 'commitment', delivered) });
  }
  for (const c of rows.sky) {
    inputs.push({
      group: 'bigsky', id: c.id, label: c.itemName, status: c.status, committed: c.commitmentAmount, fulfilled: c.fulfilled,
      deadline: c.dealExpiration, deadlineKind: 'expiry', linked: linkedOf(c.orderLinks, 'commitment', delivered),
      filledOrderIds: scanFilledOrderIds(c.fulfillments, orders),
    });
  }
  for (const r of rows.bfmr) {
    const d = bfmrDeadlines(r.raw);
    const input = bfmrRiskInput({
      id: r.id, label: r.itemName || r.dealTitle || `reservation ${r.id}`, status: r.status, qty: r.qty,
      trackingSubmitted: !!r.trackingNumber, submittedQty: r.submittedShipments.reduce((s, x) => s + x.qty, 0), bfmrOrderId: r.bfmrOrderId,
      trackingDeadline: d.tracking, orderDeadline: d.order, linked: linkedOf(r.orderLinks, 'bfmr', delivered),
    });
    if (input) inputs.push(input);
  }
  return inputs;
}
