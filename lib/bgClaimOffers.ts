// Which claim payments a BuyingGroup order shows: the ones matched to it, and the ones the user may link to it. Pure, so it is tested alone.
export type ClaimView = {
  paymentId: string; amountCents: number; paidDate: string; status: string; orderId: number | null; via?: string | null;
  candidates: number[]; unlinkedOrders?: number[];
};

export function claimsForOrder(claims: ClaimView[], orderId: number): { matched: ClaimView[]; offers: ClaimView[] } {
  const matched = claims.filter(c => c.status === 'matched' && c.orderId === orderId);
  const offers = claims.filter(c => {
    if (c.status === 'matched') return false; // linked rows are moved by unlinking first
    if (c.orderId === orderId || c.candidates.includes(orderId)) return true;
    // an unlinked payment has no order and no candidates: offer it on any BuyingGroup order except the ones it was unlinked from
    return c.via === 'unlinked' && !(c.unlinkedOrders ?? []).includes(orderId);
  });
  return { matched, offers };
}
