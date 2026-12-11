// Utility bills (the Darkbloom machines' electricity is owed to the utility, not the owner): the tally credits metered power to
// Utilities payable; a debit naming the payee (books setting accounting.utilityPayee) clears it. Pure, so the matcher, the Bloom
// page and the tests agree.

export const UTILITY_PAYEE_KEY = 'accounting.utilityPayee';
export const UTILITY_KIND = 'utility';

export type UtilityTxn = { id: number; accountId: number; amountCents: number; description: string };

/** Open debits on a mapped account whose text contains the payee (case-insensitive, whole phrase). An empty payee matches nothing. */
export function utilityAutoPicks(txns: UtilityTxn[], o: { payee: string | null | undefined; mappedIds: Set<number>; skip: Set<number> }): number[] {
  const p = (o.payee ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (p.length < 3) return [];
  return txns
    .filter(t => t.amountCents < 0 && o.mappedIds.has(t.accountId) && !o.skip.has(t.id) && t.description.toLowerCase().replace(/\s+/g, ' ').includes(p))
    .map(t => t.id);
}

export type PowerMonth = { month: string; owedCents: number; paidCents: number; balanceCents: number };

/** One line per month, oldest first: power owed, paid, and the running balance (owed minus paid, carried forward). */
export function powerBalance(owed: Map<string, number>, paid: Map<string, number>): PowerMonth[] {
  let bal = 0;
  return [...new Set([...owed.keys(), ...paid.keys()])].sort().map(month => {
    const o = owed.get(month) ?? 0, p = paid.get(month) ?? 0;
    bal += o - p;
    return { month, owedCents: o, paidCents: p, balanceCents: bal };
  });
}
