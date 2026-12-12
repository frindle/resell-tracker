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

/**
 * An interest POSTING, not the word "interest": a whole phrase at word boundaries ("INTEREST PAID", "Interest Earned", "INT PD").
 * "Interest" alone, or inside a longer name ("HIGH INTEREST SAVINGS"), does not qualify. Dividends are not interest (Schedule B
 * Part II, not Part I): they never qualify. "Interest charge" is a cost: a credit with it (a reversal) is never income.
 */
export const INTEREST_TEXT = /\b(interest\s+(paid|earned|credit(ed)?|payment|pymt|pmt)|(paid|earned|credit)\s+interest|int\s+(paid|pd|pymt|pmt|earned|credit))\b/i;

/** Wording of a move between accounts: such a row is never interest, whatever else its text says. */
export const TRANSFER_TEXT = /\b(transfers?|xfers?|trnsfr|trf|zelle|ach\s+(pull|push|credit|debit)|wire|sweep|from|to)\b|(?:\bacct|\baccount|ending|\bx+|\*+|#)\s*\d{3,}/i;

const isWordChar = (c: string | undefined) => c != null && /[a-z0-9_]/.test(c);

/** `name` (lowercase) occurs in `text` (lowercase) as a whole word: no letter, digit or _ right before or after it. */
export function containsWord(text: string, name: string): boolean {
  for (let i = text.indexOf(name); i !== -1; i = text.indexOf(name, i + 1)) {
    if (!isWordChar(text[i - 1]) && !isWordChar(text[i + name.length])) return true;
  }
  return false;
}

/** A row names another of the user's accounts (by name or last 4): an internal move, not income. */
export function namesOtherAccount(description: string, accountId: number, accounts: { id: number; name?: string | null; last4: string | null }[]): boolean {
  const d = description.toLowerCase();
  const digits = d.match(/\d{4,}/g) ?? [];
  return accounts.some(a => a.id !== accountId && (
    (a.last4 != null && a.last4.length >= 4 && digits.some(n => n.endsWith(a.last4!))) ||
    (a.name != null && a.name.trim().length >= 4 && containsWord(d, a.name.trim().toLowerCase()))));
}

/** The row's text is an interest posting and nothing about it looks like a transfer. Ambiguous text stays open. */
export const isInterestPosting = (description: string): boolean => INTEREST_TEXT.test(description) && !TRANSFER_TEXT.test(description);

export type InterestTxn = { id: number; accountId: number; amountCents: number; description: string };

/**
 * Open credits that should link as interest: a credit on a mapped account whose text is an interest posting (never a transfer, never a dividend), not already ruled, not
 * undone (noRule), and on an account where the user has never linked an interest-text credit as something else.
 */
export function interestAutoPicks(
  txns: InterestTxn[],
  o: { mappedIds: Set<number>; skip: Set<number>; declinedAccountIds: Set<number>; accounts?: { id: number; name?: string | null; last4: string | null }[] },
): number[] {
  return txns
    .filter(t => t.amountCents > 0 && o.mappedIds.has(t.accountId) && !o.skip.has(t.id) && !o.declinedAccountIds.has(t.accountId) && isInterestPosting(t.description) && !namesOtherAccount(t.description, t.accountId, o.accounts ?? []))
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

// ---- Per-account interest setting (business | personal | ask): runs before the auto-link above and decides first. ----

export const INTEREST_MODES = ['business', 'personal', 'ask'] as const;
export type InterestMode = (typeof INTEREST_MODES)[number];
export const isInterestMode = (s: unknown): s is InterestMode => typeof s === 'string' && (INTEREST_MODES as readonly string[]).includes(s);

/** The cost category a card's interest charge books under (chart.ts maps it to the Interest expense account). */
export const INTEREST_COST_CATEGORY = 'interest';

const norm = (d: string) => d.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();

// Whole-text matches only: a merchant or payee that merely contains the word never counts.
const CREDIT_TEXT = /^(interest (earned|paid|payment|credit|credited|deposit)|(checking|savings|monthly) interest( earned| paid| payment)?|interest)$/;
const DIVIDEND_TEXT = /^(dividend (earned|paid|payment)|dividends)$/;
const DEBIT_TEXT = /^((purchase|cash advance|balance transfer) )?interest (charge|charged)( on (purchases|cash advances|balance transfers))?$/;

/** What kind of interest row this is, or null. `savings`: a savings account (a dividend counts as interest there only). `card`: a credit card account. */
export function interestSide(description: string, amountCents: number, o: { savings: boolean; card: boolean }): 'credit' | 'debit' | null {
  const d = norm(description);
  if (amountCents > 0 && !o.card) return CREDIT_TEXT.test(d) || (o.savings && DIVIDEND_TEXT.test(d)) ? 'credit' : null;
  if (amountCents < 0 && o.card) return DEBIT_TEXT.test(d) ? 'debit' : null;
  return null;
}

/** A savings account by its name (SimpleFIN names it "Savings ..."). */
export const looksLikeSavings = (name: string) => /\bsavings?\b/i.test(name);

export type InterestAccount = {
  id: number; name: string; card: boolean;
  /** In the books: a ledger account, or a card. */
  mapped: boolean;
  /** The ledger account it is mapped to is named as personal. */
  personalLedger: boolean;
  /** The stored setting; null means the default below. */
  stored: InterestMode | null;
  /** How this account's earlier interest rows were classified (the newest one), if any. */
  history: 'business' | 'personal' | null;
};

/** The setting in force and where it came from. A stored setting wins; then history; then the mapping; else ask. */
export function effectiveInterest(a: InterestAccount): { mode: InterestMode; source: 'setting' | 'history' | 'mapping' | 'none' } {
  if (a.stored) return { mode: a.stored, source: 'setting' };
  if (a.history) return { mode: a.history, source: 'history' };
  if (a.mapped) return { mode: a.personalLedger ? 'personal' : 'business', source: 'mapping' };
  return { mode: 'ask', source: 'none' };
}

/** The classification of an earlier row from its links: interest income or a cost entry is business, Personal is personal. */
export function historyOf(kinds: string[]): 'business' | 'personal' | null {
  if (kinds.includes('interest') || kinds.includes('cost')) return 'business';
  if (kinds.includes('personal')) return 'personal';
  return null;
}

export type InterestRow = { id: number; accountId: number; amountCents: number; description: string };
export type InterestPlan = { txnId: number; action: 'interest' | 'personal' | 'cost' };

/** What to do with each open row: nothing for `ask`, an unmapped account, or text that is not interest. */
export function planInterest(rows: InterestRow[], accounts: Map<number, InterestAccount>): InterestPlan[] {
  const out: InterestPlan[] = [];
  for (const r of rows) {
    const a = accounts.get(r.accountId);
    if (!a) continue;
    const side = interestSide(r.description, r.amountCents, { savings: looksLikeSavings(a.name), card: a.card });
    if (!side) continue;
    const { mode } = effectiveInterest(a);
    if (mode === 'personal') out.push({ txnId: r.id, action: 'personal' });
    else if (mode === 'business' && a.mapped) out.push({ txnId: r.id, action: side === 'credit' ? 'interest' : 'cost' });
  }
  return out;
}
