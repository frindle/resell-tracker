// Pure helpers for stored group payments (no database import, so plain tests can load them).

/**
 * The calendar day in a group's timestamp text: "2026-07-09 10:00:00", "2026-07-09T10:00:00Z", "07/09/2026 10:00:00" or
 * BuyingGroup's "07-09-2026 10:00:00". null otherwise.
 */
export function dayOf(text: string | null | undefined): string | null {
  const s = (text ?? '').trim();
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const us = s.match(/^(\d{1,2})([/-])(\d{1,2})\2(\d{4})/);
  return us ? `${us[4]}-${us[1].padStart(2, '0')}-${us[3].padStart(2, '0')}` : null;
}

/**
 * The day a payment was made: its sendOn (the bank deposit posts on it), else its receivedOn, else the date inside a name like
 * "P1056-20260709". null when none is usable.
 */
export function paymentDay(receivedOn: string | null | undefined, name: string, sendOn?: string | null): string | null {
  const d = dayOf(sendOn) ?? dayOf(receivedOn);
  if (d) return d;
  const m = name.match(/^P\d+-(\d{4})(\d{2})(\d{2})$/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

/**
 * What a card is worth after all of CardCenter's adjustments: the listing's own purchasePrice when the API gives one (a fee or
 * clawback line on an earlier payment's card lowers it), else the line amount, but never a negative line amount (undefined then).
 */
export function cardNetPrice(lineAmount: number, purchasePrice: number | null | undefined): number | undefined {
  if (typeof purchasePrice === 'number' && Number.isFinite(purchasePrice)) return purchasePrice;
  return lineAmount >= 0 ? lineAmount : undefined;
}

/** The buyer most of the orders belong to (ties: the lowest id); null when none has a buyer. */
export function commonBuyerId(buyerIds: (number | null)[]): number | null {
  const n = new Map<number, number>();
  for (const b of buyerIds) if (b != null) n.set(b, (n.get(b) ?? 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] ?? null;
}

// ---- BFMR: payment batches derived at match time ----

/** One BFMR reservation (a /my-tracker item) that has a paid date, with the orders it is linked to. */
export type BfmrPaidRes = {
  id: number; qty: number; day: string;
  /** amount_paid from the item's raw JSON, dollars; null when absent. */
  amountPaid: number | null;
  /** total_payout, dollars: used only when amount_paid is absent. */
  totalPayout: number | null;
  links: { orderId: number; quantity: number; id?: number }[];
  /** The package's tracking number: BFMR's amount_paid is the whole package's payment, repeated on each item in it. */
  box?: string | null;
  /** What the item was worth as received (payout_price x qty_received), dollars: its share of a package's payment. */
  weight?: number | null;
};
export type BfmrBatch = { ref: string; day: string; amountCents: number; orders: { orderId: number; cents: number }[]; usedPayoutFallback: boolean };

export const addDays = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

/**
 * The package a paid reservation's amount_paid belongs to: same paid day, tracking number and amount. null without a positive
 * amount_paid or a tracking number (the item then counts alone).
 */
/** A package's identity: its tracking number trimmed and upper-cased ('' when there is none). Every grouping and lookup uses this one. */
export const normBox = (t: string | null | undefined): string => String(t ?? '').trim().toUpperCase();

export function bfmrBoxKey(r: BfmrPaidRes): string | null {
  if (r.amountPaid == null || !(r.amountPaid > 0)) return null;
  const box = normBox(r.box);
  return box ? JSON.stringify([r.day, box, Math.round(r.amountPaid * 100)]) : null;
}

/** The orders of each package whose one payment is split between several orders (bfmrPaidCents' grouping), ids ascending, with the package's payment in cents. */
export function bfmrSharedBoxTotals(rs: BfmrPaidRes[]): { orders: number[]; cents: number; key: string }[] {
  const boxes = new Map<string, { cents: number; orders: Set<number> }>();
  for (const r of rs) {
    const k = bfmrBoxKey(r);
    if (!k) continue;
    const b = boxes.get(k) ?? boxes.set(k, { cents: Math.round(r.amountPaid! * 100), orders: new Set() }).get(k)!;
    for (const l of r.links) b.orders.add(l.orderId);
  }
  return [...boxes].filter(([, b]) => b.orders.size > 1).map(([key, b]) => ({ orders: [...b.orders].sort((a, c) => a - c), cents: b.cents, key }));
}

/** The orders of each package whose one payment is split between several orders, ids ascending. */
export function bfmrSharedBoxes(rs: BfmrPaidRes[]): number[][] {
  return bfmrSharedBoxTotals(rs).map(b => b.orders);
}

/**
 * BFMR's amount_paid is per package, not per item: every item shipped in one package and paid on one day carries the package's
 * whole payment. So items with the same package, day and amount_paid share that amount once, split by what each was worth as
 * received (weight, then total_payout, then quantity); an item with its own amount (an adjustment line) or no package counts alone.
 * Returns cents per reservation id, for reservations with a positive amount_paid only.
 */
export function bfmrPaidCents(rs: BfmrPaidRes[], exact = false): Map<number, number> {
  const out = new Map<number, number>();
  const boxes = new Map<string, { cents: number; items: BfmrPaidRes[] }>();
  for (const r of rs) {
    if (r.amountPaid == null || !(r.amountPaid > 0)) continue;
    const cents = Math.round(r.amountPaid * 100);
    const k = bfmrBoxKey(r);
    if (!k) { out.set(r.id, cents); continue; }
    (boxes.get(k) ?? boxes.set(k, { cents, items: [] }).get(k)!).items.push(r);
  }
  const pos = (n: number | null | undefined) => (n != null && n > 0 ? n : 0);
  // exact (the sale-price path only): weights in whole cents on one basis for the whole package. The default is the split the stored
  // payment days and the deposit matcher always used (per item: weight, else total_payout, else quantity), unchanged.
  const inCents = (n: number | null | undefined) => Math.round(pos(n) * 100);
  for (const { cents, items } of boxes.values()) {
    const sorted = [...items].sort((a, b) => a.id - b.id);
    const basis = (f: (r: BfmrPaidRes) => number) => (sorted.every(r => f(r) > 0) ? sorted.map(f) : null);
    let w = exact
      ? basis(r => inCents(r.weight)) ?? basis(r => inCents(r.totalPayout)) ?? sorted.map(r => pos(r.qty))
      : sorted.map(r => pos(r.weight) || pos(r.totalPayout) || pos(r.qty));
    const sum = w.reduce((a, x) => a + x, 0);
    if (!(sum > 0)) w = sorted.map(() => 1);
    const total = sum > 0 ? sum : sorted.length;
    let given = 0;
    sorted.forEach((r, i) => {
      const share = i === sorted.length - 1 ? cents - given : Math.floor(cents * w[i] / total);
      given += share;
      out.set(r.id, share);
    });
  }
  return out;
}

/**
 * BFMR pays the reservations paid on one day as one batch: the batch total is the sum of their amount_paid, each package's
 * counted once (bfmrPaidCents; total_payout only for a reservation without amount_paid). Each reservation's cents go to its linked orders by quantity; a reservation whose links
 * do not cover its quantity adds to the total but to no order, so that batch is not exact. `paidByOrder` is what BFMR actually
 * paid per order (only orders whose reservations are all paid, with amount_paid, and fully linked). date_paid is a timestamp,
 * so a batch that crosses midnight is also offered as the two days together (day = the later one).
 */
export function bfmrBatches(rs: BfmrPaidRes[], exact = false): { batches: BfmrBatch[]; paidByOrder: Map<number, number> } {
  type Day = { cents: number; fallback: boolean; orders: Map<number, number> };
  const days = new Map<string, Day>();
  const paidByOrder = new Map<number, number>();
  const unclean = new Set<number>();
  const paidCents = bfmrPaidCents(rs, exact);
  for (const r of rs) {
    const hasPaid = paidCents.has(r.id);
    const cents = hasPaid ? paidCents.get(r.id)! : r.totalPayout != null && r.totalPayout > 0 ? Math.round(r.totalPayout * 100) : null;
    if (cents == null) continue;
    const d = days.get(r.day) ?? days.set(r.day, { cents: 0, fallback: false, orders: new Map() }).get(r.day)!;
    d.cents += cents;
    if (!hasPaid) d.fallback = true;
    const links = [...r.links].sort((a, b) => a.orderId - b.orderId);
    const covered = r.qty > 0 && links.reduce((a, l) => a + l.quantity, 0) === r.qty;
    if (!covered) { for (const l of links) unclean.add(l.orderId); continue; }
    let given = 0;
    links.forEach((l, i) => {
      const share = i === links.length - 1 ? cents - given : Math.floor(cents * l.quantity / r.qty);
      given += share;
      d.orders.set(l.orderId, (d.orders.get(l.orderId) ?? 0) + share);
      if (hasPaid) paidByOrder.set(l.orderId, (paidByOrder.get(l.orderId) ?? 0) + share); else unclean.add(l.orderId);
    });
  }
  for (const id of unclean) paidByOrder.delete(id);
  const toBatch = (ref: string, day: string, parts: Day[]): BfmrBatch => {
    const orders = new Map<number, number>();
    for (const p of parts) for (const [o, c] of p.orders) orders.set(o, (orders.get(o) ?? 0) + c);
    return {
      ref, day, amountCents: parts.reduce((a, p) => a + p.cents, 0), usedPayoutFallback: parts.some(p => p.fallback),
      orders: [...orders].sort((a, b) => a[0] - b[0]).map(([orderId, cents]) => ({ orderId, cents })),
    };
  };
  const batches: BfmrBatch[] = [];
  for (const [day, d] of [...days].sort((a, b) => a[0].localeCompare(b[0]))) {
    batches.push(toBatch(`bfmr:${day}`, day, [d]));
    const prev = days.get(addDays(day, -1));
    if (prev) batches.push(toBatch(`bfmr:${addDays(day, -1)}+${day}`, day, [prev, d]));
  }
  return { batches, paidByOrder };
}

/** One BFMR paid day ready to store as a group payment. `exact`: every cent of the total is assigned to a known order. */
export type BfmrDayPayment = { ref: string; day: string; amountCents: number; orders: { orderId: number; cents: number }[]; exact: boolean };

/**
 * The stored form of BFMR's single-day batches (the cross-midnight combinations are left out: they are guesses). A day with a
 * reservation that has no (or too few) order links is not exact and is stored as a total only, so nothing is guessed for it.
 */
export function bfmrDayPayments(batches: BfmrBatch[]): BfmrDayPayment[] {
  return batches.filter(b => b.ref === `bfmr:${b.day}`).map(b => ({
    ref: `bfmr-${b.day}`, day: b.day, amountCents: b.amountCents, orders: b.orders,
    exact: b.orders.length > 0 && b.orders.reduce((a, o) => a + o.cents, 0) === b.amountCents,
  }));
}

// ---- one BFMR deposit must not be offered twice ----

/** The shape dedupBfmrPayments needs from a payment (a MatchGroupPayment fits). */
export type BfmrDedupPayment = { id: number; group?: string; ref?: string; paidDay: string; amountCents: number; orders: { orderId: number; cents: number }[] };

/** A BFMR payment made from the reservations (a stored `bfmr-YYYY-MM-DD` day or a batch derived at match time), not from BFMR's own payment email. */
export const isReservationDerived = (p: BfmrDedupPayment): boolean =>
  p.group === 'bfmr' && (p.id < 0 || /^bfmr:bfmr-\d{4}-\d{2}-\d{2}$/.test(p.ref ?? ''));

const gapDays = (a: string, b: string) => Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86400000;

/**
 * BFMR's own payment email (an exact stored row under any other ref) is the better record of a deposit than the one rebuilt from
 * reservations, so a reservation-derived payment within a day of it that shares an order and has the same amount or order set is dropped. An email payment stored as a total only
 * (no orders) is dropped when another BFMR payment with the same amount, within a day, names orders. Other groups are untouched.
 */
export function dedupBfmrPayments<T extends BfmrDedupPayment>(all: readonly T[]): T[] {
  const bfmr = all.filter(p => p.group === 'bfmr');
  const emailExact = bfmr.filter(p => !isReservationDerived(p) && p.orders.length > 0);
  const drop = new Set<T>();
  const sameOrders = (a: T, b: T) => a.orders.length === b.orders.length && a.orders.every(o => b.orders.some(x => x.orderId === o.orderId));
  for (const p of bfmr) {
    // The same deposit: within a day, sharing an order, and the same amount, the same orders, or only orders the email names (one day of a deposit that spans midnight) (a real earlier batch of a shared order stays).
    if (isReservationDerived(p) && emailExact.some(e => gapDays(e.paidDay, p.paidDay) <= 1 && p.orders.some(o => e.orders.some(x => x.orderId === o.orderId)) && (e.amountCents === p.amountCents || sameOrders(e, p) || p.orders.every(o => e.orders.some(x => x.orderId === o.orderId))))) drop.add(p);
  }
  for (const p of bfmr) {
    if (isReservationDerived(p) || p.orders.length > 0) continue;
    if (bfmr.some(q => q !== p && !drop.has(q) && q.orders.length > 0 && q.amountCents === p.amountCents && gapDays(q.paidDay, p.paidDay) <= 1)) drop.add(p);
  }
  return all.filter(p => !drop.has(p));
}

// ---- BFMR: payment email against the figure rebuilt from reservations ----

export type BfmrEmailRow = { orderId: number; emailCents: number | null; trackerCents: number | null };
export type BfmrEmailMismatch = { day: string; emailCents: number; trackerCents: number; diffCents: number; orders: BfmrEmailRow[] };

/**
 * Days where BFMR's payment email and the tracker's own rebuild from reservations disagree (report only). Email payments are the
 * bfmr ones that are not reservation-derived. One that names orders is compared to the tracker's cents for those orders in the
 * single-day batches (ref `bfmr:YYYY-MM-DD`; never the `+` two-day ones, which would count an order twice) within 1 day of its
 * paid day; the rows listed are the orders whose cents differ or that the tracker has no amount for. A total-only email is
 * reported when no single-day batch within 1 day has exactly its amount. Newest first.
 *
 * The derived batches only cover the last 200 days (loadBfmrPaid), so an email whose day (or the day before) falls before that
 * window is left out: the tracker side would be empty and every such email would be a false alarm. `today` is YYYY-MM-DD.
 */
export function bfmrEmailMismatches(emailPayments: readonly BfmrDedupPayment[], batches: readonly BfmrBatch[], today: string): BfmrEmailMismatch[] {
  const windowStart = addDays(today, -199);
  const single = batches.filter(b => b.ref === `bfmr:${b.day}`);
  const out: BfmrEmailMismatch[] = [];
  for (const p of emailPayments) {
    if (p.group !== 'bfmr' || isReservationDerived(p) || p.paidDay < windowStart) continue;
    const near = single.filter(b => gapDays(b.day, p.paidDay) <= 1);
    if (p.orders.length === 0) {
      if (near.some(b => b.amountCents === p.amountCents)) continue;
      const closest = near.reduce<number | null>((best, b) => best == null || Math.abs(b.amountCents - p.amountCents) < Math.abs(best - p.amountCents) ? b.amountCents : best, null);
      const tracker = closest ?? 0;
      out.push({ day: p.paidDay, emailCents: p.amountCents, trackerCents: tracker, diffCents: p.amountCents - tracker, orders: [] });
      continue;
    }
    const tracked = new Map<number, number>();
    for (const b of near) for (const o of b.orders) tracked.set(o.orderId, (tracked.get(o.orderId) ?? 0) + o.cents);
    const emailBy = new Map<number, number>();
    for (const o of p.orders) emailBy.set(o.orderId, (emailBy.get(o.orderId) ?? 0) + o.cents);
    let trackerCents = 0;
    const rows: BfmrEmailRow[] = [];
    for (const [orderId, emailCents] of [...emailBy].sort((a, b) => a[0] - b[0])) {
      const t = tracked.get(orderId);
      if (t != null) trackerCents += t;
      if (t !== emailCents) rows.push({ orderId, emailCents, trackerCents: t ?? null });
    }
    if (trackerCents === p.amountCents) continue;
    out.push({ day: p.paidDay, emailCents: p.amountCents, trackerCents, diffCents: p.amountCents - trackerCents, orders: rows });
  }
  return out.sort((a, b) => b.day.localeCompare(a.day) || b.diffCents - a.diffCents);
}
