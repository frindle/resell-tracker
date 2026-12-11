// One readable line for the Books "Reconcile now" result (the API returns
// { orders, costs, bank } each { posted, reversed, errors }).
type Part = { posted?: number; reversed?: number; errors?: string[]; postedKeys?: string[] };
export type ReconcileSummaryInput = { orders?: Part; costs?: Part; commissions?: Part; bank?: Part };

/** Distinct orders behind order:N:<event> entry keys. */
export function distinctOrders(keys: string[]): number {
  return new Set(keys.map(k => /^order:(\d+):/.exec(k)?.[1] ?? k)).size;
}

/** goLive/today are YYYY-MM-DD; the go-live message shows only while books have not started yet. */
export function formatReconcileSummary(r: ReconcileSummaryInput, goLive?: string | null, today?: string): string {
  // Commission entries count with the costs: both are expenses entered by hand.
  const o = r.orders ?? {}, k = r.commissions ?? {}, b = r.bank ?? {};
  const c = { posted: (r.costs?.posted ?? 0) + (k.posted ?? 0), reversed: (r.costs?.reversed ?? 0) + (k.reversed ?? 0), errors: [...(r.costs?.errors ?? []), ...(k.errors ?? [])] };
  const posted = [o.posted ?? 0, c.posted ?? 0, b.posted ?? 0];
  const reversed = (o.reversed ?? 0) + (c.reversed ?? 0) + (b.reversed ?? 0);
  const errors = [...(o.errors ?? []), ...(c.errors ?? []), ...(b.errors ?? [])];
  if (posted.every(n => n === 0) && reversed === 0 && errors.length === 0) {
    return goLive && today && goLive > today ? `Nothing to post yet: books start ${goLive}` : 'Nothing to post: books are up to date';
  }
  // Entries are not orders: one order can post purchase, sale and paid entries.
  const orderCount = o.postedKeys ? distinctOrders(o.postedKeys) : posted[0];
  const orderPart = `${orderCount} order${orderCount === 1 ? '' : 's'}${posted[0] !== orderCount ? ` (${posted[0]} entries)` : ''}`;
  let line = `Posted ${orderPart}, ${posted[1]} costs, ${posted[2]} bank rows · reversed ${reversed}`;
  if (errors.length) line += ` · ${errors.length} error${errors.length === 1 ? '' : 's'}: ${errors[0]}`;
  return line;
}
