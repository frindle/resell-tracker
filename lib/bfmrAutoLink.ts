import { prisma } from '@/lib/db';
import { pickByItem } from '@/lib/itemMatch';
import { recalcBfmrSalePrice } from '@/lib/bfmrSalePrice';
import { expectedLinkValue } from '@/lib/bfmrLinkValue';
import { guardLink, applyLinkAdjustments, splitSiblingCoverage, staleSiblingAdjustments, supersededReservedLinks, normTracking } from './bfmrLinkGuard.ts';
import { refreshDeadline } from '@/lib/deliveryDeadlineDb';
import { syncOrderFromLinks } from '@/lib/linkedItemsSync';

function normDigits(s: string | null | undefined): string {
  return (s ?? '').replace(/\D/g, '');
}

/**
 * Cap a link so it can never claim more QUANTITY than its reservation's current
 * qty, nor more VALUE than the per-unit share of that payout. Returns the
 * adjusted {quantity, value} ONLY when the link over-allocates; null otherwise —
 * an under-allocated (hand-lowered) link is left alone and NEVER raised up to
 * the share. Pure: no prisma, never throws on a null `value` or a null
 * `totalPayout` (in which case only the quantity is capped and the value passes
 * through untouched). Both sides are already cents-rounded dollar values, so
 * "over" is a strict `>` comparison with no tolerance.
 */
export function capLinkToReservation(
  link: { quantity: number; value: number | null },
  reservation: { qty: number; totalPayout: number | null },
): { quantity: number; value: number | null } | null {
  const cappedQty = Math.min(link.quantity, reservation.qty);
  const expected = expectedLinkValue(reservation.totalPayout, reservation.qty, cappedQty);
  if (!(link.quantity > reservation.qty || (link.value != null && expected != null && link.value > expected))) return null;
  const value = expected == null ? link.value : link.value == null ? expected : Math.min(link.value, expected);
  return { quantity: cappedQty, value };
}

/**
 * Second pass of autoLinkBfmrReservations, for reservations that ALREADY have
 * links — exactly the rows the candidate query's `orderLinks: { none: {} }`
 * filter excludes from the shrink logic. When BFMR later shrinks a reservation
 * (splits it smaller), its existing link keeps claiming the old qty/value
 * snapshot and recalcBfmrSalePrice sums that stale value into salePrice /
 * bgExpectedPayout (order 768: link qty2/$598 on a now-qty1/$299 reservation).
 * Cap each over-allocated link to its reservation's current share, then recompute
 * the affected orders; correctly- or under-allocated links are left alone.
 */
async function capOverallocatedBfmrLinks(userId: number | null): Promise<number> {
  const linked = await prisma.bfmrReservation.findMany({
    where: {
      userId,
      orderLinks: { some: {} },
      NOT: { status: { in: ['cancelled', 'canceled', 'closed'] } },
    },
    select: { id: true, qty: true, totalPayout: true, orderLinks: { select: { id: true, orderId: true, quantity: true, value: true } } },
  });
  const touchedOrderIds = new Set<number>();
  let capped = 0;
  for (const r of linked) {
    for (const l of r.orderLinks) {
      const cap = capLinkToReservation(l, { qty: r.qty, totalPayout: r.totalPayout });
      if (!cap) continue;
      await prisma.orderBfmrLink.update({ where: { id: l.id }, data: { quantity: cap.quantity, value: cap.value } });
      touchedOrderIds.add(l.orderId);
      capped++;
    }
  }
  // Background caller: a locked order keeps its hand-set values.
  for (const oid of touchedOrderIds) {
    await recalcBfmrSalePrice(oid, { respectLock: true });
  }
  return capped;
}

/**
 * Drop the units an order-number push moved to a new BFMR row from the
 * hand-made link to the reserved row it was pushed from (see
 * supersededReservedLinks). Runs over every order holding such a link, so an
 * order linked twice before this existed is cleaned on the next sync.
 */
async function retireSupersededReservedLinks(userId: number | null): Promise<number> {
  const orders = await prisma.order.findMany({
    where: { userId, bfmrLinks: { some: { reservation: { status: { in: ['reserved', 'not_reserved'] }, bfmrOrderId: null } } } },
    select: {
      id: true, orderNumber: true,
      bfmrLinks: {
        select: {
          id: true, quantity: true, value: true, trackingNumber: true,
          reservation: { select: { status: true, bfmrOrderId: true, trackingNumber: true, dealId: true, itemId: true } },
        },
      },
    },
  });
  let changed = 0;
  for (const o of orders) {
    const plan = supersededReservedLinks(o.orderNumber, o.bfmrLinks);
    for (const a of plan) {
      const l = o.bfmrLinks.find(x => x.id === a.linkId);
      if (!l) continue;
      if (a.newQuantity <= 0) {
        await prisma.orderBfmrLink.delete({ where: { id: a.linkId } });
      } else {
        await prisma.orderBfmrLink.update({
          where: { id: a.linkId },
          data: { quantity: a.newQuantity, value: l.value != null ? Math.round(l.value * (a.newQuantity / l.quantity) * 100) / 100 : null },
        });
      }
      console.log(`[bfmr/auto-link] order ${o.id}: link ${a.linkId} to a reserved row ${a.newQuantity <= 0 ? 'removed' : `cut to ${a.newQuantity}`}; its units are on the row carrying the order number`);
      changed++;
    }
    if (plan.length) {
      await recalcBfmrSalePrice(o.id, { respectLock: true });
      await refreshDeadline(o.id);
      await syncOrderFromLinks(o.id);
    }
  }
  return changed;
}

// Auto-link unlinked BFMR reservations to local orders. Two match signals,
// tried in order of strength:
//   1. bfmrOrderId ↔ order.orderNumber (exact normalized digits, or ≥7-digit
//      containment either way — BFMR sometimes stores partial numbers)
//   2. reservation.trackingNumber ↔ one of order.trackingNumbers (exact,
//      case-insensitive)
// Only reservations with zero existing links are considered so user-edited
// links are never stomped. Called from sync-reservations (all orders) and
// from the import route (scoped to just-created/updated orders) so a link
// lands no matter which side arrives first.
export async function autoLinkBfmrReservations(
  userId: number | null,
  orderIds?: number[],
): Promise<number> {
  // Runs BEFORE the early returns below on purpose: a user whose reservations
  // are all already linked (order 768's case) would otherwise skip it entirely.
  await capOverallocatedBfmrLinks(userId);
  await retireSupersededReservedLinks(userId);

  const reservations = await prisma.bfmrReservation.findMany({
    where: {
      userId,
      orderLinks: { none: {} },
      // The user unlinked it on purpose; only a manual link brings it back.
      autoLinkDismissedAt: null,
      OR: [{ bfmrOrderId: { not: null } }, { trackingNumber: { not: null } }],
      NOT: { status: { in: ['cancelled', 'canceled', 'closed'] } },
    },
    select: {
      id: true, bfmrOrderId: true, trackingNumber: true, qty: true, totalPayout: true, itemName: true,
      // Split-family context for the phantom-parent guard (see below).
      reserveId: true, lastSyncedAt: true,
    },
  });
  if (reservations.length === 0) return 0;

  const orders = await prisma.order.findMany({
    where: { userId, paidBy: null, ...(orderIds ? { id: { in: orderIds } } : {}) },
    select: { id: true, orderNumber: true, trackingNumbers: true, itemDescription: true },
  });
  if (orders.length === 0) return 0;

  const ordersByNorm = new Map<string, number>();
  // tracking -> every order holding it (one box can carry several orders).
  const ordersByTracking = new Map<string, number[]>();
  const descById = new Map<number, string | null>();
  // id -> orderNumber: the cross-order guard needs the matched order's own
  // number to compare against the reservation's bfmrOrderId claim.
  const ordersById = new Map<number, string | null>();
  for (const o of orders) {
    ordersById.set(o.id, o.orderNumber);
    descById.set(o.id, o.itemDescription);
    const n = normDigits(o.orderNumber);
    if (n && !ordersByNorm.has(n)) ordersByNorm.set(n, o.id);
    for (const t of (o.trackingNumbers ?? '').split(',').map(s => s.trim()).filter(Boolean)) {
      const key = t.toUpperCase();
      const owners = ordersByTracking.get(key);
      if (!owners) ordersByTracking.set(key, [o.id]);
      else if (!owners.includes(o.id)) owners.push(o.id);
    }
  }

  function matchByOrderNumber(bfmrOrderIdRaw: string | null): number | undefined {
    if (!bfmrOrderIdRaw) return undefined;
    const rNorm = normDigits(bfmrOrderIdRaw);
    if (!rNorm) return undefined;
    const exact = ordersByNorm.get(rNorm);
    if (exact) return exact;
    let best: number | undefined;
    let bestLen = 0;
    for (const [oNorm, oid] of ordersByNorm.entries()) {
      const shorter = oNorm.length < rNorm.length ? oNorm : rNorm;
      const longer = oNorm.length < rNorm.length ? rNorm : oNorm;
      if (shorter.length >= 7 && longer.includes(shorter) && shorter.length > bestLen) {
        best = oid;
        bestLen = shorter.length;
      }
    }
    return best;
  }

  let linked = 0;
  const touchedOrderIds = new Set<number>();
  for (const r of reservations) {
    let orderId = matchByOrderNumber(r.bfmrOrderId);
    if (!orderId && r.trackingNumber) {
      const owners = ordersByTracking.get(r.trackingNumber.trim().toUpperCase()) ?? [];
      // Shared tracking: the item name picks the order; when it can't, keep
      // the previous first-owner choice rather than change behaviour.
      orderId = pickByItem(owners, r.itemName, id => descById.get(id)) ?? owners[0];
    }
    if (!orderId) continue;

    // Guard the two invariants before writing: no duplicate tracking on the
    // order, and this reservation's linked qty must not exceed its own qty.
    // A violation skips THIS link (warn + continue), never throws — one bad
    // match must not stop the rest of the batch.
    const orderLinks = await prisma.orderBfmrLink.findMany({
      where: { orderId },
      select: { id: true, reservationId: true, quantity: true, trackingNumber: true, value: true, reservation: { select: { reserveId: true, lastSyncedAt: true } } },
    });
    // Split-family view of the same rows (reserve_id + sync freshness), for
    // the two invariants guardLink can't express — orders 898/907 phantom
    // parent class. A BFMR split leaves the pre-split no-tracking parent row
    // behind locally; linking it on top of its tracked children double-counts
    // the same units (order 898: $1116 instead of $558).
    const famLinks = orderLinks.map(l => ({
      id: l.id, reservationId: l.reservationId, quantity: l.quantity, trackingNumber: l.trackingNumber,
      reserveId: l.reservation.reserveId, lastSyncedAtMs: l.reservation.lastSyncedAt.getTime(),
    }));

    if (!r.trackingNumber) {
      // Untracked candidate fully covered by sibling links in its reserve_id
      // family = the stale pre-split parent. Skip it; its units are already
      // counted via the children. (A legitimate split remainder is only PARTIALLY
      // covered — e.g. 1 shipped of a qty-3 line leaves a qty-2 remainder — so
      // coverage < qty still links.)
      const coverage = splitSiblingCoverage(famLinks, { reservationId: r.id, quantity: r.qty, reserveId: r.reserveId });
      if (coverage >= r.qty) {
        console.warn(`[bfmr/auto-link] skipping link for reservation ${r.id} → order ${orderId}: stale split parent — its ${r.qty} unit(s) already covered by sibling links in the same reserve_id family`);
        continue;
      }
    }
    // Tracked candidate supersedes an EARLIER-synced untracked sibling: that
    // stale parent link is shrunk (or deleted) so the split's units are not
    // counted twice. Current rows (equal/newer sync timestamp) are untouched,
    // so a real shipped-half + remainder pair still sums to the full qty.
    // The adjustment is only PLANNED here: the guard below judges the order as
    // it will look afterwards, and nothing is written unless the new link
    // passes, so a refused link never leaves its sibling's units uncounted.
    const siblingAdjustments = r.trackingNumber
      ? staleSiblingAdjustments(famLinks, { reservationId: r.id, quantity: r.qty, reserveId: r.reserveId, lastSyncedAtMs: r.lastSyncedAt.getTime() })
      : [];

    // Cross-order guard (order 219 class): the reservation's own bfmrOrderId
    // names a DIFFERENT order than the one this candidate matched — refuse via
    // guardLink's existing skip path. UNKNOWN on either side never blocks:
    // null/empty bfmrOrderId and 'N/A'/null orderNumber both pass through, so
    // legacy rows keep linking exactly as before.
    const guard = guardLink(applyLinkAdjustments(orderLinks, siblingAdjustments), {
      orderId,
      reservationId: r.id,
      quantity: r.qty,
      trackingNumber: r.trackingNumber,
      reservationQty: r.qty,
      reservationBfmrOrderId: r.bfmrOrderId,
      orderNumber: ordersById.get(orderId) ?? null,
    });
    if (!guard.ok) {
      console.warn(`[bfmr/auto-link] skipping link for reservation ${r.id} → order ${orderId}: ${guard.reason}`);
      continue;
    }

    try {
      // Shrinking the stale sibling and creating the new link are one unit: a failed create must not leave the sibling cut.
      await prisma.$transaction([
        ...siblingAdjustments.flatMap(a => {
          const l = orderLinks.find(x => x.id === a.linkId);
          if (!l) return [];
          if (a.newQuantity <= 0) return [prisma.orderBfmrLink.delete({ where: { id: a.linkId } })];
          // Same value-proration rule as /api/bfmr/links/split: value is an ABSOLUTE total for the link's whole
          // quantity, so shrink it by the surviving quantity ratio.
          return [prisma.orderBfmrLink.update({
            where: { id: a.linkId },
            data: { quantity: a.newQuantity, value: l.value != null ? Math.round(l.value * (a.newQuantity / l.quantity) * 100) / 100 : null },
          })];
        }),
        prisma.orderBfmrLink.create({
          data: {
            orderId,
            reservationId: r.id,
            trackingNumber: r.trackingNumber,
            quantity: r.qty,
            value: r.totalPayout,
          },
        }),
      ]);
      touchedOrderIds.add(orderId);
      await refreshDeadline(orderId);
      linked++;
      console.log(`[bfmr/auto-link] reservation ${r.id} → order ${orderId} (${r.bfmrOrderId ? 'order#' : 'tracking'} match)`);
    } catch (e) {
      console.warn(`[bfmr/auto-link] failed to link reservation ${r.id} → order ${orderId}:`, e);
    }
  }

  // Auto-link runs inside routine syncs, so it honours the order lock like
  // every other background writer (order 634's locked $297.98 became $444.78).
  // A row just linked by order number may have replaced a reserved link on the same order.
  if (linked > 0) await retireSupersededReservedLinks(userId);
  for (const oid of touchedOrderIds) {
    await recalcBfmrSalePrice(oid, { respectLock: true });
    await syncOrderFromLinks(oid);
  }
  return linked;
}

type LinkRow = { id: number; orderId: number; quantity: number; value: number | null; trackingNumber: string | null };

export type TrackingLinkAction =
  | { row: number; qty: number; trackingNumber: string; action: 'assigned'; linkId: number }
  | { row: number; qty: number; trackingNumber: string; action: 'split'; linkId: number; newLinkId: number }
  | { row: number; qty: number; trackingNumber: string; action: 'already-recorded'; linkId: number }
  | { row: number; qty: number; trackingNumber: string; action: 'skipped'; reason: string };

/**
 * Push a just-submitted tracking number onto the OrderBfmrLink it belongs to.
 *
 * Submitting tracking is the ONLY operation that authoritatively knows
 * "these N units, under this tracking number, against this reservation".
 * Until now it wrote a BfmrSubmittedShipment and stopped there, leaving the
 * link's tracking to a free-text dropdown in BfmrReservationLinker that has
 * no quantity awareness at all — so the split-shipment links the submit
 * itself describes had to be re-created by hand, and usually weren't.
 *
 * Deliberately conservative — it never guesses:
 *   - exactly one untracked link at the submitted qty  → set its tracking
 *   - exactly one untracked link LARGER than the qty   → split it (new link
 *     at the submitted qty carries the tracking, the original keeps the
 *     remainder), mirroring /api/bfmr/links/split including the
 *     value-proration rule
 *   - anything else (no candidate, several equally good ones, only
 *     already-tracked links) → leave the links alone and log why
 *
 * Rows are applied in order and each consumes at most one link, so a
 * two-row submit against a qty-2 link splits once and then assigns.
 */
export async function applySubmittedTrackingToLinks(
  reservationId: number,
  rows: Array<{ qty: number; trackingNumber: string }>,
): Promise<TrackingLinkAction[]> {
  const actions: TrackingLinkAction[] = [];
  let links: LinkRow[] = await prisma.orderBfmrLink.findMany({
    where: { reservationId },
    select: { id: true, orderId: true, quantity: true, value: true, trackingNumber: true },
    orderBy: { id: 'asc' },
  });
  if (links.length === 0) {
    for (const [i, r] of rows.entries()) {
      actions.push({ row: i, qty: r.qty, trackingNumber: r.trackingNumber, action: 'skipped', reason: 'reservation has no order links' });
    }
    return actions;
  }

  const touchedOrderIds = new Set<number>();
  const consumed = new Set<number>();
  const same = (a: string | null, b: string) => (a ?? '').trim().toUpperCase() === b.trim().toUpperCase();

  // Duplicate-tracking guard across the WHOLE order (order 906 class): this
  // function only ever looked at ONE reservation's links, so a tracking number
  // already carried by ANOTHER reservation's link on the same order could be
  // assigned/split onto a second link — two links, one tracking, double-counted
  // payout (order 906: res B picked up res A's TBA334421203888). The idempotency
  // check above only covers re-submits of the SAME reservation.
  async function orderTrackingClash(orderId: number, tracking: string, excludeLinkId: number): Promise<boolean> {
    const t = normTracking(tracking);
    if (t === '') return false;
    const orderLinks = await prisma.orderBfmrLink.findMany({ where: { orderId }, select: { id: true, trackingNumber: true } });
    return orderLinks.some(l => l.id !== excludeLinkId && normTracking(l.trackingNumber) === t);
  }

  for (const [i, row] of rows.entries()) {
    const note = (action: TrackingLinkAction) => {
      actions.push(action);
      if (action.action === 'skipped') {
        console.log(`[bfmr/submit-tracking] reservation ${reservationId} row ${i} (qty ${row.qty}, ${row.trackingNumber}): no link touched — ${action.reason}`);
      }
    };

    // Idempotency: a re-submit of the same tracking must not split anything.
    const existing = links.find(l => same(l.trackingNumber, row.trackingNumber));
    if (existing) {
      consumed.add(existing.id);
      note({ row: i, qty: row.qty, trackingNumber: row.trackingNumber, action: 'already-recorded', linkId: existing.id });
      continue;
    }

    const available = links.filter(l => !consumed.has(l.id));
    const equalQty = available.filter(l => l.quantity === row.qty);
    const untrackedEqual = equalQty.filter(l => !l.trackingNumber);

    if (untrackedEqual.length === 1) {
      const target = untrackedEqual[0];
      if (await orderTrackingClash(target.orderId, row.trackingNumber, target.id)) {
        note({ row: i, qty: row.qty, trackingNumber: row.trackingNumber, action: 'skipped', reason: `tracking ${row.trackingNumber} already linked to another reservation on order ${target.orderId}` });
        continue;
      }
      await prisma.orderBfmrLink.update({ where: { id: target.id }, data: { trackingNumber: row.trackingNumber } });
      target.trackingNumber = row.trackingNumber;
      consumed.add(target.id);
      touchedOrderIds.add(target.orderId);
      note({ row: i, qty: row.qty, trackingNumber: row.trackingNumber, action: 'assigned', linkId: target.id });
      continue;
    }
    if (untrackedEqual.length > 1) {
      note({ row: i, qty: row.qty, trackingNumber: row.trackingNumber, action: 'skipped', reason: `${untrackedEqual.length} untracked links at qty ${row.qty} — ambiguous` });
      continue;
    }
    if (equalQty.length > 0) {
      note({ row: i, qty: row.qty, trackingNumber: row.trackingNumber, action: 'skipped', reason: `link(s) at qty ${row.qty} already carry a different tracking number` });
      continue;
    }

    const larger = available.filter(l => !l.trackingNumber && l.quantity > row.qty);
    if (larger.length !== 1) {
      note({
        row: i,
        qty: row.qty,
        trackingNumber: row.trackingNumber,
        action: 'skipped',
        reason: larger.length === 0
          ? `no untracked link with qty ≥ ${row.qty}`
          : `${larger.length} untracked links larger than qty ${row.qty} — ambiguous`,
      });
      continue;
    }

    // Split. Same rule as /api/bfmr/links/split: link.value is an ABSOLUTE
    // total for the whole link, not a per-unit rate, so it's divided by
    // quantity ratio — and the source's share is the remainder of the
    // sibling's, so the two always sum to exactly the original.
    const source = larger[0];
    if (await orderTrackingClash(source.orderId, row.trackingNumber, source.id)) {
      note({ row: i, qty: row.qty, trackingNumber: row.trackingNumber, action: 'skipped', reason: `tracking ${row.trackingNumber} already linked to another reservation on order ${source.orderId}` });
      continue;
    }
    const remainingQty = source.quantity - row.qty;
    let sourceValue = source.value;
    let siblingValue: number | null = null;
    if (source.value != null) {
      const perUnit = source.value / source.quantity;
      siblingValue = Math.round(perUnit * row.qty * 100) / 100;
      sourceValue = Math.round((source.value - siblingValue) * 100) / 100;
    }
    try {
      const [, sibling] = await prisma.$transaction([
        prisma.orderBfmrLink.update({ where: { id: source.id }, data: { quantity: remainingQty, value: sourceValue } }),
        prisma.orderBfmrLink.create({
          data: {
            orderId: source.orderId,
            reservationId,
            trackingNumber: row.trackingNumber,
            quantity: row.qty,
            value: siblingValue,
          },
        }),
      ]);
      source.quantity = remainingQty;
      source.value = sourceValue;
      links = [...links, { id: sibling.id, orderId: sibling.orderId, quantity: sibling.quantity, value: sibling.value, trackingNumber: sibling.trackingNumber }];
      consumed.add(sibling.id);
      touchedOrderIds.add(source.orderId);
      note({ row: i, qty: row.qty, trackingNumber: row.trackingNumber, action: 'split', linkId: source.id, newLinkId: sibling.id });
    } catch (e) {
      console.warn(`[bfmr/submit-tracking] split failed for reservation ${reservationId} link ${source.id}:`, e);
      note({ row: i, qty: row.qty, trackingNumber: row.trackingNumber, action: 'skipped', reason: 'split failed' });
    }
  }

  for (const oid of touchedOrderIds) {
    await recalcBfmrSalePrice(oid);
  }
  return actions;
}
