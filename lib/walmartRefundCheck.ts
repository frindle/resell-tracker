// A Walmart refund email that gives no reason is held, and the store's own order page decides: the sidecar's per-order
// read (SYNC_WALMART_ORDER) marks the order cancelled only when every group on the page is cancelled (sidecar/src/walmart.js).
// This plans those reads: one per order per day. The commands carry the purpose below, so they are told apart from gap fills
// and delivery re-reads. Pure, no I/O.

export const REFUND_CHECK_PURPOSE = 'refund-check';
const DAY_MS = 24 * 60 * 60 * 1000;

export type RefundCheckHistory = { createdAt: Date; orderNumbers: readonly string[] };

const digits = (s: unknown) => String(s ?? '').replace(/\D/g, '');

/** Order numbers (digits) a refund-check command names; [] for any other command. */
export function refundCheckOrdersOf(payload: string | null | undefined): string[] {
  try {
    const p = JSON.parse(payload ?? 'null') as { purpose?: unknown; orderNumbers?: unknown } | null;
    if (p?.purpose !== REFUND_CHECK_PURPOSE || !Array.isArray(p.orderNumbers)) return [];
    return p.orderNumbers.map(digits).filter(Boolean);
  } catch {
    return [];
  }
}

/** The orders (digits, each once) to queue a read for now: those not already read or queued in the last day. */
export function planRefundChecks(wanted: readonly string[], history: readonly RefundCheckHistory[], now: Date): string[] {
  const recent = new Set<string>();
  for (const h of history) if (now.getTime() - h.createdAt.getTime() < DAY_MS) for (const n of h.orderNumbers) recent.add(digits(n));
  const out: string[] = [];
  for (const w of wanted) {
    const n = digits(w);
    if (n && !recent.has(n) && !out.includes(n)) out.push(n);
  }
  return out;
}
