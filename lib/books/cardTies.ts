// Learned card-to-account ties. A tracker card with no bank account of its own (an additional, virtual or replacement
// number) is paid by account A when the user confirmed at least MIN_LINKS order_charge links putting its orders onto A's
// rows and never onto another account. Pure and deterministic; the database side is cardTiesLoad.ts.
import type { CardLastFours } from './match.ts';

export const MIN_LINKS = 2;
export const TIES_SETTING = 'bank_card_ties';

/** One user-confirmed order_charge link: an order on `cardId` linked to a bank row of `accountId`. */
/** `txnId` is the bank row (a split row links several orders but is one confirmation); `refId` is the order. */
export type TieLink = { cardId: number; accountId: number; txnId?: number; refId?: number };
export type Tie = { cardId: number; accountId: number; links: number; source: 'learned' | 'manual' };
/** Owner overrides: `remove` hides a learned tie for a card; `add` forces a card onto an account. */
export type TieOverrides = { remove: number[]; add: { cardId: number; accountId: number }[] };

/** Cards that already have a bank account of their own; they are never tied. */
export function learnTies(links: readonly TieLink[], ownCardIds: ReadonlySet<number>): Tie[] {
  // card -> account -> the distinct bank rows and distinct orders confirmed; a link missing its id counts as its own.
  const per = new Map<number, Map<number, { txns: Set<string>; orders: Set<string> }>>();
  let anon = 0;
  for (const l of links) {
    if (ownCardIds.has(l.cardId)) continue;
    const m = per.get(l.cardId) ?? per.set(l.cardId, new Map()).get(l.cardId)!;
    const e = m.get(l.accountId) ?? m.set(l.accountId, { txns: new Set(), orders: new Set() }).get(l.accountId)!;
    e.txns.add(l.txnId != null ? `t${l.txnId}` : `x${anon++}`);
    e.orders.add(l.refId != null ? `o${l.refId}` : `y${anon++}`);
  }
  const out: Tie[] = [];
  for (const [cardId, m] of per) {
    if (m.size !== 1) continue; // confirmed links on two accounts: not one card account
    const [accountId, e] = [...m][0];
    // one order hand-linked to two rows (or one row to one order twice) is one confirmation, not a pattern
    if (e.txns.size >= MIN_LINKS && e.orders.size >= MIN_LINKS) out.push({ cardId, accountId, links: e.txns.size, source: 'learned' });
  }
  return out.sort((a, b) => a.cardId - b.cardId);
}

export function parseOverrides(raw: string | null | undefined): TieOverrides {
  try {
    const j = JSON.parse(raw ?? '') as Partial<TieOverrides>;
    const int = (x: unknown): x is number => Number.isInteger(x);
    return {
      remove: Array.isArray(j.remove) ? j.remove.filter(int) : [],
      add: Array.isArray(j.add) ? j.add.filter(a => a && int(a.cardId) && int(a.accountId)).map(a => ({ cardId: a.cardId, accountId: a.accountId })) : [],
    };
  } catch { return { remove: [], add: [] }; }
}

/** Learned ties less the removed ones, then the by-hand ones (a by-hand tie replaces a learned one for its card). */
export function effectiveTies(learned: readonly Tie[], o: TieOverrides, ownCardIds: ReadonlySet<number>): Tie[] {
  const byCard = new Map<number, Tie>();
  for (const t of learned) if (!o.remove.includes(t.cardId)) byCard.set(t.cardId, t);
  for (const a of o.add) {
    if (ownCardIds.has(a.cardId)) continue;
    byCard.set(a.cardId, { cardId: a.cardId, accountId: a.accountId, links: byCard.get(a.cardId)?.accountId === a.accountId ? byCard.get(a.cardId)!.links : 0, source: 'manual' });
  }
  return [...byCard.values()].sort((a, b) => a.cardId - b.cardId);
}

/** What the card-ties route returns: the ties in force, and each removed learned tie with the account it was learned on. */
export type TieView = { ties: Tie[]; removed: { cardId: number; accountId: number }[] };

/** The accounts table shows the ties block under an account with a card or a last 4, a tie, or a removed tie to restore. */
export function tieBlockShown(a: { id: number; creditCardId: number | null; last4: string | null }, v: TieView): boolean {
  return a.creditCardId != null || !!a.last4 || v.ties.some(t => t.accountId === a.id) || v.removed.some(r => r.accountId === a.id);
}

/** Under one account: its ties, the cards it can take by hand, and the removed ties learned on it whose card is still free. */
export function tiesUnder<C extends { id: number }>(accountId: number, v: TieView, cards: readonly C[], ownCardIds: ReadonlySet<number>) {
  const taken = new Set(v.ties.map(t => t.cardId));
  return {
    mine: v.ties.filter(t => t.accountId === accountId),
    addable: cards.filter(c => !ownCardIds.has(c.id) && !taken.has(c.id)),
    restorable: v.removed.filter(r => r.accountId === accountId && !taken.has(r.cardId)).map(r => r.cardId),
  };
}

/** The marker put in a card's last-4 set meaning "paid by this bank account" (match.ts sameCard reads it). */
export const tieToken = (accountId: number) => `@acct:${accountId}`;

/** CardLastFours for the order matchers: each tied card also counts as the tied account's card. Input is not changed. */
export function withTies(lastFours: CardLastFours, ties: readonly Pick<Tie, 'cardId' | 'accountId'>[]): CardLastFours {
  const out: CardLastFours = new Map([...lastFours].map(([k, v]) => [k, new Set(v)]));
  for (const t of ties) (out.get(t.cardId) ?? out.set(t.cardId, new Set()).get(t.cardId)!).add(tieToken(t.accountId));
  return out;
}

/** Last4s a bank account stands for: its own, its card's, and those of every card tied to it. */
export function accountLast4s(
  a: { id: number; last4: string | null; creditCardId: number | null }, lastFours: CardLastFours, ties: readonly Pick<Tie, 'cardId' | 'accountId'>[],
): string[] {
  const s = new Set<string>();
  if (a.last4) s.add(a.last4);
  if (a.creditCardId != null) for (const x of lastFours.get(a.creditCardId) ?? []) s.add(x);
  for (const t of ties) if (t.accountId === a.id) for (const x of lastFours.get(t.cardId) ?? []) if (/^\d{4}$/.test(x)) s.add(x);
  return [...s];
}

export type TieAction = 'remove' | 'restore' | 'add' | 'unadd';
/** The overrides after one user action. A removal persists: adding a tie by hand and un-adding it leaves the card removed. */
export function applyTieAction(o: TieOverrides, action: TieAction, cardId: number, accountId?: number): TieOverrides {
  const add = o.add.filter(a => a.cardId !== cardId);
  switch (action) {
    case 'add': return { remove: o.remove, add: [...add, { cardId, accountId: accountId! }] };
    case 'unadd': return { remove: o.remove, add };
    case 'remove': return { remove: o.remove.includes(cardId) ? o.remove : [...o.remove, cardId], add };
    case 'restore': return { remove: o.remove.filter(c => c !== cardId), add: o.add };
  }
}

/**
 * A manual link of an order on `orderCardId` to a row of this account: the account's own card, a card tied to it, or (as the
 * matcher's sameCard does) any card record whose last-4 set holds the account's last 4 (one physical card kept as several
 * records). orderCardLast4s: the order card's last4 plus its lastFours.
 */
export function linkCardOk(
  account: { id: number; creditCardId: number | null; last4?: string | null }, orderCardId: number | null, ties: readonly Pick<Tie, 'cardId' | 'accountId'>[],
  orderCardLast4s: ReadonlySet<string> = new Set(),
): boolean {
  return account.creditCardId == null || orderCardId == null || account.creditCardId === orderCardId
    || ties.some(t => t.cardId === orderCardId && t.accountId === account.id)
    || (!!account.last4 && orderCardLast4s.has(account.last4));
}
