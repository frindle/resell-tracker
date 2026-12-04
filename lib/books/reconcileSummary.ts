// One readable line for the Books "Reconcile now" result (the API returns
// { orders, costs, bank } each { posted, reversed, errors }).
type Part = { posted?: number; reversed?: number; errors?: string[] };
export type ReconcileSummaryInput = { orders?: Part; costs?: Part; bank?: Part };

export function formatReconcileSummary(r: ReconcileSummaryInput, goLive?: string | null): string {
  const o = r.orders ?? {}, c = r.costs ?? {}, b = r.bank ?? {};
  const posted = [o.posted ?? 0, c.posted ?? 0, b.posted ?? 0];
  const reversed = posted && (o.reversed ?? 0) + (c.reversed ?? 0) + (b.reversed ?? 0);
  const errors = [...(o.errors ?? []), ...(c.errors ?? []), ...(b.errors ?? [])];
  if (posted.every(n => n === 0) && reversed === 0 && errors.length === 0) {
    return goLive ? `Nothing to post yet: books start ${goLive}` : 'Nothing to post: books are up to date';
  }
  let line = `Posted ${posted[0]} orders, ${posted[1]} costs, ${posted[2]} bank rows · reversed ${reversed}`;
  if (errors.length) line += ` · ${errors.length} error${errors.length === 1 ? '' : 's'}: ${errors[0]}`;
  return line;
}
