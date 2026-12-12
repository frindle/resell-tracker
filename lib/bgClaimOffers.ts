// Which claim payments a BuyingGroup order shows: the ones matched to it, and the ones the user may link to it. Pure, so it is tested alone.
export type ClaimView = {
  paymentId: string; amountCents: number; paidDate: string; status: string; orderId: number | null; via?: string | null;
  candidates: number[]; unlinkedOrders?: number[]; shares?: { orderId: number; amountCents: number }[]; // shares: set when one payment covers several orders
};

export function claimsForOrder(claims: ClaimView[], orderId: number): { matched: ClaimView[]; offers: ClaimView[] } {
  // a split payment shows this order's share as its amount
  const matched = claims.filter(c => c.status === 'matched' && (c.shares?.length ? c.shares.some(s => s.orderId === orderId) : c.orderId === orderId))
    .map(c => { const s = c.shares?.find(x => x.orderId === orderId); return s ? { ...c, amountCents: s.amountCents } : c; });
  const offers = claims.filter(c => {
    if (c.status === 'matched') return false; // linked rows are moved by unlinking first
    if (c.orderId === orderId || c.candidates.includes(orderId)) return true;
    // an unlinked payment has no order and no candidates: offer it on any BuyingGroup order except the ones it was unlinked from
    return c.via === 'unlinked' && !(c.unlinkedOrders ?? []).includes(orderId);
  });
  return { matched, offers };
}
