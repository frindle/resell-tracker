// Pure planner for editing an existing OrderBfmrLink (PATCH /api/bfmr/links/[id]).
// The create path runs guardLink before writing; an edit must too, otherwise a
// quantity can be raised above the reservation's qty and inflate the order's
// sale price.

import { guardLink, normTracking, type GuardOrderLink } from './bfmrLinkGuard.ts';

export type PatchableLink = {
  id: number;
  orderId: number;
  reservationId: number;
  quantity: number;
  trackingNumber: string | null;
};

export type LinkPatchBody = { quantity?: number | null; value?: number | null; trackingNumber?: string | null };

export type LinkPatchPlan =
  | { ok: true; patch: Record<string, unknown> }
  | { ok: false; reason: string };

export function planLinkPatch(
  link: PatchableLink,
  /** Every link on the same order (the edited link may be included). */
  orderLinks: GuardOrderLink[],
  reservation: { qty: number; bfmrOrderId: string | null },
  _orderNumber: string | null,
  body: LinkPatchBody,
): LinkPatchPlan {
  const patch: Record<string, unknown> = {};
  if (body.quantity != null) patch.quantity = Math.max(1, Math.floor(body.quantity));
  if (body.value !== undefined) patch.value = body.value;
  if (body.trackingNumber !== undefined) patch.trackingNumber = body.trackingNumber || null;

  // Each check runs only for the edit that can newly break its invariant, so a
  // corrective edit (lowering a quantity, fixing tracking) still succeeds on a
  // reservation that is already over-allocated or contradicts its order. The
  // reservation/order contradiction check is not run here: this endpoint cannot
  // change a link's reservation or order.
  const base = {
    orderId: link.orderId,
    reservationId: link.reservationId,
    excludeLinkId: link.id,
  };
  if ('quantity' in patch && (patch.quantity as number) > link.quantity) {
    const guard = guardLink(orderLinks, {
      ...base,
      quantity: patch.quantity as number,
      trackingNumber: null,
      reservationQty: reservation.qty,
    });
    if (!guard.ok) return { ok: false, reason: guard.reason };
  }
  if ('trackingNumber' in patch &&
      normTracking(patch.trackingNumber as string | null) !== normTracking(link.trackingNumber)) {
    const guard = guardLink(orderLinks, {
      ...base,
      quantity: 0,
      trackingNumber: patch.trackingNumber as string | null,
      reservationQty: Number.POSITIVE_INFINITY,
    });
    if (!guard.ok) return { ok: false, reason: guard.reason };
  }
  return { ok: true, patch };
}
