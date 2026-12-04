// A card payment with no card-side row: a debit on a non-card account that pays one of the user's cards, when the card's own
// payment row is not among the imported rows (its feed starts after the payment, or the row never arrived). Linked as
// `card_payment` (refId = the card's BankAccount id) and posted like a transfer to that card. Pure, no database.
import { dayDiff, TRANSFER_DAYS } from '../match.ts';

export type CardPaymentSuggestion = { kind: 'card_payment'; accountId: number; before: boolean };
export type CpRow = { id: number; accountId: number; postedDate: string; amountCents: number; description: string };
/** `names`: what the card account is called (its bank name, its card's name): the words a description may carry. `last4`: the account's. */
export type CpAccount = { id: number; creditCardId: number | null; names: string[]; last4?: string | null };
export type CpCardRow = { accountId: number; postedDate: string; amountCents: number; open: boolean };
/**
 * An earlier transfer by hand (`byHand`) or by a rule: this debit (`id`, on bank account `accountId`) was paid to this card
 * account. Only hand links teach an auto-accept (learnedRules); rule links still count as conflicts and as suggestions.
 */
export type CpLearned = { description: string; cardAccountId: number; accountId?: number; byHand?: boolean; id?: number };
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

/**
 * A debit's text as a learned rule keys it: NFKC, lowercase, every run of anything but letters and digits one space. Digits are
 * kept: "TO CARD 4242" is not "TO CARD 5555". Null when it has no letter.
 */
export function debitKey(s: string): string | null {
  const k = s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{Nd}]+/gu, ' ').trim();
  return /\p{L}/u.test(k) ? k : null;
}
/** The last four of every run of 4 or more digits in a text: "CARD 4242", "XXXX4242", "#4242", "12344242". */
export const lastFoursIn = (s: string): string[] => (s.normalize('NFKC').match(/\p{Nd}{4,}/gu) ?? []).map(r => r.slice(-4));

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
 *  a. learned (auto-accept): the owner linked this exact text (debitKey, digits kept) from this same bank account by hand to a
 *     credit on card account C at least LEARN_MIN times, and never anywhere else (learnedRules); or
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
  for (const l of input.learned) {
    if (!isCardAcct(l.cardAccountId) || (l.accountId != null && isCardAcct(l.accountId))) continue;
    const k = normDesc(l.description);
    if (k) (loose.get(k) ?? loose.set(k, new Set()).get(k)!).add(l.cardAccountId);
    if (l.accountId != null) taught.push({ accountId: l.accountId, description: l.description, to: String(l.cardAccountId), byHand: !!l.byHand, id: l.id });
  }
  const exact = learnedRules(taught);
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
    if (hit != null) { card = Number(hit); isLearned = true; }
    else if (L?.size === 1) card = [...L][0];
    else {
      const toks = new Set(key.split(' '));
      const named = cards.filter(c => [...words.get(c.id)!].some(w => toks.has(w)));
      if (named.length === 1 && saysPayment(toks)) card = named[0].id; // a shop named like the card is not a payment
    }
    if (card == null || namesOtherCard(t.description, card)) continue;
    const abs = Math.abs(t.amountCents);
    if (input.cardRows.some(r => same(r.accountId) === same(card) && r.open && r.amountCents === abs && Math.abs(dayDiff(t.postedDate, r.postedDate)) <= TRANSFER_DAYS)) continue;
    const f = first.get(same(card));
    out.set(t.id, { suggestion: { kind: 'card_payment', accountId: card, before: f != null && dayDiff(t.postedDate, f) > TRANSFER_DAYS }, learned: isLearned });
  }
  return out;
}

/** Auto-accept only a card learned from the owner's own hand links (exact text, same bank account), for a payment dated before that card's history. */
export const cardPaymentAuto = (p: CardPaymentPick) => p.learned && p.suggestion.before;
