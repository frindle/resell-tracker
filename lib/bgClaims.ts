// Pure matcher for BuyingGroup claim payments: a claim reimbursement the group paid for a package it lost. No I/O, unit tested.
// The sync (lib/bgClaimsRun.ts) feeds it the group's payment rows and the user's orders. It never writes; it only decides.
//
//   exact      the payment names a claim id or a tracking number an order carries (its claim row, found by payment id, names the
//              order's tracking number or group order id), or a receipt that resolves to one order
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
  /** What the group's claim record names (see parseClaim); fed in by the sync after fetching the claim. */
  claim?: ClaimInfo | null;
};

/** What one row of the group's claims list names: the claim, its payment, the order's tracking number(s) and the group's order id. */
export type ClaimInfo = { claimId: string | null; paymentId: string | null; trackingNumbers: string[]; orderRef: string | null };
export type ClaimRow = Record<string, unknown>;

export type ClaimOrder = {
  id: number;
  bgClaimId: string | null;
  trackingNumbers: string | null; // comma-separated
  groupRef?: string | null;       // the group's order reference, when the tracker stores one (groupReferenceId)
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
  via: 'claim-id' | 'tracking' | 'order-ref' | 'receipt' | 'amount' | null;
  claimId: string | null;
  candidates: number[];
};

/** Shortest normalised receipt token the receipt tier accepts. */
export const RECEIPT_MIN = 8;
export const SUGGEST_WINDOW_DAYS = 30;
const DAY_MS = 86_400_000;

export const norm = (s: string) => s.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');

/** Every string/number leaf of a payment row with its key path, so no field name has to be known in advance. */
function leaves(v: unknown, key = '', out: { key: string; value: string }[] = [], depth = 0): { key: string; value: string }[] {
  if (depth > 4 || v == null) return out;
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out.push({ key, value: String(v) });
  else if (Array.isArray(v)) for (const x of v) leaves(x, key, out, depth + 1);
  else if (typeof v === 'object') for (const [k, x] of Object.entries(v as Record<string, unknown>)) leaves(x, key ? `${key}.${k}` : k, out, depth + 1);
  return out;
}

/** A claim payment is one BG marks as a claim, or one no receipt credit explains. A normal payout is never a candidate. */
export function isClaimCandidate(p: ClaimPayment): boolean {
  const purchase = leaves(p.raw).some(l => lastKey(l.key) === 'reason' && /purchase/i.test(l.value));
  return isClaimNamed(p) || (p.unassigned === true && !purchase);
}

const lastKey = (key: string) => (key.split('.').pop() ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
const MONEY_RE = /^\$?\s*\d+(,\d{3})*\.\d{1,2}$/;
const DATE_RE = /^(\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4})([ T].*)?$/;

const MONTH = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?';
/** Shapes that carry digits but are not ids: ZIP+4, a year, a time, a phone number written with separators, a written-out date. */
const NOT_ID_RE = [
  /^\d{5}-\d{4}$/,
  /^(19|20)\d{2}$/,
  /^\d{1,2}:\d{2}(:\d{2})?(\.\d+)?\s*([ap]\.?m\.?)?(\s*(z|utc|[+-]\d{2}:?\d{2}))?$/i,
  /^\+?1?[\s.-]?\(\d{3}\)[\s.-]?\d{3}[\s.-]?\d{4}$/,
  /^\+?1?[\s.-]?\d{3}[\s.-]\d{3}[\s.-]\d{4}$/,
  /^\+\d{1,3}[\s.-]?\d{3}[\s.-]?\d{3}[\s.-]?\d{4}$/,
  new RegExp(`^${MONTH}\\s+\\d{1,2}(st|nd|rd|th)?,?\\s+\\d{4}$`, 'i'),
  new RegExp(`^\\d{1,2}(st|nd|rd|th)?\\s+${MONTH},?\\s+\\d{4}$`, 'i'),
];

/** An id-shaped value: a string or number with a digit, 4-40 characters once normalised, and neither a money amount nor a date. */
export function isIdShaped(v: unknown): boolean {
  if (typeof v !== 'string' && typeof v !== 'number') return false;
  const s = String(v).trim();
  const n = norm(s);
  if (n.length < 4 || n.length > 40 || !/\d/.test(n)) return false;
  return !MONEY_RE.test(s) && !DATE_RE.test(s) && !NOT_ID_RE.some(re => re.test(s));
}

/** Text that names a claim: the word "claim" (not "unclaimed"), not negated by no / not / non- / un- earlier in the same short phrase. */
export function namesClaim(text: string): boolean {
  const re = /\bclaims?\b/gi;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const phrase = text.slice(Math.max(0, m.index - 30), m.index).split(/[.;,:()\n]/).pop() ?? '';
    if (!/(\b(no|not|never|without)\b|\b(non|un)-?)(\W+\w+){0,2}\W*$/i.test(phrase)) return true;
  }
  return false;
}

/** BG itself marked the payment as a claim: a truthy is_claim, a type/category/kind/reason naming a claim, or a claim id. */
export function isClaimNamed(p: ClaimPayment): boolean {
  if (namesClaim(p.type ?? '')) return true;
  for (const l of leaves(p.raw)) {
    const k = lastKey(l.key);
    if (k === 'isclaim' && ['true', '1', 'yes'].includes(l.value.trim().toLowerCase())) return true;
    if (/(type|category|kind|reason)$/.test(k) && namesClaim(l.value)) return true;
  }
  return claimIdOf(p) != null;
}

const CL_RE = /\bCL-[A-Za-z0-9-]{4,}\b/i;
const ID_KEYS = new Set(['claimid', 'claimnumber', 'claimno']);
const isIdKey = (key: string) => ID_KEYS.has(lastKey(key)) || /(^|\.)claim\.id$/i.test(key);

/**
 * The claim id a payment names, id-shaped only (isIdShaped). Preference: a claim-id-named field (claim_id, claimId, claim_number,
 * claim_no, id inside a claim object), then a CL-... id inside a note/memo/description value, then a CL-... id inside any other value.
 */
export function claimIdOf(p: ClaimPayment): string | null {
  const ls = leaves(p.raw);
  for (const l of ls) if (isIdKey(l.key) && isIdShaped(l.value)) return l.value.trim();
  const inText = (l: { value: string }) => { const m = CL_RE.exec(l.value)?.[0].toUpperCase() ?? null; return m && isIdShaped(m) ? m : null; };
  for (const l of ls.filter(x => /(note|memo|description)/i.test(x.key))) { const id = inText(l); if (id) return id; }
  for (const l of ls) { const id = inText(l); if (id) return id; }
  return null;
}

const str = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '');

/** The rows of a /claim/get_claims reply. Anything but status SUCCESS with a data array is no rows. */
export function parseClaimRows(resp: unknown): ClaimRow[] {
  if (resp == null || typeof resp !== 'object') return [];
  const r = resp as { status?: unknown; payload?: { data?: unknown } };
  if (r.status !== 'SUCCESS') return [];
  const rows = r.payload?.data;
  return Array.isArray(rows) ? rows.filter((x): x is ClaimRow => x != null && typeof x === 'object') : [];
}

/** What one claim row names. Null when it names no tracking number and no order id. */
export function parseClaim(row: unknown): ClaimInfo | null {
  if (row == null || typeof row !== 'object') return null;
  const r = row as ClaimRow;
  const order = (r.order != null && typeof r.order === 'object' ? r.order : {}) as Record<string, unknown>;
  const nums = str(order.tracking_id).split(/[,;|]+/).map(t => t.trim()).filter(t => norm(t).length >= 8);
  const orderRef = str(order.order_id) || null;
  const claimId = isIdShaped(r.claim_id) ? str(r.claim_id) : null;
  const paymentId = str(r.payment_id) || null;
  return nums.length || orderRef || claimId || paymentId ? { claimId, paymentId, trackingNumbers: nums, orderRef } : null;
}

/**
 * The claim row for a payment: the row whose payment_id is the payment's id; failing that, when the list was filtered by this
 * payment's claim id, the one row of that claim.
 */
export function pickClaimRow(paymentId: string, rows: ClaimRow[], filteredClaimId: string | null): ClaimRow | null {
  const byPay = rows.filter(r => str(r.payment_id) !== '' && norm(str(r.payment_id)) === norm(paymentId));
  if (byPay.length === 1) return byPay[0];
  if (byPay.length > 1 || !filteredClaimId) return null;
  const byId = rows.filter(r => norm(str(r.claim_id)) === norm(filteredClaimId) && str(r.payment_id) === '');
  return byId.length === 1 ? byId[0] : null;
}

export const MAX_CLAIM_FETCHES = 25;
/** Cache key of the one unfiltered page. */
export const UNFILTERED = '';

/**
 * Fetch the claims list once per distinct claim id (null = the unfiltered page), cached for the run, at most `cap` calls. A failed
 * or SUCCESS-less call is skipped (a failure is reported through onError); this never throws. Returns key -> rows.
 */
export async function fetchClaimRows(
  claimIds: (string | null)[], fetchList: (claimId: string | null) => Promise<unknown>, onError: () => void = () => {}, cap = MAX_CLAIM_FETCHES,
): Promise<Map<string, ClaimRow[]>> {
  const out = new Map<string, ClaimRow[]>();
  const tried = new Set<string>();
  let calls = 0;
  for (const id of claimIds) {
    const key = id ?? UNFILTERED;
    if (tried.has(key)) continue;
    tried.add(key);
    if (calls >= cap) break;
    calls++;
    try { out.set(key, parseClaimRows(await fetchList(id))); } catch { onError(); }
  }
  return out;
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
  const claimId = p.claim?.claimId ?? claimIdOf(p);
  // Amount-only suggestions skip orders that already hold a claim payment; the exact tiers do not (one order can have several lost packages).
  const open = orders.filter(o => !o.claimPaid);
  const idText = claimIdOf(p);
  const values = [...leaves(p.raw).flatMap(l => l.value.split(/[\s,;|]+/)), ...(p.claim?.trackingNumbers ?? []), ...(p.claim?.claimId ? [p.claim.claimId] : []), ...(idText ? [idText] : [])].map(norm).filter(Boolean);

  // (a) exact. Claim ids first, then tracking numbers (8+ characters, so a short value never collides), then a receipt.
  // Claim ids compare only against the payment's explicit claim id, never against its amount, dates or other tokens.
  const ownIds = [p.claim?.claimId, idText].filter((x): x is string => !!x).map(norm).filter(Boolean);
  const byClaim = new Set<number>();
  for (const o of orders) if (o.bgClaimId && norm(o.bgClaimId).length >= 4 && ownIds.includes(norm(o.bgClaimId))) byClaim.add(o.id);
  const byTrack = new Set<number>();
  for (const o of orders) {
    const nums = (o.trackingNumbers ?? '').split(',').map(norm).filter(n => n.length >= 8);
    if (nums.some(n => values.includes(n))) byTrack.add(o.id);
  }
  const ref = norm(p.claim?.orderRef ?? '');
  const byRef = new Set<number>();
  if (ref.length >= 4) for (const o of orders) if (o.groupRef && norm(o.groupRef) === ref) byRef.add(o.id);
  const byReceipt = new Set<number>();
  for (const [rid, oid] of receiptOrderIds) if (norm(rid).length >= RECEIPT_MIN && values.includes(norm(rid)) && orders.some(o => o.id === oid)) byReceipt.add(oid);
  // A payment that is a candidate only because the ledger could not explain it gets the amount-only suggestion, never an auto-link.
  const exactTiers = isClaimNamed(p) ? ([['claim-id', byClaim], ['tracking', byTrack], ['order-ref', byRef], ['receipt', byReceipt]] as const) : [];
  for (const [via, ids] of exactTiers) {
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
 * Match every claim payment against the orders. An order an earlier exact match took in this pass is dropped from the later
 * amount-only suggestions (it now holds a claim), but later exact matches may still add to it (several lost packages on one order);
 * and an amount tie between payments stays ambiguous (each sees both orders).
 */
export function matchAll(payments: ClaimPayment[], orders: ClaimOrder[], receiptOrderIds: Map<string, number> = new Map()): Map<string, ClaimResult> {
  const out = new Map<string, ClaimResult>();
  const taken = new Set<number>();
  const sorted = [...payments].sort((a, b) => a.paymentId.localeCompare(b.paymentId));
  for (const p of sorted) {
    const r = matchClaim(p, orders.map(o => (taken.has(o.id) && !o.claimPaid ? { ...o, claimPaid: true } : o)), receiptOrderIds);
    if (r.status === 'matched' && r.orderId != null) taken.add(r.orderId);
    out.set(p.paymentId, r);
  }
  return out;
}
