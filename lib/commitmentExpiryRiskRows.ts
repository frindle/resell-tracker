import { ordersForTracking, storedFulfillments } from './bigskyCommitments.ts';
import { bfmrRiskInputs, parseDeadline, type RiskInput, type RiskLinkedOrder } from './commitmentExpiryRisk.ts';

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
 * Linked orders that are neither cancelled nor lost, minus returned units, with the carrier's delivered flag.
 * `delivered` holds the tracking keys the carrier delivered. A return that names this link comes off this link. A
 * whole-order return (no link id) is spread over the order's links once: the newest link (highest link id) loses units
 * first, each link giving up at most what it still has, so the units removed in total equal the return's units.
 */
export function linkedOf(links: readonly RowLink[], kind: 'commitment' | 'bfmr', delivered: ReadonlySet<string>): RiskLinkedOrder[] {
  const own = (l: RowLink) => l.order.returns
    .filter(r => r.status !== 'cancelled' && (kind === 'commitment' ? r.commitmentLinkId : r.bfmrLinkId) === l.id)
    .reduce((s, r) => s + r.quantity, 0);
  // Whole-order returns, spread per order over the live links on it.
  const wholeTaken = new Map<number, number>();
  const byOrder = new Map<number, RowLink[]>();
  for (const l of links) {
    if (l.order.cancelled || l.order.lost) continue;
    (byOrder.get(l.order.id) ?? byOrder.set(l.order.id, []).get(l.order.id)!).push(l);
  }
  for (const group of byOrder.values()) {
    let left = group[0].order.returns
      .filter(r => r.status !== 'cancelled' && r.commitmentLinkId == null && r.bfmrLinkId == null)
      .reduce((s, r) => s + r.quantity, 0);
    for (const l of [...group].sort((a, b) => b.id - a.id)) {
      const take = Math.min(left, Math.max(0, l.quantity - own(l)));
      wholeTaken.set(l.id, take);
      left -= take;
    }
  }
  const out: RiskLinkedOrder[] = [];
  for (const l of links) {
    const o = l.order;
    if (o.cancelled || o.lost) continue;
    const units = l.quantity - own(l) - (wholeTaken.get(l.id) ?? 0);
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
 * The key names tracking_deadline / order_deadline are unconfirmed in the repo. Open reservations that still have units
 * outstanding but carry neither (so they can never be flagged) give one log line: a count and their tracker ids (no
 * names); otherwise null.
 */
export function bfmrDeadlineWarning(rows: readonly { id?: number; raw: string | null; trackingNumber?: string | null; qty?: number; submittedShipments?: readonly { qty: number }[] }[]): string | null {
  const open = rows.filter(r => !r.trackingNumber && (r.qty ?? 1) - (r.submittedShipments ?? []).reduce((s, x) => s + x.qty, 0) > 0);
  const none = open.filter(r => { const d = bfmrDeadlines(r.raw); return !d.tracking && !d.order; });
  if (none.length === 0) return null;
  const ids = none.slice(0, 20).map(r => r.id).filter((i): i is number => i != null);
  return `[commitment-risk] ${none.length} of ${open.length} open BFMR reservations have no tracking_deadline or order_deadline in raw, so they are not checked${ids.length ? ` (ids ${ids.join(',')}${none.length > ids.length ? ',...' : ''})` : ''}`;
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
    inputs.push(...bfmrRiskInputs({
      id: r.id, label: r.itemName || r.dealTitle || `reservation ${r.id}`, status: r.status, qty: r.qty,
      trackingSubmitted: !!r.trackingNumber, submittedQty: r.submittedShipments.reduce((s, x) => s + x.qty, 0), bfmrOrderId: r.bfmrOrderId,
      trackingDeadline: d.tracking, orderDeadline: d.order, linked: linkedOf(r.orderLinks, 'bfmr', delivered),
    }));
  }
  return inputs;
}
