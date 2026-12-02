// Return status vocabulary + pure predicates over OrderReturn rows.
// Split out of lib/orderReturns.ts (which imports prisma) so client
// components can share the same definitions instead of duplicating them.

export const RETURN_STATUSES = ['requested', 'in_transit', 'received', 'refunded', 'rejected', 'cancelled'] as const;
export type ReturnStatus = typeof RETURN_STATUSES[number];

export const RETURN_STATUS_LABELS: Record<ReturnStatus, string> = {
  requested: 'Return pending',
  in_transit: 'En route',
  received: 'Processed',
  refunded: 'Refunded',
  rejected: 'Rejected by group (in transit back)',
  cancelled: 'Return not needed',
};

// Display stage, derived from the stored status plus whether a return label exists.
// No stored status of its own: 'label_sent' only splits `requested`.
export const RETURN_STAGES = ['pending', 'label_sent', 'en_route', 'processed', 'refunded', 'rejected', 'cancelled'] as const;
export type ReturnStage = typeof RETURN_STAGES[number];

export const RETURN_STAGE_LABELS: Record<ReturnStage, string> = {
  pending: 'Return pending',
  label_sent: 'Label sent',
  en_route: 'En route',
  processed: 'Processed',
  refunded: 'Refunded',
  rejected: RETURN_STATUS_LABELS.rejected,
  cancelled: RETURN_STATUS_LABELS.cancelled,
};

/**
 * The stage of one return. A label counts only when the data shows one: a
 * non-blank returnTracking, or `ctx.hasLabelPdf` (the order holds a return-label
 * PDF, see isLabelSourceKey in lib/bgTicketLabel.ts). The Buying Group's own
 * groupStatus (READY/LABEL/TICKET) is deliberately NOT a label signal: LABEL and
 * TICKET mean BG wants the unit back, not that a label was produced or sent.
 * An unknown status reads as pending.
 */
export function returnStage(
  r: { status: string; returnTracking?: string | null },
  ctx: { hasLabelPdf?: boolean } = {},
): ReturnStage {
  switch (r.status) {
    case 'in_transit': return 'en_route';
    case 'received': return 'processed';
    case 'refunded': return 'refunded';
    case 'rejected': return 'rejected';
    case 'cancelled': return 'cancelled';
    default: return (r.returnTracking ?? '').trim() !== '' || ctx.hasLabelPdf ? 'label_sent' : 'pending';
  }
}

const OPEN_STAGE_ORDER: readonly ReturnStage[] = ['pending', 'label_sent', 'en_route', 'processed'];

/** The least advanced stage among open returns, or null when none is open. */
export function leastAdvancedOpenStage(stages: readonly ReturnStage[]): ReturnStage | null {
  const open = stages.filter(s => OPEN_STAGE_ORDER.includes(s));
  if (open.length === 0) return null;
  return open.reduce((a, b) => (OPEN_STAGE_ORDER.indexOf(b) < OPEN_STAGE_ORDER.indexOf(a) ? b : a));
}

export function isReturnStatus(s: string): s is ReturnStatus {
  return (RETURN_STATUSES as readonly string[]).includes(s);
}

/** Still in flight — the order needs attention. Excludes the terminal states (refunded, rejected, cancelled). */
export const OPEN_RETURN_STATUSES: readonly string[] = ['requested', 'in_transit', 'received'];

export function hasOpenReturns(returns: Array<{ status: string }>): boolean {
  return returns.some(r => OPEN_RETURN_STATUSES.includes(r.status));
}

/**
 * Every unit on the order has come back, so there is nothing left to be paid
 * for. Payout checks (BG discrepancy, outstanding, overdue) have to skip these
 * — salePrice is recomputed down to ~0 while bgExpectedPayout still holds the
 * original figure, which otherwise reads as a short-pay.
 *
 * `lineQuantities` is the live link-row quantities; empty means an unlinked
 * order, whose synthetic whole-order line is 1 unit (see getReturnableLines).
 */
export function isFullyReturned(
  allReturns: Array<{ quantity: number; status?: string }>,
  lineQuantities: number[],
): boolean {
  // A cancelled return never happened: its units are still sold.
  const returns = allReturns.filter(r => r.status !== 'cancelled');
  if (returns.length === 0) return false;
  const total = lineQuantities.length ? lineQuantities.reduce((a, b) => a + b, 0) : 1;
  return returns.reduce((s, r) => s + r.quantity, 0) >= total;
}
