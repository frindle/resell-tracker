// What a bank account is called in the lists. A bank's own names say little ("Account (1200)", "Atmos Rewards Summit
// Visa Infinite- 3069 (3069)"), so an account linked to a card shows that card's name and the account's last four.
// Derived on read, never stored: SimpleFIN rewrites the bank's name on every sync. Pure, no I/O.

export type LabelAccount = { name: string; last4: string | null; creditCardId?: number | null };
export type LabelCard = { id: number; name: string; last4: string | null };

export function accountLabel(a: LabelAccount, card?: LabelCard | null): string {
  const n = card?.name?.trim();
  if (!n) return a.name;
  const l4 = a.last4 ?? card!.last4;
  return l4 ? `${n} (${l4})` : n;
}

/** accountLabel with the user's cards looked up by id. */
export function labeller(cards: LabelCard[]): (a: LabelAccount) => string {
  const byId = new Map(cards.map(c => [c.id, c]));
  return a => accountLabel(a, a.creditCardId != null ? byId.get(a.creditCardId) : null);
}
