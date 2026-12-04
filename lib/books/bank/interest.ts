// Bank interest rows classify themselves by the account they land in. Pure: detection of an interest row from its text,
// the per-account setting (business | personal | ask) and its default, and the plan for one open row. The matcher
// (service.ts) applies a plan through the same links a click on the row would write (kind interest / personal / cost).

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
