// Amazon's "Here's your Gift Card Reward from your recent Amazon order" email: a promo credit ("$10 Amazon credit" on a
// gift-card purchase) added to the buyer's Amazon account. It is NOT an order: its figure is the credit, never the cost.
// It becomes Order.retailerReward on the order its body names, whenever that order exists (emails stay in the inbox, so a
// reward read before its order is simply applied by a later pass).

const ORDER_RE = /\b(\d{3}-\d{7}-\d{7})\b/;

export type AmazonReward = { orderNumber: string; amount: number };

/** The reward email's order number and credit; null for any other mail. */
export function parseAmazonReward(subject: string, body: string): AmazonReward | null {
  if (!/\bgift card reward\b/i.test(subject)) return null;
  const text = body.replace(/\s+/g, ' ');
  const amount = /earned you an? \$([\d,]+(?:\.\d{2})?)/i.exec(text)?.[1];
  const orderNumber = ORDER_RE.exec(text)?.[1];
  const n = amount ? Math.round(parseFloat(amount.replace(/,/g, '')) * 100) / 100 : 0;
  return orderNumber && n > 0 ? { orderNumber, amount: n } : null;
}

/**
 * Writes each reward onto its order, once: `apply` must only fill an order whose credit is still empty (and uncancelled),
 * so a second pass, or a second copy of the email, changes nothing. Returns how many orders it filled.
 * shortcut: the first amount wins; a later, different reward email for the same order is ignored.
 */
export async function applyAmazonRewards(
  emails: readonly { amazonReward?: AmazonReward }[],
  apply: (orderNumber: string, amount: number) => Promise<number>,
): Promise<number> {
  const byOrder = new Map<string, number>();
  for (const e of emails) if (e.amazonReward) byOrder.set(e.amazonReward.orderNumber, Math.max(byOrder.get(e.amazonReward.orderNumber) ?? 0, e.amazonReward.amount));
  let filled = 0;
  for (const [orderNumber, amount] of byOrder) filled += await apply(orderNumber, amount);
  return filled;
}
