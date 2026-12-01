// Pure planner for editing an existing OrderBfmrLink (PATCH /api/bfmr/links/[id]).
// The create path runs guardLink before writing; an edit must too, otherwise a
// quantity can be raised above the reservation's qty and inflate the order's
// sale price.

import { guardLink, type GuardOrderLink } from './bfmrLinkGuard.ts';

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
  orderNumber: string | null,
  body: LinkPatchBody,
): LinkPatchPlan {
  const patch: Record<string, unknown> = {};
  if (body.quantity != null) patch.quantity = Math.max(1, Math.floor(body.quantity));
  if (body.value !== undefined) patch.value = body.value;
  if (body.trackingNumber !== undefined) patch.trackingNumber = body.trackingNumber || null;

  // Only quantity/tracking edits can break the guard's invariants.
  if ('quantity' in patch || 'trackingNumber' in patch) {
    const guard = guardLink(orderLinks, {
      orderId: link.orderId,
      reservationId: link.reservationId,
      quantity: 'quantity' in patch ? (patch.quantity as number) : link.quantity,
      trackingNumber: 'trackingNumber' in patch ? (patch.trackingNumber as string | null) : link.trackingNumber,
      reservationQty: reservation.qty,
      excludeLinkId: link.id,
      reservationBfmrOrderId: reservation.bfmrOrderId,
      orderNumber,
    });
    if (!guard.ok) return { ok: false, reason: guard.reason };
  }
  return { ok: true, patch };
}
