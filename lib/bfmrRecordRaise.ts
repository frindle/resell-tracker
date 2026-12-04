// BFMR's payment email names what it paid for each order. When that is a little more than the tracker's paid amount (BFMR adds
// a small bonus its order API does not show: a 10-19 payment paid three orders 0.73% more), the order's sale price and paid
// amount follow the email, so the deposit matches its orders exactly. A larger gap is not taken as a bonus and stays a
// report-only mismatch (lib/books/bank/paidCheck.ts). Pure; lib/bfmrRecordPrice.ts applies it.

/** The most the email may pay over the tracker's paid amount, as a share of it, and still be taken as that order's price. */
export const RECORD_RAISE_MAX = 0.05;

/** BFMR payments rebuilt from reservations (lib/bfmrPaymentGroups.ts) are stored under this ref; any other bfmr ref is an email. */
export const isReservationRef = (externalRef: string): boolean => /^bfmr-\d{4}-\d{2}-\d{2}$/.test(externalRef);

/**
 * Per order, the cents BFMR's payment emails name for it (summed over emails; reservation-built payments left out). Rows for
 * one order with the same day and cents count once: one email stored under two refs (a forwarded copy) is not two payments.
 */
export function emailCentsByOrder(rows: readonly { orderId: number; amountCents: number; externalRef: string; paidDate: string }[]): Map<number, number> {
  const out = new Map<number, number>(), seen = new Set<string>();
  for (const r of rows) {
    const k = `${r.orderId}|${r.paidDate}|${r.amountCents}`;
    if (isReservationRef(r.externalRef) || seen.has(k)) continue;
    seen.add(k);
    out.set(r.orderId, (out.get(r.orderId) ?? 0) + r.amountCents);
  }
  return out;
}

/** The paid cents an order takes from the email: the email's when it pays more, by at most RECORD_RAISE_MAX; otherwise null. */
export function recordRaise(paidCents: number, emailCents: number | undefined): number | null {
  if (emailCents == null || !(paidCents > 0) || emailCents <= paidCents) return null;
  return emailCents - paidCents <= Math.round(paidCents * RECORD_RAISE_MAX) ? emailCents : null;
}
