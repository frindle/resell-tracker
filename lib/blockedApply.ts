// Which orders a blocked pattern quarantines: new ones (the import route) and
// existing ones ("Apply Rules to Existing"). Every flagged order gets a pattern
// so it shows on /orders/blocked, where it can be reviewed and allowed back.

export type ApplyCandidate = { id: number; platform: string; shippingAddress: string | null; itemDescription?: string | null; buyerId: number | null };

/**
 * The first pattern found in the order's address or its item name. An order with more items ("Name (+1 more)") may hold
 * a resale item too, so only its address can block it.
 */
export function blockedPatternFor(o: { shippingAddress?: string | null; itemDescription?: string | null }, patterns: readonly string[]): string | null {
  const item = /\(\+\d+ more\)/.test(o.itemDescription ?? '') ? '' : o.itemDescription;
  const texts = [o.shippingAddress, item].map(t => (t ?? '').toLowerCase());
  return patterns.find(p => p.trim() && texts.some(t => t.includes(p.toLowerCase()))) ?? null;
}

/** Pattern -> ids of the orders to quarantine under it. */
export function planBlockedApply(
  orders: readonly ApplyCandidate[],
  patterns: readonly string[],
  pickupPlatforms: readonly string[],
  pickupPattern: string,
): Map<string, number[]> {
  const out = new Map<string, number[]>();
  const add = (p: string, id: number) => out.set(p, [...(out.get(p) ?? []), id]);
  for (const o of orders) {
    const hit = blockedPatternFor(o, patterns);
    if (hit) add(hit, o.id);
    else if (!o.shippingAddress && o.buyerId == null && pickupPlatforms.includes(o.platform)) add(pickupPattern, o.id);
  }
  return out;
}
