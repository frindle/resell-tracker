// Pure: what is left on the ledger when lines are added up, per day. "Start clean" is done only when nothing is left on any day.
import type { LedgerLineRow, LineInput } from '../types.ts';

/** Lines that would bring every account (per order, machine, business and memo tag) to zero on every single day. Empty = nothing is left. */
export function residueByDay(lines: readonly LedgerLineRow[]): Map<string, LineInput[]> {
  const days = new Map<string, Map<string, LineInput>>();
  for (const l of lines) {
    const day = days.get(l.date) ?? days.set(l.date, new Map()).get(l.date)!;
    const k = JSON.stringify([l.accountId, l.orderId, l.machineId, l.business, l.memo]);
    const r = day.get(k) ?? day.set(k, { account: l.accountId, amountCents: 0, orderId: l.orderId, machineId: l.machineId, business: l.business, memo: l.memo }).get(k)!;
    r.amountCents -= l.amountCents;
  }
  const out = new Map<string, LineInput[]>();
  for (const [d, m] of [...days].sort((a, b) => a[0].localeCompare(b[0]))) {
    const left = [...m.values()].filter(l => l.amountCents !== 0);
    if (left.length) out.set(d, left);
  }
  return out;
}
