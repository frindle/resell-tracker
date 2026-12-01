// Ownership checks for rows addressed by id. The caller is the signed-in user; a null caller owns nothing.

/** The caller owns a row that carries its own userId. */
export function ownsRow(callerId: number | null, rowUserId: number | null | undefined): boolean {
  return callerId != null && rowUserId === callerId;
}

/**
 * Buyers have no userId of their own: they belong to whoever's orders and shipping rules point at them.
 * The caller may touch a buyer unless some other user's order or rule uses it. Unclaimed (null) rows
 * belong to nobody, so they do not block.
 */
export function mayMoveReceipt(callerId: number | null, linkedOrder: { userId: number | null } | null): boolean {
  if (callerId == null) return false;
  return linkedOrder == null || linkedOrder.userId === callerId;
}

export function mayTouchBuyer(callerId: number | null, ownerIds: Array<number | null>): boolean {
  if (callerId == null) return false;
  return ownerIds.every(o => o == null || o === callerId);
}
