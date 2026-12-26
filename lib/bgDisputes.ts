// BuyingGroup price disputes, read only: which order has one and what its status is. Nothing here files, edits or voids one.
// Pure. lib/bgDisputesRun.ts stores them.

import type { MoneyItem } from './moneyMissing.ts';

export type BgDispute = { id: string; receiptId: string; status: string };
/** `told`: the last status the user was alerted to (or the first one seen). */
export type StoredDispute = { orderId: number | null; status: string; told: string };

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
    return typeof id === 'string' && typeof receiptId === 'string' && typeof status === 'string' ? [{ id, receiptId, status: status.toLowerCase().replace(/_/g, ' ') }] : [];
  });
  return { disputes, rows: list.length };
}

/** The new stored set, and the disputes whose status changed since the user was last told. The first sight of one is not a change. */
export function mergeDisputes(stored: Record<string, StoredDispute>, seen: BgDispute[], orderOf: ReadonlyMap<string, number>) {
  const next = { ...stored };
  for (const d of seen) next[d.id] = { orderId: orderOf.get(d.receiptId) ?? stored[d.id]?.orderId ?? null, status: d.status, told: stored[d.id]?.told ?? d.status };
  return { next, changed: Object.keys(next).filter(id => next[id].told !== next[id].status) };
}

/** Adds the dispute to what the group still owes for the order. With one filed, the day to file by no longer matters. */
// shortcut: a shortfall over several orders is listed under its first one, so a dispute on another is not shown; add the ids to MoneyItem if it comes up.
export function withDisputes(items: MoneyItem[], stored: Record<string, StoredDispute>): MoneyItem[] {
  const byOrder = new Map(Object.values(stored).filter(d => d.orderId != null).map(d => [d.orderId, d.status]));
  return items.map(i => {
    const status = i.reason === 'short_paid' ? byOrder.get(i.orderId) : undefined;
    return status ? { ...i, deadline: null, detail: `${i.detail} Dispute on BuyingGroup: ${status}.` } : i;
  });
}
