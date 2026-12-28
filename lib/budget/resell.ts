// The "Reselling this month" memo, read from the books. Never added to any budget total.
import { pnlByMonth } from '../books/reports.ts';
import { monthOf } from '../books/dates.ts';
import type { LedgerLineRow } from '../books/types.ts';

export function resellMemo(lines: LedgerLineRow[], month: string): { profitCents: number; drawsCents: number; contributionsCents: number; byBusiness: { business: string; profitCents: number }[] } {
  const inMonth = lines.filter(l => monthOf(l.date) === month);
  const sum = (key: string) => inMonth.filter(l => l.systemKey === key).reduce((a, l) => a + l.amountCents, 0);
  const byBusiness = pnlByMonth(inMonth).map(r => ({ business: r.business as string, profitCents: r.netCents }));
  return { profitCents: byBusiness.reduce((a, b) => a + b.profitCents, 0), drawsCents: sum('owner_draws'), contributionsCents: 0 - sum('owner_contributions'), byBusiness };
}
