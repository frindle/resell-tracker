// Which CardCenter Completed payments the payment sync can skip. A Completed payment never changes, so once a run has
// matched every one of its listings and written everything, later runs need not fetch its detail again (one request per
// payment, about 6 minutes for a few hundred). The payment ids are kept per user in a setting, and dropped when a card is added, edited or deleted (lib/ccReconciledDb.ts). Pure, no I/O.

export const RECONCILED_KEY = 'cc_reconciled_payment_ids';
/** Ids kept. An id that falls off is only fetched once more. */
export const RECONCILED_CAP = 500;

export function parseReconciled(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((n): n is string => typeof n === 'string') : [];
  } catch { return []; }
}

/** The key a payment is kept under: its CardCenter id. A payment with no id (a scheduled one) falls back to its name and is never Completed. */
export function payKey(p: { id?: number | null; name: string }): string {
  return p.id != null ? String(p.id) : `name:${p.name}`;
}

/** Split the listed payments into those to fetch and those skipped. Only a Completed, already reconciled one is skipped; `full` skips none. */
export function planFetches<P extends { id?: number | null; name: string; status: string }>(
  payments: readonly P[], reconciled: ReadonlySet<string>, full: boolean,
): { fetch: P[]; skipped: P[] } {
  const fetch: P[] = [];
  const skipped: P[] = [];
  for (const p of payments) {
    if (!full && p.status === 'Completed' && reconciled.has(payKey(p))) skipped.push(p);
    else fetch.push(p);
  }
  return { fetch, skipped };
}

/** The keys to store after a run: the old ones minus any that came back unreconciled, plus the newly reconciled, newest last, capped. */
export function nextReconciled(prev: readonly string[], done: readonly string[], notDone: readonly string[], cap = RECONCILED_CAP): string[] {
  const drop = new Set(notDone);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const n of [...prev, ...done]) {
    if (drop.has(n) || seen.has(n)) continue;
    seen.add(n);
    out.push(n);
  }
  return out.slice(-cap);
}

/**
 * An order not fully paid whose every unpaid card sits on a Waiting payment with a future date is due on the earliest
 * of those dates. Otherwise null: keep the order's own date (a card on no payment yet may really be overdue).
 */
export function nextDueAt(cards: number, paid: number, waiting: { count: number; earliest: Date | null } | undefined, fullyPaid: boolean): Date | null {
  if (fullyPaid || !waiting?.earliest || waiting.count === 0) return null;
  return paid + waiting.count === cards ? waiting.earliest : null;
}
