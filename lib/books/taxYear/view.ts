// The 2026 view, pure part: which events belong to the year, what is unexplained, and the questions the figures leave open.
import { type OrderForBooks, cbTriple, eventsReached, orderDay } from '../orderPostings.ts';
import { type Evidence, type StampRow, datedEvents } from '../stamps.ts';

export const TAX_YEAR = 2026;
export const YEAR_START = `${TAX_YEAR}-01-01`;
export const YEAR_END = `${TAX_YEAR}-12-31`;
const AFTER = `${TAX_YEAR + 1}-01-01`;

/** What the frozen year-end record says about an order: still on hand, or sold and not paid. */
export type YearEndState = { held: ReadonlySet<number>; owed: ReadonlySet<number> };

/**
 * The events of every order with the day each is booked on. A date from the data or a trusted stamp wins. An event with no date: after
 * year end when the frozen year-end record shows the order was still on hand (sold, lost) or still owed (paid); else the order's own
 * day, counted as estimated. Trial stamps are never used (stamps.ts).
 */
export function yearEvents(
  orders: readonly OrderForBooks[],
  i: { stamps: Map<number, StampRow[]>; evidence: Map<number, Evidence>; goLives: ReadonlySet<string>; now: Date; yearEnd: YearEndState | null },
): { events: Map<number, Map<string, string>>; estimated: Map<number, string[]>; conflicts: { orderId: number; event: string; date: string }[] } {
  const events = new Map<number, Map<string, string>>(), estimated = new Map<number, string[]>();
  const conflicts: { orderId: number; event: string; date: string }[] = [];
  for (const o of orders) {
    const ev = datedEvents(o, i.stamps.get(o.id) ?? [], i.evidence.get(o.id), i);
    const held = i.yearEnd?.held.has(o.id) ?? false, owed = i.yearEnd?.owed.has(o.id) ?? false;
    const later = (e: string) => (e === 'sold' || e === 'lost') ? held : e === 'paid' ? held || owed : false;
    for (const [e, d] of ev) if (later(e) && d <= YEAR_END) conflicts.push({ orderId: o.id, event: e, date: d });
    for (const e of eventsReached(o, i.now, ev)) {
      if (ev.has(e)) continue;
      ev.set(e, later(e) ? AFTER : orderDay(o));
      if (!later(e)) (estimated.get(o.id) ?? estimated.set(o.id, []).get(o.id)!).push(e);
    }
    // Paid no earlier than sold, and a sale not later than its payment.
    const sold = ev.get('sold'), paid = ev.get('paid');
    if (sold && paid && paid < sold) ev.set('paid', sold);
    const c = cbTriple(o);
    ev.set(`cb:0:${c.cb}:${c.pc}:${c.ax}`, orderDay(o) < YEAR_START ? `${TAX_YEAR - 1}-12-31` : orderDay(o));
    events.set(o.id, ev);
  }
  return { events, estimated, conflicts };
}

export type YearBankRow = {
  id: number; accountId: number; accountName: string; mapped: boolean; postedDate: string; amountCents: number; description: string;
  pending: boolean; matchStatus: string; links: { kind: string; amountCents: number; note: string | null }[];
};
export type Unexplained = { id: number; accountId: number; accountName: string; postedDate: string; amountCents: number; description: string; reason: string };

/** Bank rows of the year that nothing explains, or that the books cannot use yet. */
export function unexplainedRows(rows: readonly YearBankRow[]): Unexplained[] {
  const out: Unexplained[] = [];
  for (const r of rows) {
    if (r.postedDate < YEAR_START || r.postedDate > YEAR_END) continue;
    const linked = r.links.filter(l => l.kind !== 'payout_shortfall').reduce((s, l) => s + l.amountCents, 0);
    const owing = r.links.some(l => l.kind === 'payout_shortfall' && !/^shortfall:(fee|returns)$/.test(l.note ?? ''));
    const reason = r.pending ? 'Still pending at the bank'
      : r.matchStatus === 'ignored' ? null
        : r.matchStatus === 'unmatched' ? 'Nothing explains it'
          : r.matchStatus === 'suggested' ? 'The app has a suggestion nobody accepted'
            : r.links.length === 0 ? 'Marked explained, but with no link'
              : Math.abs(linked - Math.abs(r.amountCents)) > 0 ? 'The parts it is linked to do not add up to the row'
                : owing ? 'A payout was short and the reason is not set'
                  : !r.mapped ? 'Explained, but its account is not set up in the books, so it posts nothing' : null;
    if (reason) out.push({ id: r.id, accountId: r.accountId, accountName: r.accountName, postedDate: r.postedDate, amountCents: r.amountCents, description: r.description, reason });
  }
  return out.sort((a, b) => a.postedDate.localeCompare(b.postedDate) || a.id - b.id);
}

export type Coverage = { accountId: number; name: string; first: string | null; last: string | null; rows: number; open: number; gap: string | null };
/** How much of the year each account's rows cover. */
export function coverage(accounts: readonly { id: number; name: string; closedOn: string | null }[], rows: readonly YearBankRow[], open: readonly Unexplained[]): Coverage[] {
  return accounts.map(a => {
    const mine = rows.filter(r => r.accountId === a.id && r.postedDate >= YEAR_START && r.postedDate <= YEAR_END).map(r => r.postedDate).sort();
    const first = mine[0] ?? null, last = mine[mine.length - 1] ?? null;
    const early = first != null && first > `${TAX_YEAR}-01-31`, late = last != null && last < `${TAX_YEAR}-12-01` && !a.closedOn;
    return { accountId: a.id, name: a.name, first, last, rows: mine.length, open: open.filter(o => o.accountId === a.id).length, gap: first == null ? `No ${TAX_YEAR} rows` : early && late ? 'Rows missing at both ends of the year?' : early ? `Nothing before ${first}` : late ? `Nothing after ${last}` : null };
  });
}

/** What the owner said about goods held on January 1 that no order in the app covers. Kept as its own setting, never in the books. */
export type InventoryAnswer = { /** Everything on hand on January 1, at cost, tracked orders included. */ startCents: number | null; /** Of the part no order covers: what was still there on December 31. */ untrackedLeftCents: number | null };
export const NO_ANSWER: InventoryAnswer = { startCents: null, untrackedLeftCents: null };

export type Question = { key: string; label: string; detail: string };
