// What an order's bank links mean, shared by the order page and the bank page. No database here (client components use it).

/** Link kinds whose refId is an order id. A personal link's refId is its blocked order (0 for a plain personal charge). */
export const ORDER_LINK_KINDS = ['order_charge', 'cashback', 'payout', 'payout_shortfall', 'payout_bonus', 'personal', 'darkbloom_cost', 'order_cancel_refund', 'darkbloom_cost_refund'];

/** Words for a link kind, as the bank page shows them. */
export const LINK_LABEL: Record<string, string> = {
  order_charge: 'order', order_refund: 'refund of return', order_cancel_refund: 'refund of cancelled order', darkbloom_cost_refund: 'refund of Darkbloom cost', transfer: 'transfer with', card_payment: 'card payment to', reversal_pair: 'charge and refund with',
  personal: 'personal', ignore: 'ignored', cashback: 'cashback for order', darkbloom: 'Darkbloom payout (link only)', darkbloom_topup: 'Darkbloom top-up (link only)', darkbloom_cost: 'Darkbloom cost', utility: 'Utility payment',
  interest: 'interest earned', cash_back: 'cash back (no order)', cost: 'cost entry', commission: 'commission paid',
  payout: 'payout of order', payout_shortfall: 'shortfall of order', payout_bonus: 'pre-scan bonus on order',
};

/** The orders a row's suggestion or links name (positive ids, no repeats). */
export function orderIdsOf(sg: unknown, links: { kind: string; refId: number }[]): number[] {
  const ids: unknown[] = [];
  const g = sg as Record<string, unknown> | null;
  if ((g?.kind === 'order' || g?.kind === 'personal_order' || g?.kind === 'darkbloom_cost') && Array.isArray(g.orderIds)) ids.push(...g.orderIds);
  if (g?.kind === 'cancel_refund' && Array.isArray(g.orders)) for (const o of g.orders as { orderId?: unknown }[]) ids.push(o?.orderId);
  if (g?.kind === 'split' || g?.kind === 'receipt_split') ids.push(g.orderId);
  if (g?.kind === 'named_order') ids.push(g.orderId, g.fitOrderId);
  if (g?.kind === 'refund' && Array.isArray(g.returns)) for (const r of g.returns as { orderId?: unknown }[]) ids.push(r?.orderId);
  if (g?.kind === 'cashback' && Array.isArray(g.options)) for (const o of g.options as { units?: { orderId?: unknown }[] }[]) for (const u of o?.units ?? []) ids.push(u?.orderId);
  if (g?.kind === 'deposit' && Array.isArray(g.options)) for (const o of g.options as { parts?: { orderId?: unknown }[] }[]) for (const p of o?.parts ?? []) ids.push(p?.orderId);
  for (const l of links) if (ORDER_LINK_KINDS.includes(l.kind)) ids.push(l.refId);
  return [...new Set(ids.filter((x): x is number => typeof x === 'number' && x > 0))];
}

/** What a link to this order means for it: money out for the order, money back, or the sale's money in. */
export function linkSide(kind: string): 'charged' | 'refunded' | 'paid' | 'cashback' | null {
  if (kind === 'order_charge' || kind === 'personal' || kind === 'darkbloom_cost') return 'charged';
  if (kind === 'order_refund' || kind === 'order_cancel_refund' || kind === 'darkbloom_cost_refund') return 'refunded';
  if (kind === 'payout' || kind === 'payout_bonus') return 'paid';
  if (kind === 'cashback') return 'cashback';
  return null; // a shortfall is what a payout fell short by, not money that moved
}

export type HistoryLink = { kind: string; label: string; cents: number; note: string | null; by: string | null; returnId: number | null };
export type HistoryRow = { txnId: number; postedDate: string; account: string; description: string; txnCents: number; pending: boolean; links: HistoryLink[]; /** the whole row is this order's charge, so it can be undone here */ undoable: boolean };
export type SuggestedRow = { txnId: number; postedDate: string; account: string; description: string; txnCents: number; pending: boolean; kind: string };
export type OrderBankHistory = { linked: HistoryRow[]; suggested: SuggestedRow[]; /** open charges near the order, the closest amount first */ candidates: Omit<SuggestedRow, 'kind'>[]; totals: Record<'charged' | 'refunded' | 'paid' | 'cashback', number> };

/** Sums of the links by what they mean for the order, in cents. */
export function historyTotals(rows: HistoryRow[]): OrderBankHistory['totals'] {
  const t = { charged: 0, refunded: 0, paid: 0, cashback: 0 };
  for (const r of rows) for (const l of r.links) { const s = linkSide(l.kind); if (s) t[s] += l.cents; }
  return t;
}
