// GET /api/orders?withCards=1 sends each card once, in a `cards` map keyed by
// id, instead of repeating the card (with its merchant rates and full rate
// history) on every order. Pure helpers, no I/O.

type WithCardId = { card?: { id: number } | null };

/** Orders keep only `card: { id }`; the cards (with their rate relations) go in a map. */
export function splitOrderCards<O extends WithCardId, C extends { id: number }>(orders: O[], cards: C[]): { orders: (Omit<O, 'card'> & { card: { id: number } | null })[]; cards: Record<number, C> } {
  const byId: Record<number, C> = {};
  for (const c of cards) byId[c.id] = c;
  return {
    orders: orders.map(o => ({ ...o, card: o.card && byId[o.card.id] ? { id: o.card.id } : (o.card ?? null) })),
    cards: byId,
  };
}

/** The inverse, on the client: put each order's full card back so every helper that reads order.card sees what it always did. */
export function hydrateOrderCards<O extends WithCardId, C extends { id: number }>(orders: O[], cards: Record<number, C>): (O & { card: C | null })[] {
  return orders.map(o => ({ ...o, card: o.card ? (cards[o.card.id] ?? (o.card as unknown as C)) : null }));
}
