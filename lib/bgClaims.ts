// Pure matcher for BuyingGroup claim payments: a claim reimbursement the group paid for a package it lost. No I/O, unit tested.
// The sync (lib/bgClaimsRun.ts) feeds it the group's payment rows and the user's orders. It never writes; it only decides.
//
//   exact      the payment names a claim id or a tracking number an order carries, or a receipt that resolves to one order
//              -> matched (auto-linked)
//   amount     the payment equals one lost/overdue, unpaid order's expected payout (+-1 cent), paid within 30 days after the
//              order was flagged -> suggested (only a user's confirm links it)
//   ambiguous  more than one order fits -> unmatched, with the candidate ids
//
// Payments that are not claim candidates (see isClaimCandidate) are never looked at.

export type ClaimPayment = {
  paymentId: string;
  type: string | null;
  amountCents: number;
  paidDate: string; // 'YYYY-MM-DD'
  raw: Record<string, unknown>;
  /** The activity ledger found no receipts behind this payment (lib/bgPaymentLedger.ts unassignedPayments). */
  unassigned?: boolean;
};

export type ClaimOrder = {
  id: number;
  bgClaimId: string | null;
  trackingNumbers: string | null; // comma-separated
  expectedCents: number | null;   // bgExpectedPayout ?? salePrice
  paidCents: number | null;       // bgPaidAmount
  claimPaid: boolean;             // already has a matched claim payment
  lost: boolean;
  overdueAt: string | null;       // 'YYYY-MM-DD' the order was flagged overdue
  orderDate: string;              // 'YYYY-MM-DD'
};

export type ClaimResult = {
  status: 'matched' | 'suggested' | 'unmatched';
  orderId: number | null;
  via: 'claim-id' | 'tracking' | 'receipt' | 'amount' | null;
  claimId: string | null;
  candidates: number[];
};

export const SUGGEST_WINDOW_DAYS = 30;
const DAY_MS = 86_400_000;

const norm = (s: string) => s.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');

/** Every string/number leaf of a payment row with its key path, so no field name has to be known in advance. */
function leaves(v: unknown, key = '', out: { key: string; value: string }[] = [], depth = 0): { key: string; value: string }[] {
  if (depth > 4 || v == null) return out;
  if (typeof v === 'string' || typeof v === 'number') out.push({ key, value: String(v) });
  else if (Array.isArray(v)) for (const x of v) leaves(x, key, out, depth + 1);
  else if (typeof v === 'object') for (const [k, x] of Object.entries(v as Record<string, unknown>)) leaves(x, key ? `${key}.${k}` : k, out, depth + 1);
  return out;
}

/** A claim payment is one BG types or words as a claim, or one no receipt credit explains. A normal payout is never a candidate. */
export function isClaimCandidate(p: ClaimPayment): boolean {
  if (/claim/i.test(p.type ?? '')) return true;
  if (leaves(p.raw).some(l => /claim/i.test(l.key) || /\bclaim\b/i.test(l.value))) return true;
  return p.unassigned === true;
}

/** The claim id a payment names: the value of any field whose name has "claim" in it (never the type word itself). */
export function claimIdOf(p: ClaimPayment): string | null {
  for (const l of leaves(p.raw)) {
    if (!/claim/i.test(l.key) || l.key.toLowerCase() === 'type') continue;
    const v = l.value.trim();
    if (v && !/^claim$/i.test(v) && v.length >= 4) return v;
  }
  return null;
}

function dayMs(day: string): number | null {
  const t = Date.parse(`${day}T00:00:00Z`);
  return Number.isNaN(t) ? null : t;
}

/** An order that could still be owed a claim: lost or overdue, no claim payment yet, and not paid out in full. */
function claimable(o: ClaimOrder): boolean {
  if (o.claimPaid) return false;
  if (!o.lost && !o.overdueAt) return false;
  return o.paidCents == null || o.expectedCents == null || o.paidCents < o.expectedCents - 1;
}

export function matchClaim(p: ClaimPayment, orders: ClaimOrder[], receiptOrderIds: Map<string, number> = new Map()): ClaimResult {
  const none: ClaimResult = { status: 'unmatched', orderId: null, via: null, claimId: null, candidates: [] };
  if (!isClaimCandidate(p)) return none;
  const claimId = claimIdOf(p);
  const open = orders.filter(o => !o.claimPaid);
  const values = leaves(p.raw).flatMap(l => l.value.split(/[\s,;|]+/)).map(norm).filter(Boolean);

  // (a) exact. Claim ids first, then tracking numbers (8+ characters, so a short value never collides), then a receipt.
  const byClaim = new Set<number>();
  for (const o of open) if (o.bgClaimId && norm(o.bgClaimId).length >= 4 && values.includes(norm(o.bgClaimId))) byClaim.add(o.id);
  const byTrack = new Set<number>();
  for (const o of open) {
    const nums = (o.trackingNumbers ?? '').split(',').map(norm).filter(n => n.length >= 8);
    if (nums.some(n => values.includes(n))) byTrack.add(o.id);
  }
  const byReceipt = new Set<number>();
  for (const [rid, oid] of receiptOrderIds) if (values.includes(norm(rid)) && open.some(o => o.id === oid)) byReceipt.add(oid);
  for (const [via, ids] of [['claim-id', byClaim], ['tracking', byTrack], ['receipt', byReceipt]] as const) {
    if (ids.size === 1) return { status: 'matched', orderId: [...ids][0], via, claimId, candidates: [] };
    if (ids.size > 1) return { ...none, claimId, candidates: [...ids].sort((a, b) => a - b) };
  }

  // (b) fallback: same expected payout, paid within 30 days after the order was flagged. Suggest only.
  const paid = dayMs(p.paidDate);
  const fits = open.filter(o => {
    if (!claimable(o) || o.expectedCents == null || Math.abs(o.expectedCents - p.amountCents) > 1) return false;
    if (paid == null) return false;
    const flagged = dayMs(o.overdueAt ?? o.orderDate);
    if (flagged == null) return false;
    return paid >= flagged && paid - flagged <= SUGGEST_WINDOW_DAYS * DAY_MS;
  }).map(o => o.id).sort((a, b) => a - b);
  if (fits.length === 1) return { status: 'suggested', orderId: fits[0], via: 'amount', claimId, candidates: [] };
  return { ...none, claimId, candidates: fits };
}

/**
 * Match every claim payment against the orders. An order already taken by an earlier match in this pass is dropped from the
 * later ones, so two payments never claim one order; and an amount tie between payments stays ambiguous (each sees both orders).
 */
export function matchAll(payments: ClaimPayment[], orders: ClaimOrder[], receiptOrderIds: Map<string, number> = new Map()): Map<string, ClaimResult> {
  const out = new Map<string, ClaimResult>();
  const taken = new Set<number>();
  const sorted = [...payments].sort((a, b) => a.paymentId.localeCompare(b.paymentId));
  for (const p of sorted) {
    const r = matchClaim(p, orders.filter(o => !taken.has(o.id)), receiptOrderIds);
    if (r.status === 'matched' && r.orderId != null) taken.add(r.orderId);
    out.set(p.paymentId, r);
  }
  return out;
}
