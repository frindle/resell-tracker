// Which stored event stamps (OrderEventDate) can be believed. Pure: no database.
//
// The reconciler writes a stamp the first time it sees an event, and buildOpening / reconcileOrders reuse it for ever. A trial run
// of the books leaves stamps that are not real dates, and they would decide what the real opening carries:
//   inferred     no real date existed: go-live minus a day (flagged `inferred` in the table)
//   placeholder  dated ON a go-live day although the order is older. bestEventDate moves every event of an order the opening
//                carried up to go-live, and does NOT flag it as inferred. With go-live 2027-01-01 a sale seen in October 2026 is
//                stamped 2027-01-01, so a later opening still counts the sold goods as stock and the sale posts in 2027.
//   amount       `cb:` stamps: cashback totals as they stood when the reconciler looked, not an event date
//   not_now      the event is not true any more (the sale price was removed, the order was cancelled)
//   real         equals a date the order's own data holds
//   observed     the day the app first saw it (a real day, but the event may be a little older)
import { addDays } from './dates.ts';
import { type OrderForBooks, eventsReached, orderDay, realEventDate } from './orderPostings.ts';

export type StampRow = { event: string; date: string; inferred: boolean };
export type StampKind = 'inferred' | 'placeholder' | 'amount' | 'not_now' | 'real' | 'observed';

export function classifyStamp(o: OrderForBooks, s: StampRow, ctx: { goLives: ReadonlySet<string>; now: Date }): StampKind {
  if (s.event.startsWith('cb:')) return 'amount';
  if (s.inferred) return 'inferred';
  // A gift card order that sold and was paid stays so when a new batch of cards is sent (orderState): judge it with its own stamp.
  if (!eventsReached(o, ctx.now, new Map([[s.event, s.date]])).includes(s.event)) return 'not_now';
  const real = realEventDate(o, s.event, { deposit: true });
  if (real === s.date) return 'real';
  if (ctx.goLives.has(s.date) && orderDay(o) < s.date) return 'placeholder';
  return 'observed';
}

export const trusted = (k: StampKind) => k === 'real' || k === 'observed';

/** Dates for an order's events found outside the order row (loaded by eventEvidence.ts). */
export type Evidence = { paid?: string | null; refunded?: Map<number, string> };

/**
 * The events an order has reached, each with the best date there is: a real date from the data, else a trusted stamp. An event
 * with neither is left out, and the caller decides (buildOpening treats it as before the opening day).
 */
export function datedEvents(
  o: OrderForBooks, stamps: readonly StampRow[], ev: Evidence | undefined, ctx: { goLives: ReadonlySet<string>; now: Date },
): Map<string, string> {
  const out = new Map<string, string>();
  const ok = new Map(stamps.filter(s => trusted(classifyStamp(o, s, ctx))).map(s => [s.event, s.date]));
  const od = orderDay(o);
  for (const e of eventsReached(o, ctx.now, ok)) {
    const found = [
      realEventDate(o, e, { deposit: true }),
      e === 'paid' ? ev?.paid : null,
      e.startsWith('refunded:') ? ev?.refunded?.get(Number(e.slice(9))) : null,
    ].filter((x): x is string => !!x).sort()[0];
    const d = found ?? ok.get(e);
    if (d) out.set(e, d < od ? od : d);
  }
  // Goods are sold no later than the day they were paid for.
  const paid = out.get('paid'), sold = out.get('sold');
  if (paid && sold && sold > paid) out.set('sold', paid);
  return out;
}

/** Every go-live the user has had: the setting, the days of the opening entries, and the audited changes. */
export function goLivesOf(i: { current: string; openingDates: readonly string[]; audited: readonly string[] }): Set<string> {
  return new Set([i.current, ...i.openingDates.map(d => addDays(d, 1)), ...i.audited]);
}
