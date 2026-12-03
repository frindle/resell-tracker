// Interest earned on a mapped account: which ledger account it credits (by the bank account's business) and which open
// credits link themselves as interest. Pure, so the matcher, the poster and the tests agree.

export type InterestBusiness = 'resell' | 'darkbloom' | 'shared';

/** Systemkey of the interest income account for a business; anything unknown (or null) falls back to the shared one. */
export function interestAccountKey(business: string | null | undefined): string {
  return business === 'resell' ? 'interest_resell' : business === 'darkbloom' ? 'interest_darkbloom' : 'interest_income';
}

export function interestBusiness(business: string | null | undefined): InterestBusiness {
  return business === 'resell' || business === 'darkbloom' ? business : 'shared';
}

export const INTEREST_TEXT = /\b(interest|dividend|int pymt|int pd)\b/i;

export type InterestTxn = { id: number; accountId: number; amountCents: number; description: string };

/**
 * Open credits that should link as interest: a credit on a mapped account whose text says interest, not already ruled, not
 * undone (noRule), and on an account where the user has never linked an interest-text credit as something else.
 */
export function interestAutoPicks(
  txns: InterestTxn[],
  o: { mappedIds: Set<number>; skip: Set<number>; declinedAccountIds: Set<number> },
): number[] {
  return txns
    .filter(t => t.amountCents > 0 && o.mappedIds.has(t.accountId) && !o.skip.has(t.id) && !o.declinedAccountIds.has(t.accountId) && INTEREST_TEXT.test(t.description))
    .map(t => t.id);
}

/**
 * Bank accounts whose credits can be interest income: mapped to an asset ledger account, with no card link and no last 4 that
 * belongs to a card. A card or a loan (a liability account) takes credits that reverse its own interest charge or pay it down.
 */
export function interestAccountIds(
  accts: { id: number; last4: string | null; creditCardId: number | null; ledgerAccountId: number | null }[],
  cardLast4: Set<string>,
  assetLedgerIds: Set<number>,
): Set<number> {
  return new Set(accts
    .filter(a => a.ledgerAccountId != null && assetLedgerIds.has(a.ledgerAccountId) && a.creditCardId == null && !(a.last4 && cardLast4.has(a.last4)))
    .map(a => a.id));
}
