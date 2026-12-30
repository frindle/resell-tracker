// BuyingGroup price disputes, read only: which order has one and what its status is. Nothing here files, edits or voids one.
// Pure. lib/bgDisputesRun.ts stores them.

import type { MoneyItem } from './moneyMissing.ts';
import { dayOf } from './groupPaymentDay.ts';

/** What a reply row carries besides ids and status: dates by key, amounts in cents by key, one short text. Field names are not documented, so keys are kept as sent. */
export type DisputeFacts = { dates?: Record<string, string>; amounts?: Record<string, number>; note?: string };
export type BgDispute = { id: string; receiptId: string; status: string; facts?: DisputeFacts };
/** `told`: the last status the user was alerted to (or the first one seen). firstSeen / statusAt: the day we first saw it / last saw its status change (older rows have none). */
export type StoredDispute = { orderId: number | null; status: string; told: string; firstSeen?: string; statusAt?: string } & DisputeFacts;

const DATE_KEY = /(date|_at$|created|opened|requested|resolved|approved|updated|paid)/i;
const MONEY_KEY = /(amount|price|total|value|payout|refund|credit)/i;
const TEXT_KEY = /(reason|note|comment|decision|message|resolution|description)/i;
const SKIP_KEY = /(^|_)(id|status)$|name|track|address|email|phone|zip/i;
// Text that may carry an email, a phone number, a tracking-like token or a street address is dropped whole.
const PRIVATE_TEXT = /@|\d{7,}|\b(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{10,}\b|\d+\s+\w+\s+(st|street|ave|avenue|rd|road|blvd|dr|drive|ln|lane)\b/i;

/** The kept scalar fields of one reply row: date-like keys that parse as a date, money-like keys that parse as a number, one short text. */
export function disputeFacts(row: unknown): DisputeFacts {
  const f: DisputeFacts = {};
  for (const [k, v] of entries(row).slice(0, 80)) {
    if (!/^[a-z_]+$/i.test(k) || SKIP_KEY.test(k)) continue;
    if (DATE_KEY.test(k) && typeof v === 'string' && dayOf(v)) (f.dates ??= {})[k] = dayOf(v)!;
    else if (MONEY_KEY.test(k) && (typeof v === 'number' || (typeof v === 'string' && /^\$?-?\d[\d,]*(\.\d+)?$/.test(v.trim())))) {
      const c = Math.round(Number(typeof v === 'number' ? v : v.replace(/[$,]/g, '')) * 100);
      if (Number.isFinite(c)) (f.amounts ??= {})[k] = c;
    } else if (TEXT_KEY.test(k) && typeof v === 'string' && !f.note) {
      const t = v.trim().slice(0, 200);
      if (t && !PRIVATE_TEXT.test(t)) f.note = t;
    }
  }
  return f;
}

/** Every field name of the reply rows, sorted, for the log (names only, never values). */
export function fieldNames(raw: unknown): string {
  const reply = (raw ?? {}) as Record<string, unknown>;
  const body = { ...reply, ...(reply.payload as object | undefined) } as Record<string, unknown>;
  const list = Array.isArray(raw) ? raw : body.disputes ?? Object.values(body).find(Array.isArray);
  return [...new Set((Array.isArray(list) ? list : []).slice(0, 50).flatMap(r => entries(r).map(([k]) => k)).filter(k => /^[a-z_]+$/i.test(k)))].sort().join(',');
}

const money = (c: number) => `$${(c / 100).toFixed(2)}`;
const pick = <T,>(o: Record<string, T> | undefined, re: RegExp) => Object.entries(o ?? {}).find(([k]) => re.test(k))?.[1];

/** The orders BuyingGroup accepted a price dispute on. */
export const acceptedOrderIds = (stored: Record<string, StoredDispute>): Set<number> =>
  new Set(Object.values(stored).flatMap(d => (d.status === 'accepted' && d.orderId != null ? [d.orderId] : [])));

/** One honest line from what is known: "requested, opened 2027-01-05, asked $4.00" / "accepted, changed 2027-01-09, corrected to $2.00". */
export function disputeLine(d: StoredDispute): string {
  const parts = [d.status];
  const opened = pick(d.dates, /creat|open|request|submit|^date/i);
  if (opened) parts.push(`opened ${opened}`); else if (d.firstSeen) parts.push(`first seen ${d.firstSeen}`);
  if (d.status !== 'requested') { const at = pick(d.dates, /resolv|approv|decid|accept/i); if (at) parts.push(`${d.status} ${at}`); else if (d.statusAt && d.statusAt !== d.firstSeen) parts.push(`changed ${d.statusAt}`); }
  const asked = pick(d.amounts, /request|ask|expect|should|dispute/i);
  if (asked) parts.push(`asked ${money(asked)}`);
  const fixed = d.status === 'accepted' ? pick(d.amounts, /approv|accept|correct|adjust|new|refund|credit|payout|resolv/i) : undefined;
  if (fixed) parts.push(`corrected to ${money(fixed)}`);
  if (d.note) parts.push(`note: ${d.note}`);
  return `Dispute: ${parts.join(', ')}.`;
}

const entries = (v: unknown): [string, unknown][] =>
  v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => (x && typeof x === 'object' ? entries(x) : [[k, x] as [string, unknown]])) : [];

/** Field names, plus the masked value of id and status fields: enough to fix the parser from the log, with no order or item in it. */
export const replyShape = (v: unknown) => entries(v).filter(([k]) => /^[a-z_]+$/i.test(k)).slice(0, 60)
  .map(([k, x]) => (/(^|_)(id|status)$/i.test(k) ? `${k}=${String(x).replace(/\d/g, '9').slice(0, 12)}` : k)).join(',');

/** The reply's field names are not documented, so ids are found by their shape (DS-…, R-…). A row missing any of the three is left out. */
export function parseBgDisputes(raw: unknown): { disputes: BgDispute[]; rows: number } {
  const reply = (raw ?? {}) as Record<string, unknown>;
  const body = { ...reply, ...(reply.payload as object | undefined) } as Record<string, unknown>; // BG wraps most lists in payload
  const list = Array.isArray(raw) ? raw : body.disputes ?? Object.values(body).find(Array.isArray);
  if (!Array.isArray(list)) throw new Error(`unexpected dispute list: ${replyShape(raw)}`);
  const disputes = list.flatMap(row => {
    const all = [...Object.entries(row ?? {}), ...entries(row)]; // the row's own fields before nested ones
    const statuses = all.filter(([k, v]) => /status/i.test(k) && typeof v === 'string' && v);
    const id = all.find(([, v]) => typeof v === 'string' && /^DS-\w+$/i.test(v))?.[1];
    const receiptId = all.find(([, v]) => typeof v === 'string' && /^R-\w+$/i.test(v))?.[1];
    const status = (statuses.find(([k]) => k === 'status') ?? statuses[0])?.[1];
    if (typeof id !== 'string' || typeof receiptId !== 'string' || typeof status !== 'string') return [];
    const facts = disputeFacts(row);
    return [{ id, receiptId, status: status.toLowerCase().replace(/_/g, ' '), ...(Object.keys(facts).length ? { facts } : {}) }];
  });
  return { disputes, rows: list.length };
}

/** The new stored set, and the disputes whose status changed since the user was last told. The first sight of one is not a change. */
export function mergeDisputes(stored: Record<string, StoredDispute>, seen: BgDispute[], orderOf: ReadonlyMap<string, number>, today = new Date().toISOString().slice(0, 10)) {
  const next = { ...stored };
  for (const d of seen) {
    const old = stored[d.id];
    next[d.id] = { orderId: orderOf.get(d.receiptId) ?? old?.orderId ?? null, status: d.status, told: old?.told ?? d.status, firstSeen: old?.firstSeen ?? today, statusAt: old && old.status === d.status ? old.statusAt ?? today : today, ...(d.facts ?? {}) };
  }
  return { next, changed: Object.keys(next).filter(id => next[id].told !== next[id].status) };
}

/** The group accepted a price dispute after it had paid the order, so the paid mark is from the old price: the rest is still owed. */
export const openAfterDispute = (o: { id: number; bgExpectedPayout: number | null; bgPaidAmount: number | null }, accepted: ReadonlySet<number>): boolean =>
  accepted.has(o.id) && (o.bgPaidAmount ?? 0) < (o.bgExpectedPayout ?? 0) - 0.01;

/** Adds the dispute to what the group still owes for the order. With one filed, the day to file by no longer matters. */
// shortcut: a shortfall over several orders is listed under its first one, so a dispute on another is not shown; add the ids to MoneyItem if it comes up.
export function withDisputes(items: MoneyItem[], stored: Record<string, StoredDispute>): MoneyItem[] {
  const byOrder = new Map(Object.values(stored).filter(d => d.orderId != null).map(d => [d.orderId, d]));
  return items.map(i => {
    const d = i.reason === 'short_paid' ? byOrder.get(i.orderId) : undefined;
    return d ? { ...i, deadline: null, detail: `${i.detail}\n${disputeLine(d)}` } : i;
  });
}
