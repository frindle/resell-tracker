// Saves the gift cards typed on the new-order form after the order itself was
// created. Cards whose request fails (non-2xx or a thrown network error) are
// returned so the form can keep them in state instead of losing the numbers.

export type PendingCard = { merchant: string; value: string; cardNumber: string; pin: string };

export async function savePendingCards(
  cards: PendingCard[],
  post: (c: PendingCard) => Promise<{ ok: boolean; status: number }>,
): Promise<{ failed: PendingCard[] }> {
  const outcomes = await Promise.all(cards.map(async c => {
    try {
      const res = await post(c);
      return res.ok;
    } catch {
      return false;
    }
  }));
  return { failed: cards.filter((_, i) => !outcomes[i]) };
}
