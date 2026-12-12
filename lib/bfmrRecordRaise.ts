// BFMR's payment email names what it paid for each order, and so does the amount_paid on the order's reservations (BFMR's
// my-tracker items). When that is a little more than the tracker's paid amount (BFMR adds a small bonus its order API does not
// show: a 10-19 payment paid three orders 0.73% more), the order's sale price and paid amount follow it, so the deposit matches
// its orders exactly. Most BFMR payments are stored only as rebuilt from reservations (no email), so the reservations' amount_paid
// is the usual source; the email wins where both exist. A larger gap is not taken as a bonus and stays a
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

/**
 * Per order, the cents BFMR paid: the email's where there is one, else the reservations' amount_paid (bfmrBatches' paidByOrder,
 * which leaves out total_payout guesses and reservations not fully linked). `scope`, when given, keeps only those orders.
 */
export function paidCentsByOrder(email: ReadonlyMap<number, number>, reservations: ReadonlyMap<number, number>, scope?: ReadonlySet<number> | null): Map<number, number> {
  const out = new Map<number, number>();
  for (const [o, c] of reservations) if (!scope || scope.has(o)) out.set(o, c);
  for (const [o, c] of email) if (!scope || scope.has(o)) out.set(o, c);
  return out;
}

/**
 * Orders whose raise from the reservations is held back: all the orders of a package (bfmrSharedBoxes) when the reservations pay
 * any one of them less than its pre-raise price (the tracker's amount, before this path raised it), or one of them cannot be compared. A package's one payment is split
 * between its orders by weight, so one order up and another down is the split's guess, not a bonus: raising only the one going
 * up would make the orders add up to more than the deposit. An email names each order's amount itself and is not held.
 */
export function heldByBox(boxes: readonly (readonly number[])[], reservations: ReadonlyMap<number, number>, trackerCents: ReadonlyMap<number, number | null>): Set<number> {
  const out = new Set<number>();
  for (const b of boxes) {
    const down = b.some(o => { const r = reservations.get(o), t = trackerCents.get(o); return r == null || t == null || r < t; });
    if (down) for (const o of b) out.add(o);
  }
  return out;
}

/** The paid cents an order takes from the email: the email's when it pays more, by at most RECORD_RAISE_MAX; otherwise null. */
export function recordRaise(paidCents: number, emailCents: number | undefined): number | null {
  if (emailCents == null || !(paidCents > 0) || emailCents <= paidCents) return null;
  return emailCents - paidCents <= Math.round(paidCents * RECORD_RAISE_MAX) ? emailCents : null;
}
