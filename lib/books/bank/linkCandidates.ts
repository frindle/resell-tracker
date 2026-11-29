// What a bank row's Link box offers as you type: the orders a charge could pay, or the returns and sales a credit could be.
// Pure, so the client and the tests share it; lib/books/bank/linkCandidatesLoad.ts reads them from the database.

export type LinkCandidate = {
  key: string; // 'o:<orderId>' or 'r:<returnId>'
  kind: 'charge' | 'refund' | 'sale';
  orderId: number;
  returnId?: number;
  orderNumber: string | null;
  platform: string;
  /** The order's day (a charge or a direct sale), the refund day of a return, or the day the sale was paid. */
  day: string | null;
  item: string | null;
  /** What this row would fill (cents): the charge still owed (its lowest), the refund left, what the sale still has to be paid. Null: not known. */
  cents: number | null;
  /** The highest charge still owed when the order's tax is not known (the charge can be anywhere from `cents` to this). */
  maxCents?: number;
  /** Short notes shown with it: 'partly charged', 'no card', 'return', 'refund not entered', 'marks it paid'. */
  tags: string[];
  /** The PATCH body that links the row to it. */
  body: Record<string, unknown>;
};

export const LINK_PICK_LIMIT = 12;
/** Without an exact fit, candidates this many days from the row come before older ones. */
export const NEAR_DAYS = 45;

const dayGap = (a: string | null, b: string) => (a ? Math.abs(Math.round((Date.parse(`${a}T12:00:00Z`) - Date.parse(`${b}T12:00:00Z`)) / 86400000)) : Number.POSITIVE_INFINITY);

/** How far the row's amount is from what the candidate is owed (0: it fits; infinity: the amount is not known). */
export function amountGap(c: Pick<LinkCandidate, 'cents' | 'maxCents'>, cents: number): number {
  if (c.cents == null) return Number.POSITIVE_INFINITY;
  const hi = c.maxCents ?? c.cents;
  if (cents >= c.cents && cents <= hi) return 0;
  return cents < c.cents ? c.cents - cents : cents - hi;
}

/** The typed text names this candidate: its order number, #id, r#return id, or words of its item or shop. */
export function matchesQuery(c: LinkCandidate, q: string): boolean {
  const x = q.trim().toLowerCase();
  if (!x) return true;
  const id = /^#?(\d+)$/.exec(x);
  if (id && String(c.orderId) === id[1]) return true;
  const r = /^r#(\d+)$/.exec(x);
  if (r) return c.returnId != null && String(c.returnId) === r[1];
  if (c.orderNumber?.toLowerCase().includes(x)) return true;
  const hay = [c.item, c.platform, ...c.tags].filter(Boolean).join(' ').toLowerCase();
  return x.split(/\s+/).every(w => hay.includes(w));
}

/** The candidate is exactly what was typed (its order number, #id or r#return id): it goes first. */
function namedBy(c: LinkCandidate, q: string): boolean {
  const x = q.trim().toLowerCase();
  if (!x) return false;
  if (c.orderNumber?.toLowerCase() === x) return true;
  const id = /^#?(\d+)$/.exec(x);
  if (id && String(c.orderId) === id[1]) return true;
  const r = /^r#(\d+)$/.exec(x);
  return r != null && c.returnId != null && String(c.returnId) === r[1];
}

/**
 * The candidates to show for a row of `cents` (absolute) on `day`, filtered by the typed text: the one the text names,
 * then those the amount fits (nearest day first), then those within NEAR_DAYS by how close the amount is, then the rest
 * by day. At most `limit`.
 */
export function rankCandidates(cs: LinkCandidate[], row: { cents: number; day: string }, q = '', limit = LINK_PICK_LIMIT): LinkCandidate[] {
  const scored = cs.filter(c => matchesQuery(c, q)).map(c => {
    const gap = amountGap(c, row.cents), days = dayGap(c.day, row.day);
    const tier = namedBy(c, q) ? 0 : gap === 0 ? 1 : days <= NEAR_DAYS ? 2 : 3;
    return { c, tier, gap, days };
  });
  scored.sort((a, b) => a.tier - b.tier || (a.tier === 2 ? a.gap - b.gap || a.days - b.days : a.days - b.days || a.gap - b.gap) || b.c.orderId - a.c.orderId || (a.c.returnId ?? 0) - (b.c.returnId ?? 0));
  return scored.slice(0, limit).map(s => s.c);
}
