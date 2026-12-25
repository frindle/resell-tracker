// The standing bank-link audit: finds links that look wrong and charges nothing explains. Pure over loaded rows, so it is
// testable without a database (the loader is in auditLoad.ts). It only reports: every fix is an action the owner clicks,
// run through the existing row endpoint. It never links across cards by itself.
import { createHash } from 'node:crypto';
import { tieToken } from '../cardTies.ts';
import {
  LATE_CHARGE_MAX_DAYS, dayDiff, expectedChargeCents, namesOtherOrder, namesOtherShop, orderCovered, remainingChargeCents, retailerHit, retailerHit2,
  type CardLastFours, type MatchOrder,
} from '../match.ts';
import { fmtCents } from '../money.ts';
import { findUncharged } from './uncharged.ts';

export type AuditKind =
  | 'integrity' | 'cancelled_charged' | 'overcharged' | 'cross_card' | 'hidden_fit' | 'cross_card_fit' | 'split_charge'
  | 'refund_unlinked' | 'uncharged_imported' | 'no_ledger' | 'unexplained';
export type Severity = 'problem' | 'check' | 'info';

export type AuditTxn = { id: number; accountId: number; postedDate: string; amountCents: number; description: string; matchStatus: string; pending: boolean };
export type AuditLink = { txnId: number; kind: string; refId: number; amountCents: number; matchedBy?: string | null };
export type AuditAccount = { id: number; name: string; last4: string | null; creditCardId: number | null; ledgerAccountId: number | null; hidden: boolean };
export type AuditOrder = MatchOrder & { /** Kept out of the books by a rule (e.g. a Darkbloom purchase): never suggested a charge. */ ignoredByRule?: boolean; /** Units on the order (sum of its group lines); 0 when it has none. */ units: number; item?: string | null };
export type AuditReturn = { id: number; orderId: number; status: string; refundCents: number; /** Day the refund posted (YYYY-MM-DD), when stored. */ refundedDay?: string | null };

export type AuditInput = {
  txns: AuditTxn[]; links: AuditLink[]; accounts: AuditAccount[]; orders: AuditOrder[]; returns: AuditReturn[];
  /** Ids of the user's commissions owed. Omitted: the dangling-commission check is skipped. */
  commissionIds?: ReadonlySet<number>;
  cardLastFours: CardLastFours;
  today: string;
  goLive: string;
  /** Card id -> earliest feed day of its accounts (unchargedOrders.ts). */
  feedStart: Map<number, string | null>;
};

export type ActionStep = { method: 'PATCH' | 'POST'; url: string; body: Record<string, unknown> };
export type AuditAction = { label: string; steps: ActionStep[]; dismiss?: boolean };

export type Finding = {
  kind: AuditKind;
  code: string;
  severity: Severity;
  /** Stable id of the finding (kind + code + ids); a dismissal is stored under it. */
  key: string;
  /** Hash of the data the finding rests on; a dismissal holds only while this is unchanged. */
  fingerprint: string;
  txnIds: number[]; orderIds: number[]; returnIds: number[]; accountIds: number[];
  reason: string;
  actions: AuditAction[];
};

export const UNEXPLAINED_MIN_DAYS = 7;
const FIT_TOL = 1;
const HIDDEN_MAX_DAYS = 10;
const WIDE_MIN_DAYS = -5;
const WIDE_MAX_DAYS = 75;
const OVER_TOL = 100;
const REVERSAL_DAYS = 60;
const REFUND_MAX_DAYS = 120;
const MAX_SPLIT_ROWS = 8;

const DEBIT_ONLY = new Set(['order_charge', 'cost', 'card_payment', 'commission']);
const CREDIT_ONLY = new Set(['order_refund', 'payout', 'payout_bonus', 'cashback', 'cash_back', 'interest']);
const HIDING_KINDS = new Set(['personal', 'ignore', 'darkbloom_cost', 'darkbloom_topup', 'utility', 'cost']);

const rowUrl = (id: number) => `/api/books/bank/transactions/${id}`;
const linkStep = (txnId: number, orderId: number): ActionStep => ({ method: 'PATCH', url: rowUrl(txnId), body: { action: 'link', orderId } });
const cardStep = (orderId: number, cardId: number): ActionStep => ({ method: 'PATCH', url: `/api/orders/${orderId}`, body: { cardId } });
const resetStep = (txnId: number): ActionStep => ({ method: 'PATCH', url: rowUrl(txnId), body: { action: 'reset' } });

function sub<T>(items: T[], min: number, max: number): T[][] {
  const out: T[][] = [];
  const go = (start: number, cur: T[]) => {
    if (cur.length >= min) out.push([...cur]);
    if (cur.length >= max) return;
    for (let i = start; i < items.length; i++) { cur.push(items[i]); go(i + 1, cur); cur.pop(); }
  };
  go(0, []);
  return out;
}

export function auditLinks(inp: AuditInput): Finding[] {
  const { cardLastFours, today } = inp;
  const acctById = new Map(inp.accounts.map(a => [a.id, a]));
  const txnById = new Map(inp.txns.map(t => [t.id, t]));
  const linksByTxn = new Map<number, AuditLink[]>();
  for (const l of inp.links) (linksByTxn.get(l.txnId) ?? linksByTxn.set(l.txnId, []).get(l.txnId)!).push(l);
  const returnById = new Map(inp.returns.map(r => [r.id, r]));
  const returnsOf = new Map<number, AuditReturn[]>();
  for (const r of inp.returns) (returnsOf.get(r.orderId) ?? returnsOf.set(r.orderId, []).get(r.orderId)!).push(r);

  // Per order: what its linked charge rows add up to, and how many rows.
  const chargedBy = new Map<number, number>(), chargeRows = new Map<number, number>();
  for (const l of inp.links) if (l.kind === 'order_charge') {
    chargedBy.set(l.refId, (chargedBy.get(l.refId) ?? 0) + l.amountCents);
    chargeRows.set(l.refId, (chargeRows.get(l.refId) ?? 0) + 1);
  }
  const allOrders: AuditOrder[] = inp.orders.map(o => ({ ...o, linkedCents: chargedBy.get(o.id) ?? 0 }));
  const orderById = new Map(allOrders.map(o => [o.id, o]));
  // Suggestions and misses never involve an order a rule ignores.
  const orders = allOrders.filter(o => !o.ignoredByRule);
  const refundedBy = new Map<number, number>(); // return id -> linked refund cents
  for (const l of inp.links) if (l.kind === 'order_refund') refundedBy.set(l.refId, (refundedBy.get(l.refId) ?? 0) + l.amountCents);

  const cardOf = (a: AuditAccount | undefined): number | null => {
    if (!a) return null;
    if (a.creditCardId != null) return a.creditCardId;
    if (a.last4 != null) for (const [id, fours] of cardLastFours) if (fours.has(a.last4)) return id;
    for (const [id, fours] of cardLastFours) if (fours.has(tieToken(a.id))) return id;
    return null;
  };
  const cardOfTxn = (t: AuditTxn) => cardOf(acctById.get(t.accountId));
  // match.ts sameCard: the account's card link, or its last4 among the card's last fours. Card records sharing a last4 are one card here.
  const onCard = (o: AuditOrder, accountId: number): boolean => {
    const a = acctById.get(accountId);
    return !!a && o.cardId != null && (a.creditCardId === o.cardId || (a.last4 != null && (cardLastFours.get(o.cardId)?.has(a.last4) ?? false)) || (cardLastFours.get(o.cardId)?.has(tieToken(a.id)) ?? false));
  };
  const dayOf = (o: AuditOrder) => o.day ?? o.orderDate;
  const isOpen = (t: AuditTxn) => t.matchStatus === 'unmatched' || t.matchStatus === 'suggested';
  const tag = (o: AuditOrder) => `order #${o.id}`;
  // One line per charge linked to the order: day, account, amount. The card must say this itself, not send the owner to the order page.
  const chargeLines = (orderId: number) => inp.links.filter(l => l.kind === 'order_charge' && l.refId === orderId).map(l => {
    const t = txnById.get(l.txnId);
    return `  ${t?.postedDate ?? 'unknown day'}, ${acctById.get(t?.accountId ?? -1)?.name ?? 'unknown account'}, ${fmtCents(l.amountCents)}`;
  }).join('\n');

  // "Refunded" everywhere on a card means bank credits linked to the order: its returns' refund links plus its cancel refunds (credits only).
  const refundedOf = (orderId: number) => (returnsOf.get(orderId) ?? []).reduce((n, r) => n + Math.max(0, refundedBy.get(r.id) ?? 0), 0)
    + inp.links.filter(l => l.kind === 'order_cancel_refund' && l.refId === orderId && l.amountCents > 0).reduce((n, l) => n + l.amountCents, 0);

  const fingerprint = (txnIds: number[], orderIds: number[], returnIds: number[]): string => {
    const parts: string[] = [];
    for (const id of txnIds) {
      const t = txnById.get(id);
      parts.push(`t${id}:${t?.matchStatus}:${t?.amountCents}:${(linksByTxn.get(id) ?? []).map(l => `${l.kind}/${l.refId}/${l.amountCents}`).sort().join(',')}`);
    }
    for (const id of orderIds) { const o = orderById.get(id); parts.push(`o${id}:${o?.cardId}:${o?.cancelled}:${o?.linkedCents}:${o ? expectedChargeCents(o).min : ''}`); }
    for (const id of returnIds) { const r = returnById.get(id); parts.push(`r${id}:${r?.status}:${r?.refundCents}:${refundedBy.get(id) ?? 0}`); }
    return createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 16);
  };

  const out: Finding[] = [];
  const seen = new Set<string>();
  const add = (f: Omit<Finding, 'key' | 'fingerprint' | 'severity' | 'actions' | 'accountIds' | 'returnIds' | 'orderIds' | 'txnIds'> & Partial<Pick<Finding, 'txnIds' | 'orderIds' | 'returnIds' | 'accountIds'>> & { severity: Severity; actions?: AuditAction[] }) => {
    const txnIds = [...new Set(f.txnIds ?? [])].sort((a, b) => a - b);
    const orderIds = [...new Set(f.orderIds ?? [])].sort((a, b) => a - b);
    const returnIds = [...new Set(f.returnIds ?? [])].sort((a, b) => a - b);
    const accountIds = [...new Set([...(f.accountIds ?? []), ...txnIds.map(i => txnById.get(i)?.accountId).filter((x): x is number => x != null)])].sort((a, b) => a - b);
    const key = `${f.kind}:${f.code}:t${txnIds.join('.')}:o${orderIds.join('.')}:r${returnIds.join('.')}:a${f.kind === 'no_ledger' ? accountIds.join('.') : ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({
      kind: f.kind, code: f.code, severity: f.severity, key, fingerprint: fingerprint(txnIds, orderIds, returnIds),
      txnIds, orderIds, returnIds, accountIds, reason: f.reason,
      actions: [...(f.actions ?? []), { label: 'Mark reviewed', dismiss: true, steps: [{ method: 'POST', url: '/api/books/bank/audit/dismiss', body: { key } }] }],
    });
  };

  const fits = (o: AuditOrder, amt: number): boolean => {
    const r = remainingChargeCents(o);
    if (r.min <= FIT_TOL) return false;
    return r.exact ? Math.abs(amt - r.min) <= FIT_TOL : amt >= r.min - FIT_TOL && amt <= r.max + FIT_TOL;
  };
  const exactFit = (o: AuditOrder, amt: number) => { const r = remainingChargeCents(o); return r.min > 0 && Math.abs(amt - r.min) <= FIT_TOL; };
  const inWindow = (o: AuditOrder, t: AuditTxn) => { const d = dayDiff(dayOf(o), t.postedDate); return d >= 0 && d <= HIDDEN_MAX_DAYS; };
  const plausible = (o: AuditOrder, t: AuditTxn) => !namesOtherShop(o.platform, t.description);

  // ---- integrity ----
  for (const t of inp.txns) {
    const ls = linksByTxn.get(t.id) ?? [];
    const abs = Math.abs(t.amountCents);
    if (t.matchStatus === 'matched' && ls.length === 0) add({ kind: 'integrity', code: 'matched_no_links', severity: 'problem', txnIds: [t.id], reason: 'The row says matched but has no links.', actions: [{ label: 'Reset the row', steps: [resetStep(t.id)] }] });
    if (isOpen(t) && ls.length > 0) add({ kind: 'integrity', code: 'open_with_links', severity: 'problem', txnIds: [t.id], reason: 'The row is open but still holds links.', actions: [{ label: 'Reset the row', steps: [resetStep(t.id)] }] });
    if (ls.length > 0) {
      // A payout shortfall link sits on top of the row amount, not inside it (dedupe.ts linksOffAmount).
      const sum = ls.filter(l => l.kind !== 'payout_shortfall').reduce((s, l) => s + l.amountCents, 0);
      if (sum !== abs) add({ kind: 'integrity', code: sum > abs ? 'links_exceed_row' : 'links_short', severity: 'problem', txnIds: [t.id], reason: sum > abs ? 'Its links add up to more than the row.' : 'Its links add up to less than the row.', actions: [{ label: 'Reset the row', steps: [resetStep(t.id)] }] });
    }
    for (const l of ls) {
      if ((DEBIT_ONLY.has(l.kind) && t.amountCents > 0) || (CREDIT_ONLY.has(l.kind) && t.amountCents < 0)) {
        add({ kind: 'integrity', code: 'sign_kind', severity: 'problem', txnIds: [t.id], reason: `A ${l.kind.replace(/_/g, ' ')} link sits on a ${t.amountCents > 0 ? 'credit' : 'debit'}.`, actions: [{ label: 'Reset the row', steps: [resetStep(t.id)] }] });
      }
      if (l.kind === 'order_charge' && !orderById.has(l.refId)) add({ kind: 'integrity', code: 'dangling_order', severity: 'problem', txnIds: [t.id], reason: 'It is linked to an order that no longer exists.', actions: [{ label: 'Reset the row', steps: [resetStep(t.id)] }] });
      if (l.kind === 'personal' && l.refId > 0 && !orderById.has(l.refId)) add({ kind: 'integrity', code: 'dangling_order', severity: 'problem', txnIds: [t.id], reason: 'It is linked to an order that no longer exists.', actions: [{ label: 'Reset the row', steps: [resetStep(t.id)] }] });
      if (l.kind === 'commission' && inp.commissionIds && !inp.commissionIds.has(l.refId)) add({ kind: 'integrity', code: 'dangling_commission', severity: 'problem', txnIds: [t.id], reason: 'It is linked to a commission that no longer exists.', actions: [{ label: 'Reset the row', steps: [resetStep(t.id)] }] });
      if (l.kind === 'order_refund' && !returnById.has(l.refId)) add({ kind: 'integrity', code: 'dangling_return', severity: 'problem', txnIds: [t.id], reason: 'It is linked to a return that no longer exists.', actions: [{ label: 'Reset the row', steps: [resetStep(t.id)] }] });
      if (l.kind === 'transfer') {
        const other = txnById.get(l.refId);
        if (!other) add({ kind: 'integrity', code: 'dangling_transfer', severity: 'problem', txnIds: [t.id], reason: 'Its transfer partner row no longer exists.', actions: [{ label: 'Reset the row', steps: [resetStep(t.id)] }] });
        else if (!(linksByTxn.get(other.id) ?? []).some(x => x.kind === 'transfer' && x.refId === t.id)) {
          add({ kind: 'integrity', code: 'one_sided_transfer', severity: 'problem', txnIds: [t.id, other.id], reason: 'A transfer is linked on one side only.', actions: [{ label: 'Reset the row', steps: [resetStep(t.id)] }] });
        }
      }
    }
  }

  // ---- cancelled but charged, over-charged ----
  for (const o of allOrders) {
    const charged = chargedBy.get(o.id) ?? 0;
    if (charged <= 0) continue;
    const holders = inp.links.filter(l => l.kind === 'order_charge' && l.refId === o.id).map(l => l.txnId);
    if (o.cancelled) {
      // A partial refund does not clear it.
      const refundedCents = refundedOf(o.id);
      if (refundedCents < charged - OVER_TOL) add({ kind: 'cancelled_charged', code: 'cancelled_charged', severity: 'problem', txnIds: holders, orderIds: [o.id], reason: `${tag(o)} is cancelled but still charged: ${fmtCents(charged)} charged, ${fmtCents(refundedCents)} refunded so far. Link the refund credit when it posts, or ask the shop for it.\n${chargeLines(o.id)}` });
      continue;
    }
    const e = expectedChargeCents(o);
    if (charged > e.max + OVER_TOL) {
      add({ kind: 'overcharged', code: (chargeRows.get(o.id) ?? 0) >= 2 ? 'double' : 'over', severity: 'problem', txnIds: holders, orderIds: [o.id], reason: `${tag(o)} is charged more than it is worth: the order is ${e.exact ? fmtCents(e.max) : `${fmtCents(e.min)} before tax, at most ${fmtCents(e.max)} with tax`}, the linked charges total ${fmtCents(charged)} (${fmtCents(charged - e.max)} over${e.exact ? '' : ' even with the most tax'}). Unlink the wrong charge from its row, or ask the shop for the difference.\n${chargeLines(o.id)}` });
    }
  }

  // ---- cross-card links ----
  for (const l of inp.links) {
    if (l.kind !== 'order_charge') continue;
    const t = txnById.get(l.txnId), o = orderById.get(l.refId);
    if (!t || !o || o.cardId == null) continue;
    const c = cardOfTxn(t);
    if (c != null && !onCard(o, t.accountId)) {
      add({ kind: 'cross_card', code: 'cross_card', severity: 'check', txnIds: [t.id], orderIds: [o.id], reason: `The charge is on a different card than ${tag(o)}.`,
        actions: [{ label: 'Set the order to the charged card', steps: [cardStep(o.id, c)] }] });
    }
  }

  // ---- rows hidden as Personal / ignored / a move that fit an order with no charge ----
  const orderHasNoCharge = (o: AuditOrder) => !o.cancelled && !orderCovered(o);
  for (const t of inp.txns) {
    if (t.amountCents >= 0 || t.pending || t.matchStatus === 'unmatched' || t.matchStatus === 'suggested') continue;
    const ls = linksByTxn.get(t.id) ?? [];
    // A duplicate the dedupe pass ignored is not a hidden charge: linking it would count the charge twice.
    if (ls.length === 0 || ls.some(l => l.matchedBy === 'dedupe') || !ls.every(l => HIDING_KINDS.has(l.kind) && (l.kind !== 'personal' || l.refId === 0))) continue;
    const c = cardOfTxn(t);
    if (c == null) continue;
    const amt = -t.amountCents;
    const cands = orders.filter(o => orderHasNoCharge(o) && onCard(o, t.accountId) && inWindow(o, t) && plausible(o, t) && fits(o, amt));
    const exact = cands.filter(o => exactFit(o, amt));
    const pick = exact.length > 0 ? exact : cands.length === 1 ? cands : [];
    for (const o of pick) {
      add({ kind: 'hidden_fit', code: exact.length > 0 ? 'exact' : 'only', severity: 'check', txnIds: [t.id], orderIds: [o.id],
        reason: `This ${ls[0].kind === 'ignore' ? 'ignored' : ls[0].kind === 'personal' ? 'Personal' : 'moved'} row ${exact.length > 0 ? 'fits' : 'is the only fit for'} ${tag(o)}, which has no charge.`,
        actions: [{ label: `Link to ${tag(o)}`, steps: [resetStep(t.id), linkStep(t.id, o.id)] }] });
    }
  }

  // ---- open debits: split, cross-card fit, double, unexplained ----
  const openDebits = inp.txns.filter(t => t.amountCents < 0 && !t.pending && isOpen(t));
  const explained = new Set<number>();
  const byAccount = new Map<number, AuditTxn[]>();
  for (const t of openDebits) (byAccount.get(t.accountId) ?? byAccount.set(t.accountId, []).get(t.accountId)!).push(t);
  // Open rows by physical card (accounts of one card, or card records sharing a last4, pool together): a split shipment can post on either.
  const cardKey = (accountId: number) => { const a = acctById.get(accountId); return a?.last4 != null ? `l${a.last4}` : a?.creditCardId != null ? `c${a.creditCardId}` : null; };
  const byCard = new Map<string, AuditTxn[]>();
  for (const t of openDebits) { const k = cardKey(t.accountId); if (k) (byCard.get(k) ?? byCard.set(k, []).get(k)!).push(t); }

  // Split charges: 2+ open rows on one account adding up to one order.
  const inGroup = new Set<number>();
  for (const rows of byCard.values()) {
    for (const o of orders) {
      if (!orderHasNoCharge(o) || o.cardId == null) continue;
      const r = remainingChargeCents(o);
      // Every row must pass the link guard on its own account: pooled rows can sit on accounts the order's card does not own.
      const cand = rows.filter(t => onCard(o, t.accountId) && inWindow(o, t) && plausible(o, t) && -t.amountCents < r.min - FIT_TOL).slice(0, MAX_SPLIT_ROWS);
      for (const set of sub(cand, 2, 3)) {
        const sum = set.reduce((s, t) => s - t.amountCents, 0);
        if (Math.abs(sum - r.min) > FIT_TOL) continue;
        const days = set.map(t => t.postedDate).sort();
        if (dayDiff(days[0], days[days.length - 1]) > HIDDEN_MAX_DAYS) continue;
        for (const t of set) { inGroup.add(t.id); explained.add(t.id); }
        add({ kind: 'split_charge', code: 'rows', severity: 'check', txnIds: set.map(t => t.id), orderIds: [o.id],
          reason: `${set.length} open rows add up to ${tag(o)}: it was charged in pieces.`,
          actions: [{ label: `Link all ${set.length} to ${tag(o)}`, steps: set.map(t => linkStep(t.id, o.id)) }] });
        break;
      }
    }
  }
  // A row equal to k of Q units (an order charged per shipment).
  for (const [accountId, rows] of byAccount) {
    const c = cardOf(acctById.get(accountId));
    if (c == null) continue;
    for (const t of rows) {
      if (inGroup.has(t.id)) continue;
      for (const o of orders) {
        if (!onCard(o, accountId) || !orderHasNoCharge(o) || (o.linkedCents ?? 0) !== 0 || o.units < 2 || !inWindow(o, t) || !plausible(o, t)) continue;
        const e = expectedChargeCents(o);
        if (!e.exact) continue;
        for (let k = 1; k < o.units; k++) {
          if (Math.abs(-t.amountCents - Math.round((e.min * k) / o.units)) > 2) continue;
          explained.add(t.id);
          add({ kind: 'split_charge', code: 'part', severity: 'check', txnIds: [t.id], orderIds: [o.id],
            reason: `This row is ${k} of ${o.units} units of ${tag(o)}: the rest is not charged yet.`,
            actions: [{ label: `Link to ${tag(o)}`, steps: [linkStep(t.id, o.id)] }] });
          break;
        }
      }
    }
  }

  // Cross-card exact fit, and a second charge on an order that is already paid.
  for (const t of openDebits) {
    const c = cardOfTxn(t);
    if (c == null) continue;
    const amt = -t.amountCents;
    const sameFit = orders.some(o => !o.cancelled && onCard(o, t.accountId) && inWindow(o, t) && plausible(o, t) && fits(o, amt));
    if (!sameFit) {
      for (const o of orders) {
        if (o.cancelled || o.cardId == null || onCard(o, t.accountId) || !inWindow(o, t) || !plausible(o, t) || !exactFit(o, amt)) continue;
        explained.add(t.id);
        add({ kind: 'cross_card_fit', code: 'cross_card_fit', severity: 'check', txnIds: [t.id], orderIds: [o.id],
          reason: `This debit fits ${tag(o)} exactly, but that order is on another card.`,
          actions: [{ label: `Set ${tag(o)} to this card and link`, steps: [cardStep(o.id, c), linkStep(t.id, o.id)] }] });
      }
    }
    for (const o of orders) {
      if (o.cancelled || !onCard(o, t.accountId) || !orderCovered(o) || !inWindow(o, t) || !plausible(o, t)) continue;
      const e = expectedChargeCents(o);
      if (Math.abs(amt - e.min) > FIT_TOL) continue;
      // Not a second charge when the descriptor names another order, or another unpaid order fits the row.
      if (namesOtherOrder(o.orderNumber, o.platform, t.description) || sameFit) continue;
      explained.add(t.id);
      add({ kind: 'overcharged', code: 'double', severity: 'problem', txnIds: [t.id], orderIds: [o.id],
        reason: `This debit is a second charge for ${tag(o)}, which is already paid in full.` });
    }
  }

  // Two orders adding up to one row.
  for (const t of openDebits) {
    const c = cardOfTxn(t);
    if (c == null || explained.has(t.id)) continue;
    const amt = -t.amountCents;
    const cand = orders.filter(o => orderHasNoCharge(o) && onCard(o, t.accountId) && inWindow(o, t) && plausible(o, t) && remainingChargeCents(o).min < amt);
    outer: for (let i = 0; i < cand.length; i++) for (let j = i + 1; j < cand.length; j++) {
      const a = remainingChargeCents(cand[i]), b = remainingChargeCents(cand[j]);
      if (Math.abs(a.min + b.min - amt) > FIT_TOL) continue;
      explained.add(t.id);
      const exactSum = a.min + b.min === amt;
      add({ kind: 'split_charge', code: 'two_orders', severity: 'check', txnIds: [t.id], orderIds: [cand[i].id, cand[j].id],
        reason: `This debit equals #${cand[i].id} and #${cand[j].id} together.`,
        actions: exactSum ? [{ label: `Split across #${cand[i].id} and #${cand[j].id}`, steps: [{ method: 'PATCH', url: rowUrl(t.id), body: { action: 'split', parts: [{ cents: a.min, kind: 'order', orderId: cand[i].id }, { cents: b.min, kind: 'order', orderId: cand[j].id }] } }] }] : [] });
      break outer;
    }
  }

  // ---- refunds not linked ----
  const refundedReturnsOf = (o: AuditOrder) => (returnsOf.get(o.id) ?? []).filter(r => r.status === 'refunded');
  const creditCovered = new Set<number>(); // orders whose missing refund a credit-side finding already names
  for (const t of inp.txns) {
    if (t.amountCents <= 0 || t.pending || !isOpen(t) || t.matchStatus === 'suggested') continue;
    const c = cardOfTxn(t);
    if (c == null) continue;
    const amt = t.amountCents;
    for (const o of orders) {
      if (!onCard(o, t.accountId)) continue;
      const charged = o.linkedCents ?? 0;
      const rs = refundedReturnsOf(o);
      const matchesCharge = charged > 0 && Math.abs(charged - amt) <= FIT_TOL;
      const ret = rs.find(r => Math.abs(r.refundCents - amt) <= FIT_TOL && (refundedBy.get(r.id) ?? 0) === 0);
      if (!matchesCharge && !ret) continue;
      const d = dayDiff(dayOf(o), t.postedDate);
      if (d < 0 || d > REFUND_MAX_DAYS) continue;
      creditCovered.add(o.id);
      add({ kind: 'refund_unlinked', code: ret ? 'credit_with_return' : 'credit_no_return', severity: 'check', txnIds: [t.id], orderIds: [o.id], returnIds: ret ? [ret.id] : [],
        reason: ret ? `This credit matches the refund of ${tag(o)}'s return but is not linked.` : `This credit equals the charge of ${tag(o)} but is not linked to any return.`,
        actions: ret ? [{ label: 'Link to the return', steps: [{ method: 'PATCH', url: rowUrl(t.id), body: { action: 'link', orderId: o.id, returnId: ret.id } }] }] : [] });
    }
  }
  for (const r of inp.returns) {
    if (r.status !== 'refunded' || r.refundCents <= 0 || (refundedBy.get(r.id) ?? 0) > 0) continue;
    const o = orderById.get(r.orderId);
    if (!o || creditCovered.has(o.id)) continue;
    // A refund that posted before the card's bank history starts cannot have been imported: informational, not a miss.
    const start = o.cardId != null ? inp.feedStart.get(o.cardId) : null;
    // No stored refund date: the refund came after the order, so only an order old enough that even the latest plausible refund
    // (order + REFUND_MAX_DAYS) predates the feed start can be called "before history"; otherwise it stays a check.
    const beforeHistory = !!start && (r.refundedDay ? r.refundedDay < start : dayDiff(dayOf(o), start) > REFUND_MAX_DAYS);
    if (beforeHistory) {
      add({ kind: 'refund_unlinked', code: 'return_before_history', severity: 'info', orderIds: [o.id], returnIds: [r.id],
        reason: `The return on ${tag(o)}: refunded ${r.refundedDay ?? `on an unknown date (not stored; at the latest about ${REFUND_MAX_DAYS} days after the order)`}, before this card's bank history starts (${start}). Upload an older statement (Books > Bank > import OFX/QFX) to link it, or dismiss.` });
      continue;
    }
    add({ kind: 'refund_unlinked', code: 'return_no_link', severity: 'check', orderIds: [o.id], returnIds: [r.id], reason: `The return on ${tag(o)} is marked refunded but no bank credit is linked to it${!r.refundedDay && start ? ' (the refund date is not stored, so it may have posted after this card\'s bank history starts)' : ''}.` });
  }

  // ---- uncharged orders whose card is imported ----
  const named = new Set(out.flatMap(f => f.orderIds));
  const unch = findUncharged(
    orders.filter(o => !named.has(o.id)).map(o => ({ ...o, item: o.item ?? null })),
    chargedBy, inp.feedStart, inp.goLive, today,
  );
  // An order whose only candidate charge is still pending is waiting, not missing (same gates as the list: window, go-live, feed start).
  const pendingDebits = inp.txns.filter(t => t.pending && t.amountCents < 0);
  const orderOf = new Map(orders.map(o => [o.id, o]));
  const isPending = (o: AuditOrder) => {
    if (!orderHasNoCharge(o)) return false;
    const pool = pendingDebits.filter(t => onCard(o, t.accountId) && inWindow(o, t) && plausible(o, t));
    return sub(pool, 1, 3).some(set => fits(o, set.reduce((x, t) => x - t.amountCents, 0)));
  };
  for (const u of unch.rows) {
    const po = orderOf.get(u.orderId);
    if (po && isPending(po)) continue; // resolves itself when the charge posts: nothing for the owner to do
    if (u.status === 'none' || !po) { add({ kind: 'uncharged_imported', code: u.status, severity: 'check', orderIds: [u.orderId], reason: `order #${u.orderId} has no card charge, though its card is imported.` }); continue; }
    const missing = u.expectedCents - u.chargedCents;
    // An open row on the order's card that is the missing piece: offer to link it, like the split card does. Closest to the missing amount first.
    const inLate = (o: AuditOrder, t: AuditTxn) => (d => d >= 0 && d <= LATE_CHARGE_MAX_DAYS)(dayDiff(dayOf(o), t.postedDate));
    const rest = inp.txns.filter(t => t.amountCents < 0 && !t.pending && isOpen(t) && onCard(po, t.accountId) && plausible(po, t) && fits(po, -t.amountCents) && inLate(po, t))
      .sort((x, y) => Math.abs(-x.amountCents - missing) - Math.abs(-y.amountCents - missing) || x.postedDate.localeCompare(y.postedDate)).slice(0, 3);
    // Another short order on the same card that a row fits too: the owner has to pick.
    const shared = new Set(rest.flatMap(t => unch.rows.filter(x => x.status === 'short' && x.orderId !== po.id).map(x => orderOf.get(x.orderId))
      .filter((x): x is AuditOrder => !!x && onCard(x, t.accountId) && fits(x, -t.amountCents) && inLate(x, t)).map(x => x.id)));
    const refunded = refundedOf(po.id);
    const rowText = (t: AuditTxn) => `${t.postedDate}, ${acctById.get(t.accountId)?.name ?? 'unknown account'}, ${fmtCents(-t.amountCents)}`;
    const why = rest.length > 0 ? `Likely the rest: ${rest.length === 1 ? 'an open bank row' : 'open bank rows'} ${expectedChargeCents(po).exact ? 'of the right amount' : 'that fit the missing amount with tax'} (${rest.map(rowText).join('; ')}) not linked yet.${shared.size > 0 ? ` ${rest.length === 1 ? 'It' : 'They'} also fit ${[...shared].map(id => `order #${id}`).join(', ')}, so check which order it belongs to before linking.` : ''} Link it below.`
      : refunded > 0 ? `A refund of ${fmtCents(refunded)} is linked to it: if an item was cancelled before it was charged, the order's amount is too high and the charge is right. Fix the order's amount, or Mark reviewed.`
      : `No open bank row of ${fmtCents(missing)} exists on its card, so the rest is not charged yet, or a gift card or promo paid it. If a gift card or promo paid it, Mark reviewed; otherwise wait for the charge.`;
    add({ kind: 'uncharged_imported', code: 'short', severity: 'check', orderIds: [u.orderId], // the candidate rows stay out of txnIds: they feed the dismiss key, and a dismissal must hold when an unrelated row appears
      reason: `order #${u.orderId} is charged short: its amount is ${fmtCents(u.expectedCents)}${expectedChargeCents(po).exact ? '' : ' before tax'}, the linked charges total ${fmtCents(u.chargedCents)}, ${fmtCents(missing)} is missing.\n${chargeLines(u.orderId)}\n${why}`,
      actions: rest.map(t => ({ label: `Link ${rowText(t)} to ${tag(po)}`, steps: [linkStep(t.id, po.id)] })) });
  }

  // ---- accounts with rows but no ledger account ----
  const rowsOf = new Map<number, number>();
  for (const t of inp.txns) if (!t.pending) rowsOf.set(t.accountId, (rowsOf.get(t.accountId) ?? 0) + 1);
  for (const a of inp.accounts) {
    if (a.hidden || a.creditCardId != null || a.ledgerAccountId != null || (rowsOf.get(a.id) ?? 0) === 0) continue;
    add({ kind: 'no_ledger', code: 'no_ledger', severity: 'problem', accountIds: [a.id], reason: `"${a.name}" has rows but no ledger account, so they never reach the books.` });
  }

  // ---- unexplained charges ----
  const credits = inp.txns.filter(t => t.amountCents > 0);
  for (const t of openDebits) {
    if (explained.has(t.id) || t.matchStatus === 'suggested') continue;
    const a = acctById.get(t.accountId);
    if (!a || a.hidden || cardOf(a) == null) continue;
    if (dayDiff(t.postedDate, today) < UNEXPLAINED_MIN_DAYS) continue;
    const shop = retailerHit2(t.description) != null || orders.some(o => retailerHit(o.platform, t.description));
    if (!shop) continue;
    const amt = -t.amountCents;
    // Any order at all that the amount fits, in a wide window: the matcher or the owner can place it.
    const wide = allOrders.some(o => !o.cancelled && fits(o, amt) && (d => d >= WIDE_MIN_DAYS && d <= WIDE_MAX_DAYS)(dayDiff(dayOf(o), t.postedDate)));
    if (wide) continue;
    const reversed = credits.some(x => x.accountId === t.accountId && x.amountCents === amt && Math.abs(dayDiff(t.postedDate, x.postedDate)) <= REVERSAL_DAYS);
    if (reversed) continue;
    add({ kind: 'unexplained', code: 'unexplained', severity: 'problem', txnIds: [t.id],
      reason: `A shop charge posted ${t.postedDate} is still open after ${UNEXPLAINED_MIN_DAYS}+ days and no order fits it.` });
  }

  const rank = (f: Finding) => (f.kind === 'unexplained' ? 0 : f.severity === 'problem' ? 1 : 2);
  return out.sort((a, b) => rank(a) - rank(b) || a.key.localeCompare(b.key));
}

/** Drop the findings whose key was dismissed and whose data has not changed since. */
export function applyDismissals(findings: Finding[], dismissed: Map<string, string>): Finding[] {
  return findings.filter(f => { const d = dismissed.get(f.key); return d === undefined || !fingerprintHolds(d, f.fingerprint); });
}

/**
 * Whether a fingerprint recorded earlier (a dismissal, a push already told) still covers the finding as it stands now. Most findings
 * use an opaque hash: covered only while it is unchanged. A group check writes `w2:<severity rank>:<name>=<n>,...`: covered until it
 * gets worse (severity up, or ANY named number above the one recorded, each judged on its own); getting better never un-covers it.
 * Anything unreadable is not covered.
 */
export function fingerprintHolds(recorded: string, current: string): boolean {
  if (recorded === current) return true;
  const r = parseWorse(recorded), c = parseWorse(current);
  if (r == null || c == null || c.rank > r.rank) return false;
  for (const [name, n] of c.worse) if (n > (r.worse.get(name) ?? 0)) return false;
  return true;
}
const parseWorse = (fp: string): { rank: number; worse: Map<string, number> } | null => {
  const m = /^w2:(\d+):(.*)$/.exec(fp);
  if (!m) return null;
  const worse = new Map<string, number>();
  for (const part of m[2].split(',').filter(Boolean)) {
    const kv = /^([a-z]+)=(\d+)$/i.exec(part);
    if (!kv) return null;
    worse.set(kv[1], Number(kv[2]));
  }
  return { rank: Number(m[1]), worse };
};

export type AuditCounts = { unexplained: number; problems: number; checks: number };
export function auditCounts(findings: Finding[]): AuditCounts {
  const unexplained = findings.filter(f => f.kind === 'unexplained').length;
  return { unexplained, problems: findings.filter(f => f.severity === 'problem' && f.kind !== 'unexplained').length, checks: findings.filter(f => f.severity === 'check').length };
}
