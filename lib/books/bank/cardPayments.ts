// A card payment with no card-side row: a debit on a non-card account that pays one of the user's cards, when the card's own
// payment row is not among the imported rows (its feed starts after the payment, or the row never arrived). Linked as
// `card_payment` (refId = the card's BankAccount id) and posted like a transfer to that card. Pure, no database.
import { dayDiff, TRANSFER_DAYS } from '../match.ts';
import { cardCreditForm, ISSUER_PAYMENT_FORMS } from './autofix.ts';

/** `personalTxnId`: the card's own row for this payment, when it is marked Personal and so cannot pair. */
export type CardPaymentSuggestion = { kind: 'card_payment'; accountId: number; before: boolean; personalTxnId?: number };
export type CpRow = { id: number; accountId: number; postedDate: string; amountCents: number; description: string };
/** `names`: what the card account is called (its bank name, its card's name): the words a description may carry. `last4`: the account's. */
export type CpAccount = { id: number; creditCardId: number | null; names: string[]; last4?: string | null };
export type CpCardRow = { accountId: number; postedDate: string; amountCents: number; open: boolean; personalTxnId?: number };
/**
 * An earlier link of a debit by hand (`byHand`) or by a rule, of any kind: this debit (`id`, on account `accountId`) went to
 * account `cardAccountId` (a transfer's partner row's account or a card payment's card account, a card's or a bank account's), or,
 * when that is null, to something no account names (`kind`: Personal, a cost, an order, ignored...). Only hand links teach an
 * auto-accept (learnedRules); every link counts as somewhere the text went, and links to a card as suggestions.
 */
export type CpLearned = { description: string; cardAccountId: number | null; accountId?: number; byHand?: boolean; id?: number; kind?: string };
/** A debit already linked as a card payment to a card account (amount in whole cents above 0). */
export type CpLinked = { id: number; cardAccountId: number; postedDate: string; amountCents: number };

/** A card account id from a request: a positive whole number, else null. */
export const cardAccountIdOf = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null);

/** Words in a debit description that say it is a payment (a store purchase from a card-named shop has none). */
// Bare "pay"/"ach" are left out (a leading "ach" plus exactly one named card counts, below): "AMAZON PAY", "APPLE PAY" are wallets, not a card payment.
const PAY_WORDS = new Set(['payment', 'payments', 'pymt', 'pmt', 'autopay', 'epay', 'epayment']);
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

const CREDIT_PAY_WORDS = new Set(['payment', 'payments', 'pymt', 'pmt', 'autopay', 'epay', 'epayment', 'ach', 'transfer', 'xfer']);
/** A card credit's description reads as a payment onto the card (an issuer's payment text, or a payment/transfer/ACH word, or "thank you"), not a merchant refund. */
export function saysCardCreditPayment(description: string): boolean {
  const f = cardCreditForm(description);
  if (f == null) return false;
  return ISSUER_PAYMENT_FORMS.has(f) || f.includes('thank you') || f.split(' ').some(w => CREDIT_PAY_WORDS.has(w));
}

/**
 * A debit's text as a learned rule keys it: NFKC, lowercase, every run of anything but letters and digits one space. Digits are
 * kept: "TO CARD 4242" is not "TO CARD 5555". Null when it has no letter.
 */
export function debitKey(s: string): string | null {
  const k = readable(s).toLowerCase().replace(/[^\p{L}\p{M}\p{Nd}]+/gu, ' ').trim();
  return /\p{L}/u.test(k) ? k : null;
}
/** A text as every rule reads it: NFKC (fullwidth digits become 0-9), format characters (zero-width spaces and the like) removed. */
export function readable(s: string): string { return s.normalize('NFKC').replace(/\p{Cf}/gu, ''); }
/** A number character outside 0-9 survives readable(): Arabic-Indic and other scripts' digits, dingbat and Ethiopic numerals (any \p{N}). Such a number cannot be read with certainty: refuse. */
export const hasOddDigits = (s: string): boolean => /(?![0-9])\p{N}/u.test(readable(s));
/** The last four of every run of 4 or more digits in a text: "CARD 4242", "XXXX4242", "#4242", "12344242". */
export const lastFoursIn = (s: string): string[] => (readable(s).match(/\p{Nd}{4,}/gu) ?? []).map(r => r.slice(-4));

/** Hand links a learned rule needs before it links on its own: one hand link of a payee-less text ("ONLINE PMTS") is a coincidence away from a wrong link. */
export const LEARN_MIN = 2;
/** One earlier link for learnedRules: from bank account `accountId`, debit text `description`, to `to` (a card key, or a bank account's). */
export type Taught = { accountId: number; description: string; to: string; byHand: boolean; id?: number };
/** The key of a debit for learnedRules: its bank account and its exact text (debitKey). Null when the text has no letter. */
export const learnedKey = (accountId: number, description: string): string | null => {
  const k = debitKey(description);
  return k == null ? null : `${accountId}|${k}`;
};
/**
 * Rules learned from the owner's hand links: learnedKey -> the one place every earlier link of that exact text from that bank
 * account went (hand or rule), when the owner linked it by hand at least LEARN_MIN times (distinct debits). Linked to two places:
 * nothing is learned.
 */
export function learnedRules(taught: Taught[]): Map<string, string> {
  const to = new Map<string, Set<string>>(), hands = new Map<string, Set<string>>();
  taught.forEach((t, i) => {
    const key = learnedKey(t.accountId, t.description);
    if (key == null) return;
    (to.get(key) ?? to.set(key, new Set()).get(key)!).add(t.to);
    if (t.byHand) (hands.get(key) ?? hands.set(key, new Set()).get(key)!).add(t.id != null ? `id:${t.id}` : `n:${i}`);
  });
  const out = new Map<string, string>();
  for (const [key, h] of hands) { const d = to.get(key)!; if (d.size === 1 && h.size >= LEARN_MIN) out.set(key, [...d][0]); }
  return out;
}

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
 *  a. learned (auto-accept): the owner linked this exact text (debitKey, digits kept) from this same bank account by hand to
 *     card account C (a transfer to a credit on it, or a card payment) at least LEARN_MIN times, and never anywhere else
 *     (learnedRules), and no link of this exact text from any account, of any kind, went anywhere but C's card. A row with a
 *     digit outside 0-9 is never learned; or
 *  b. loose (suggest only): an earlier transfer by hand or rule from a debit with this text, digits dropped (normDesc), from any
 *     non-card account, to exactly one card account C; or
 *  c. by a word of the description naming exactly one card account, with a payment word too (suggest only).
 * Never a card C when the debit carries another card's last four (`cardLastFours`: card id -> its numbers; accounts' last4 too).
 * Nothing when C has an open credit (pending included: its posted row will pair as a transfer) of the same amount within TRANSFER_DAYS (that is a normal transfer).
 * `before`: the payment is dated more than TRANSFER_DAYS before C's first imported row, so its card side cannot be there.
 */
export function suggestCardPayments(input: { rows: CpRow[]; accounts: CpAccount[]; cardRows: CpCardRow[]; learned: CpLearned[]; cardLastFours?: Map<number, Set<string>> }): Map<number, CardPaymentPick> {
  const out = new Map<number, CardPaymentPick>();
  const byId = new Map(input.accounts.map(a => [a.id, a]));
  const cards = input.accounts.filter(a => a.creditCardId != null);
  if (!cards.length) return out;
  const words = new Map(cards.map(c => [c.id, nameWords(c.names)]));
  const same = cardKeyOf(input.accounts);
  const isCardAcct = (id: number) => byId.get(id)?.creditCardId != null;
  const loose = new Map<string, Set<number>>();
  const taught: Taught[] = [];
  // Where every earlier link of each exact text (debitKey) went, from any account, by card (two accounts of one card are one).
  const went = new Map<string, Set<string>>();
  for (const l of input.learned) {
    const to = l.cardAccountId != null ? same(l.cardAccountId) : `kind:${l.kind ?? 'other'}`;
    const k = debitKey(l.description);
    if (k != null) (went.get(k) ?? went.set(k, new Set()).get(k)!).add(to);
    if (l.accountId != null && isCardAcct(l.accountId)) continue;
    // A link to a bank account, or of any other kind, counts like one to a card: a text the owner sent two places learns nothing.
    // A learned card is an account, not a card: two accounts of one card learn nothing.
    const toCard = l.cardAccountId != null && isCardAcct(l.cardAccountId);
    if (toCard) { const n = normDesc(l.description); if (n) (loose.get(n) ?? loose.set(n, new Set()).get(n)!).add(l.cardAccountId!); }
    if (l.accountId != null) taught.push({ accountId: l.accountId, description: l.description, to: toCard ? String(l.cardAccountId) : to, byHand: !!l.byHand, id: l.id });
  }
  const exact = learnedRules(taught);
  const linkedElsewhere = (description: string, card: number) => { const k = debitKey(description); return k != null && [...(went.get(k) ?? [])].some(to => to !== same(card)); };
  // Whose each number is, by card: card accounts' last4 and every card's numbers.
  const owners = new Map<string, Set<string>>();
  const addOwner = (n: string, k: string) => (owners.get(n) ?? owners.set(n, new Set()).get(n)!).add(k);
  for (const c of cards) if (c.last4) addOwner(c.last4, same(c.id));
  for (const [cid, fs] of input.cardLastFours ?? []) for (const f of fs) addOwner(f, `card:${cid}`);
  const namesOtherCard = (description: string, card: number) => lastFoursIn(description).some(n => [...(owners.get(n) ?? [])].some(k => k !== same(card)));
  const first = new Map<string, string>();
  for (const r of input.cardRows) { const k = same(r.accountId); if (!first.has(k) || r.postedDate < first.get(k)!) first.set(k, r.postedDate); }

  for (const t of input.rows) {
    if (t.amountCents >= 0 || isCardAcct(t.accountId)) continue;
    const key = normDesc(t.description);
    let card: number | null = null, isLearned = false;
    const ex = learnedKey(t.accountId, t.description);
    const hit = ex != null ? exact.get(ex) : undefined;
    const L = loose.get(key);
    if (hit != null) {
      if (!/^\d+$/.test(hit)) continue; // learned to a bank account or to something else: not a card payment
      card = Number(hit);
      isLearned = !hasOddDigits(t.description) && !linkedElsewhere(t.description, card);
    } else if (L?.size === 1) card = [...L][0];
    else {
      const toks = new Set(key.split(' '));
      const named = cards.filter(c => [...words.get(c.id)!].some(w => toks.has(w)));
      if (named.length === 1 && (saysPayment(toks) || key.split(' ')[0] === 'ach')) card = named[0].id; // a shop named like the card is not a payment
    }
    if (card == null || namesOtherCard(t.description, card)) continue;
    const abs = Math.abs(t.amountCents);
    const sides = input.cardRows.filter(r => same(r.accountId) === same(card) && r.amountCents === abs && Math.abs(dayDiff(t.postedDate, r.postedDate)) <= TRANSFER_DAYS);
    if (sides.some(r => r.open)) continue;
    const personalTxnId = sides.find(r => r.personalTxnId != null)?.personalTxnId;
    const f = first.get(same(card));
    out.set(t.id, { suggestion: { kind: 'card_payment', accountId: card, before: f != null && dayDiff(t.postedDate, f) > TRANSFER_DAYS, ...(personalTxnId != null && { personalTxnId }) }, learned: isLearned });
  }
  return out;
}

/** Auto-accept only a card learned from the owner's own hand links (exact text, same bank account), for a payment dated before that card's history. */
export const cardPaymentAuto = (p: CardPaymentPick) => p.learned && p.suggestion.before;
