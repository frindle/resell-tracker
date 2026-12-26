// How many units of a BuyingGroup commitment its order links can really count. A commitment holds `count` units;
// order links are quantities against it. When the links add up to more than the commitment holds (an over-link), the
// extra units were never committed and BG does not pay the commitment price for them, so an order's expected payout
// must not count them. Pure, no I/O; lib/commitmentUnitsDb.ts loads the rows.
//
// Links claim a commitment's units in link id order: the first links get theirs, a later one only what is left.

export type LinkUnits = { id: number; orderId: number; commitmentId: number; quantity: number };

/** Units each link may count, by link id: min(quantity, units left after earlier links on the same commitment). */
export function countedByLink(links: readonly LinkUnits[], counts: ReadonlyMap<number, number>): Map<number, number> {
  const used = new Map<number, number>();
  const out = new Map<number, number>();
  for (const l of [...links].sort((a, b) => a.id - b.id)) {
    const cap = counts.get(l.commitmentId);
    const before = used.get(l.commitmentId) ?? 0;
    const counted = cap == null ? l.quantity : Math.max(0, Math.min(l.quantity, cap - before));
    out.set(l.id, counted);
    used.set(l.commitmentId, before + l.quantity);
  }
  return out;
}

/** Commitments whose links add up to more units than they hold. */
export function overLinkedCommitments(links: readonly LinkUnits[], counts: ReadonlyMap<number, number>): { commitmentId: number; count: number; linked: number }[] {
  const sums = new Map<number, number>();
  for (const l of links) sums.set(l.commitmentId, (sums.get(l.commitmentId) ?? 0) + l.quantity);
  return [...sums].filter(([id, linked]) => counts.has(id) && linked > counts.get(id)!).map(([commitmentId, linked]) => ({ commitmentId, count: counts.get(commitmentId)!, linked })).sort((a, b) => a.commitmentId - b.commitmentId);
}

/** Every order linked to more units than its links can count: "9 units, 8 committed". One pass, for a whole list of orders. */
export function ordersOverLink(links: readonly LinkUnits[], counts: ReadonlyMap<number, number>): Map<number, { linked: number; committed: number }> {
  const counted = countedByLink(links, counts);
  const out = new Map<number, { linked: number; committed: number }>();
  for (const l of links) {
    const s = out.get(l.orderId) ?? { linked: 0, committed: 0 };
    out.set(l.orderId, { linked: s.linked + l.quantity, committed: s.committed + (counted.get(l.id) ?? l.quantity) });
  }
  for (const [id, s] of out) if (s.committed >= s.linked) out.delete(id);
  return out;
}

/** The same for one order, or null when they agree. */
export function orderOverLink(orderId: number, links: readonly LinkUnits[], counts: ReadonlyMap<number, number>): { linked: number; committed: number } | null {
  return ordersOverLink(links, counts).get(orderId) ?? null;
}

/** What the committed units are worth: each link's counted units at its commitment's price plus commission. */
export function committedValue(orderId: number, links: readonly LinkUnits[], counts: ReadonlyMap<number, number>, unitPrice: ReadonlyMap<number, number>): number {
  const counted = countedByLink(links, counts);
  return links.filter(l => l.orderId === orderId).reduce((s, l) => s + (counted.get(l.id) ?? l.quantity) * (unitPrice.get(l.commitmentId) ?? 0), 0);
}

/**
 * An order linked to exactly one unit more than committed, with every shipment credited and no hand-edited payout or sale
 * price, that BG paid more than the committed units' value for: the extra unit was paid at BG's own price, so the payout BG
 * made is the order's payout. Returns that amount, or null otherwise. More than one extra unit, a part-credited order,
 * a hand edit, or a payment no larger than the committed value (the extra unit got nothing) all stay as they are, so a
 * unit or commission BG still owes is never written off.
 */
export function overLinkPaidPayout(
  overLink: { linked: number; committed: number } | null, paid: number | null, committed: number,
  guard: { fullyCredited: boolean; handEdited: boolean },
): number | null {
  if (!overLink || overLink.linked - overLink.committed !== 1 || !guard.fullyCredited || guard.handEdited) return null;
  if (paid == null || committed <= 0) return null;
  return paid > committed + 0.01 ? paid : null;
}
