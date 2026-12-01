// BigSky scan groups → tracker orders: which orders a scanned tracking number
// belongs to, and how much of the group's value each one gets.

/** The shorter number must have at least this many digits to match as a suffix. */
export const MIN_SUFFIX_DIGITS = 10;

export function normalizeTracking(n: string): string {
  return String(n ?? '').replace(/\D/g, '');
}

/**
 * Same package: equal, or one ends with the other (USPS barcodes prepend
 * 420+ZIP to the base number). A short fragment never suffix-matches, so a
 * stray "1" or a 4-digit tail cannot claim an unrelated order.
 */
export function trackingMatches(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= MIN_SUFFIX_DIGITS && long.endsWith(short);
}

export interface ScanLine { itemName: string; lineTotal: number }
export interface SplitOrder { id: number; itemDescription: string | null }

/**
 * Each matched order's share of a scan group's value. Orders that get no
 * share are absent from the map, and the caller must leave them alone: the
 * shares always sum to the group total, so no order is ever handed the whole
 * group's value on top of the others' shares.
 */
export function splitGroupValue(salePrice: number, items: ScanLine[] | undefined, matches: SplitOrder[]): Map<number, number> {
  const value = new Map<number, number>();
  if (matches.length === 0) return value;
  if (matches.length === 1) {
    value.set(matches[0].id, salePrice);
    return value;
  }
  if (!items || items.length === 0) {
    for (const m of matches) value.set(m.id, salePrice / matches.length);
    return value;
  }
  // Match each scanned item to an order by name; spread the rest evenly over
  // the orders that got nothing (or over all of them when every order matched).
  const unmatched: ScanLine[] = [];
  for (const item of items) {
    const name = (item.itemName ?? '').toLowerCase().trim();
    const desc = (o: SplitOrder) => (o.itemDescription ?? '').toLowerCase().trim();
    const hit = name
      ? matches.find(o => desc(o) && desc(o).includes(name)) ?? matches.find(o => desc(o) && name.includes(desc(o)))
      : undefined;
    if (hit) value.set(hit.id, (value.get(hit.id) ?? 0) + item.lineTotal);
    else unmatched.push(item);
  }
  if (unmatched.length > 0) {
    const total = unmatched.reduce((s, i) => s + i.lineTotal, 0);
    const empty = matches.filter(o => !value.has(o.id));
    const targets = empty.length > 0 ? empty : matches;
    for (const o of targets) value.set(o.id, (value.get(o.id) ?? 0) + total / targets.length);
  }
  return value;
}

/**
 * The group's payment date: the latest item payment, but only once every
 * item with value has been paid. One paid line must not mark the whole
 * package paid at the full summed amount.
 */
export function groupPaymentDate(items: { lineTotal: number; paymentDate: string | null }[]): string | null {
  let latest: string | null = null;
  for (const it of items) {
    if (!it.paymentDate) {
      if (it.lineTotal > 0) return null;
      continue;
    }
    if (!latest || it.paymentDate > latest) latest = it.paymentDate;
  }
  return latest;
}

/**
 * The orders a scanned tracking number belongs to: those listed under exactly
 * that number, else those under any number it suffix-matches. Each order
 * appears once, however many of its tracking numbers match.
 */
export function ordersForTracking<T extends { id: number }>(byTracking: ReadonlyMap<string, readonly T[]>, norm: string): T[] {
  const out = new Map<number, T>();
  const exact = byTracking.get(norm);
  if (exact && exact.length > 0) {
    for (const o of exact) out.set(o.id, o);
  } else {
    for (const [key, orders] of byTracking) {
      if (trackingMatches(norm, key)) for (const o of orders) out.set(o.id, o);
    }
  }
  return [...out.values()];
}

/** What a sync run has learned about one order from the scan groups that matched it. */
export interface OrderScanTotal {
  /** Tracking numbers (digits only) of the packages already counted. */
  packages: string[];
  value: number;
  /** Every counted package is paid. */
  paid: boolean;
  /** Oldest scan date among the counted packages (ISO text), or ''. */
  scanDate: string;
  /** Oldest scan date among the counted packages not paid yet (ISO text), or ''. Overdue is judged on this. */
  unpaidScanDate: string;
}

/**
 * Add one package's share to an order's running total. The same package
 * reported twice (a bare number and its 420+ZIP form, or a repeated scan row
 * group) is counted once; a different package of the same order adds to it.
 */
export function addPackageToOrder(
  totals: Map<number, OrderScanTotal>, orderId: number, tracking: string, value: number, paid: boolean, scanDate: string,
): void {
  const t = totals.get(orderId);
  const older = (a: string, b: string) => (b && (!a || b < a) ? b : a);
  if (!t) {
    totals.set(orderId, { packages: [tracking], value, paid, scanDate, unpaidScanDate: paid ? '' : scanDate });
    return;
  }
  if (t.packages.some(p => trackingMatches(p, tracking))) return;
  t.packages.push(tracking);
  t.value += value;
  t.paid = t.paid && paid;
  t.scanDate = older(t.scanDate, scanDate);
  if (!paid) t.unpaidScanDate = older(t.unpaidScanDate, scanDate);
}
