// Pure rules for "BFMR already holds a different order number" (no I/O; relative imports only).

const digits = (v: unknown) => String(v ?? '').replace(/\D/g, '');

/**
 * The order number on BFMR's row when it differs from the one we want to push, else null.
 * Empty / null is "no number yet", the same number (ignoring punctuation) is no conflict.
 */
export function conflictingOrderNumber(existing: unknown, want: string): string | null {
  const e = String(existing ?? '').trim();
  if (e === '') return null;
  return digits(e) === digits(want) ? null : e;
}

const blank = (v: unknown) => String(v ?? '').trim() === '';

/**
 * Does this tracker row belong to the reservation being linked? The two halves of a split
 * share one reserve_id; the leftover reserved half has no purchase_id / shipment_id, so with no
 * purchaseId we compare only against such rows (never the bought half's order number).
 */
export function isReservationRow(row: Record<string, unknown>, res: { reserveId: string | null; purchaseId: string | null }): boolean {
  if (!res.reserveId || String(row.reserve_id ?? '') !== res.reserveId) return false;
  if (res.purchaseId) return String(row.purchase_id ?? '') === String(res.purchaseId);
  return blank(row.purchase_id) && blank(row.shipment_id);
}
