// A card payment with no card-side row: a debit on a non-card account that pays one of the user's cards, when the card's own
// payment row is not among the imported rows (its feed starts after the payment, or the row never arrived). Linked as
// `card_payment` (refId = the card's BankAccount id) and posted like a transfer to that card. Pure, no database.
import { dayDiff, TRANSFER_DAYS } from '../match.ts';

export type CardPaymentSuggestion = { kind: 'card_payment'; accountId: number; before: boolean };
export type CpRow = { id: number; accountId: number; postedDate: string; amountCents: number; description: string };
/** `names`: what the card account is called (its bank name, its card's name): the words a description may carry. */
export type CpAccount = { id: number; creditCardId: number | null; names: string[] };
export type CpCardRow = { accountId: number; postedDate: string; amountCents: number; open: boolean };
/** An earlier by-hand (or rule) transfer: this debit description was paid to this card account. */
export type CpLearned = { description: string; cardAccountId: number };
/** A debit already linked as a card payment to a card account (amount in whole cents above 0). */
export type CpLinked = { id: number; cardAccountId: number; postedDate: string; amountCents: number };

/** A card account id from a request: a positive whole number, else null. */
export const cardAccountIdOf = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null);

/** Words in a debit description that say it is a payment (a store purchase from a card-named shop has none). */
// Bare "pay"/"ach" are left out: "AMAZON PAY", "APPLE PAY" are wallets, not a card payment.
const PAY_WORDS = new Set(['payment', 'payments', 'pymt', 'pmt', 'autopay', 'epay']);
const saysPayment = (toks: Set<string>) => [...toks].some(w => PAY_WORDS.has(w));

/** Two BankAccounts mapped to the same credit card are one card: a key equal for both. Unmapped accounts key by account id. */
const cardKeyOf = (accounts: { id: number; creditCardId: number | null }[]) => {
  const m = new Map(accounts.map(a => [a.id, a.creditCardId]));
  return (accountId: number) => { const c = m.get(accountId); return c != null ? `card:${c}` : `acct:${accountId}`; };
};

/**
 * Credits on a card account that look like the card side of a debit already linked as a card payment to that card
 * (same amount, within TRANSFER_DAYS). credit id -> that debit's id. Each debit is claimed by its closest credit once.
 * A flag only: nothing is linked.
 */
export function cardSideOfPayments(credits: CpRow[], linked: CpLinked[], accounts: { id: number; creditCardId: number | null }[] = []): Map<number, number> {
  const same = cardKeyOf(accounts);
  const out = new Map<number, number>();
  const used = new Set<number>();
  for (const c of credits) {
    if (c.amountCents <= 0) continue;
    let best: CpLinked | null = null, bestDays = Infinity;
    for (const l of linked) {
      if (used.has(l.id) || same(l.cardAccountId) !== same(c.accountId) || l.amountCents !== c.amountCents) continue;
      const d = Math.abs(dayDiff(l.postedDate, c.postedDate));
      if (d <= TRANSFER_DAYS && d < bestDays) { best = l; bestDays = d; }
    }
    if (best) { out.set(c.id, best.id); used.add(best.id); }
  }
  return out;
}

/** lowercase, digits removed, non-letter runs to one space, trimmed */
export const normDesc = (s: string) => s.toLowerCase().replace(/[0-9]/g, '').replace(/[^a-z]+/g, ' ').trim();

const GENERIC = new Set(['card', 'credit', 'visa', 'mastercard', 'bank', 'rewards', 'cashback', 'business', 'store']);
/** Words of 4+ letters in a card account's name that say which card it is. */
export function nameWords(names: string[]): Set<string> {
  const out = new Set<string>();
  for (const n of names) for (const w of normDesc(n).split(' ')) if (w.length >= 4 && !GENERIC.has(w)) out.add(w);
  return out;
}

/** Why a row cannot be linked by hand as a card payment, or null. */
export function cardPaymentRefusal(
  row: { amountCents: number; matchStatus: string; account: { creditCardId: number | null } },
  target: { creditCardId: number | null } | null,
): { status: 400 | 409; error: string } | null {
  if (row.matchStatus !== 'unmatched' && row.matchStatus !== 'suggested') return { status: 409, error: 'this transaction is already linked; undo it first' };
  if (row.amountCents >= 0) return { status: 400, error: 'a card payment is a debit' };
  if (row.account.creditCardId != null) return { status: 400, error: 'a card payment is made from a bank account, not from a card' };
  if (!target || target.creditCardId == null) return { status: 400, error: 'pick one of your card accounts' };
  return null;
}

export type CardPaymentPick = { suggestion: CardPaymentSuggestion; learned: boolean };

/**
 * For each row (open, posted debits; the caller leaves out rows another rule claimed): the card it paid, found
 *  a. learned: an earlier transfer by hand or rule from a debit with this same description (any non-card account) to a
 *     credit on card account C, exactly one such C; or
 *  b. by a word of the description naming exactly one card account, with a payment word too (suggest only).
 * Nothing when C has an open credit (pending included: its posted row will pair as a transfer) of the same amount within TRANSFER_DAYS (that is a normal transfer).
 * `before`: the payment is dated more than TRANSFER_DAYS before C's first imported row, so its card side cannot be there.
 */
export function suggestCardPayments(input: { rows: CpRow[]; accounts: CpAccount[]; cardRows: CpCardRow[]; learned: CpLearned[] }): Map<number, CardPaymentPick> {
  const out = new Map<number, CardPaymentPick>();
  const byId = new Map(input.accounts.map(a => [a.id, a]));
  const cards = input.accounts.filter(a => a.creditCardId != null);
  if (!cards.length) return out;
  const words = new Map(cards.map(c => [c.id, nameWords(c.names)]));
  const learned = new Map<string, Set<number>>();
  for (const l of input.learned) {
    if (byId.get(l.cardAccountId)?.creditCardId == null) continue;
    const k = normDesc(l.description);
    if (k) (learned.get(k) ?? learned.set(k, new Set()).get(k)!).add(l.cardAccountId);
  }
  const same = cardKeyOf(input.accounts);
  const first = new Map<string, string>();
  for (const r of input.cardRows) { const k = same(r.accountId); if (!first.has(k) || r.postedDate < first.get(k)!) first.set(k, r.postedDate); }

  for (const t of input.rows) {
    if (t.amountCents >= 0 || byId.get(t.accountId)?.creditCardId != null) continue;
    const key = normDesc(t.description);
    let card: number | null = null, isLearned = false;
    const L = learned.get(key);
    if (L?.size === 1) { card = [...L][0]; isLearned = true; }
    else {
      const toks = new Set(key.split(' '));
      const hit = cards.filter(c => [...words.get(c.id)!].some(w => toks.has(w)));
      if (hit.length === 1 && saysPayment(toks)) card = hit[0].id; // a shop named like the card is not a payment
    }
    if (card == null) continue;
    const abs = Math.abs(t.amountCents);
    if (input.cardRows.some(r => same(r.accountId) === same(card) && r.open && r.amountCents === abs && Math.abs(dayDiff(t.postedDate, r.postedDate)) <= TRANSFER_DAYS)) continue;
    const f = first.get(same(card));
    out.set(t.id, { suggestion: { kind: 'card_payment', accountId: card, before: f != null && dayDiff(t.postedDate, f) > TRANSFER_DAYS }, learned: isLearned });
  }
  return out;
}

/** Auto-accept only a card learned from the user's own earlier links, for a payment dated before that card's history. */
export const cardPaymentAuto = (p: CardPaymentPick) => p.learned && p.suggestion.before;
