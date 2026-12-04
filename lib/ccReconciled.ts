// Which CardCenter Completed payments the payment sync can skip. A Completed payment never changes, so once a run has
// matched every one of its listings and written everything, later runs need not fetch its detail again (one request per
// payment, about 6 minutes for a few hundred). The names are kept per user in a setting. Pure, no I/O.

export const RECONCILED_KEY = 'cc_reconciled_payments';
/** Names kept. A name that falls off is only fetched once more. */
export const RECONCILED_CAP = 500;

export function parseReconciled(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((n): n is string => typeof n === 'string') : [];
  } catch { return []; }
}

/** Split the listed payments into those to fetch and those skipped. Only a Completed, already reconciled one is skipped; `full` skips none. */
export function planFetches<P extends { name: string; status: string }>(
  payments: readonly P[], reconciled: ReadonlySet<string>, full: boolean,
): { fetch: P[]; skipped: P[] } {
  const fetch: P[] = [];
  const skipped: P[] = [];
  for (const p of payments) {
    if (!full && p.status === 'Completed' && reconciled.has(p.name)) skipped.push(p);
    else fetch.push(p);
  }
  return { fetch, skipped };
}

/** The names to store after a run: the old ones minus any that came back unreconciled, plus the newly reconciled, newest last, capped. */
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
