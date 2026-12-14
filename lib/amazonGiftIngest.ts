// Amazon-bought third-party eGift cards (Chipotle, Under Armour ...). Two emails arrive per purchase:
//   gift: "<Sender> Sent You a Gift Card for <Brand>" holds the amazon.com/gc/n/<id> link and NO code (the page is
//         behind an Amazon login, so the owner's Chrome extension reads it: SCRAPE_MGCP);
//   sent: "Your Gift Cards were sent!" names the Amazon order (orderID) and each "<n> <Brand> eGift Card $50.00 each".
// The link passes through memory and the encrypted link table only; nothing here logs it (counts only).

import { parseMgcpLink } from './mgcpLinkParse.ts';
import { canonicalGiftBrand } from './giftBrand.ts';

const URL_RE = /https?:\/\/(?:www\.)?amazon\.com\/gc\/n\/[A-Za-z0-9_-]+/gi;
/** For lib/emailMessage.ts: cuts the link out of the snippet the browser sees. */
export const AMAZON_GC_URL_RE = URL_RE;

export type AmazonGiftMail =
  | { kind: 'gift'; brand: string; amount: number; link: string; at: string }
  | { kind: 'sent'; orderNumber: string; items: { brand: string; amount: number }[]; at: string };

const money = (s: string) => Math.round(parseFloat(s.replace(/,/g, '')) * 100) / 100;

/** The gift email (link, brand, face value) or the buyer's confirmation (order, items); null for any other mail. */
export function parseAmazonGiftMail(a: { from: string; subject: string; html: string; text: string; at: string }): AmazonGiftMail | null {
  const all = `${a.html}\n${a.text}`.replace(/&amp;/g, '&');
  const text = a.text.replace(/\s+/g, ' ');
  if (/@(?:[a-z0-9-]+\.)*gift-cards\.amazon\.com\b/i.test(a.from)) {
    const brand = /gift card for\s+(.+?)\s*$/i.exec(a.subject.trim())?.[1]?.trim();
    const amt = /\$([\d,]+\.\d{2})\s+gift card/i.exec(text)?.[1] ?? /\$([\d,]+\.\d{2})/.exec(text)?.[1];
    let link: string | null = null;
    for (const m of all.matchAll(URL_RE)) {
      const p = parseMgcpLink(m[0].replace(/^http:/i, 'https:').replace(/^https:\/\/amazon\.com/i, 'https://www.amazon.com'));
      if (p.ok) { link = p.normalized; break; }
    }
    return brand && amt && link ? { kind: 'gift', brand, amount: money(amt), link, at: a.at } : null;
  }
  if (/@(?:[a-z0-9-]+\.)*amazon\.com\b/i.test(a.from) && /^your gift cards? (?:were|was) sent/i.test(a.subject.trim())) {
    const orderNumber = /orderID=(\d{3}-\d{7}-\d{7})/i.exec(all)?.[1] ?? /\b(\d{3}-\d{7}-\d{7})\b/.exec(all)?.[1];
    const items = [...text.matchAll(/\b(\d+)\s+(.+?)\s+e-?Gift Card\s+\$([\d,]+\.\d{2})\s+each/gi)]
      .flatMap(m => Array.from({ length: Math.min(Number(m[1]), 20) }, () => ({ brand: m[2].trim(), amount: money(m[3]) })));
    return orderNumber && items.length ? { kind: 'sent', orderNumber, items, at: a.at } : null;
  }
  return null;
}

const WINDOW_MS = 15 * 60_000;
const key = (brand: string, amount: number) => `${canonicalGiftBrand(brand).toLowerCase()}|${Math.round(amount * 100)}`;

/** Order number from the batch's confirmations: same brand and amount within the window; 'ambiguous' when they name several orders. */
export function orderFromConfirmations(gift: Extract<AmazonGiftMail, { kind: 'gift' }>, sents: readonly Extract<AmazonGiftMail, { kind: 'sent' }>[]): string | 'ambiguous' | null {
  const t = new Date(gift.at).getTime();
  const orders = new Set(sents
    .filter(s => Math.abs(new Date(s.at).getTime() - t) <= WINDOW_MS && s.items.some(i => key(i.brand, i.amount) === key(gift.brand, gift.amount)))
    .map(s => s.orderNumber));
  return orders.size > 1 ? 'ambiguous' : orders.size === 1 ? [...orders][0] : null;
}

export type GiftOrder = { id: number; userId: number | null };
export type AmazonGiftDeps = {
  findAmazonOrders: (orderNumber: string) => Promise<GiftOrder[]>;
  /** No confirmation in the batch: Amazon orders for this brand and face value placed around `at`. */
  findOrdersByBrandAmount: (brand: string, amount: number, at: Date) => Promise<GiftOrder[]>;
  /** Once per (order, link): a pending gift card (brand, face value) and its link row; returns the link's state. */
  storeCard: (order: GiftOrder, brand: string, amount: number, link: string) => Promise<{ status: string }>;
  hasPendingScrape: (orderId: number) => Promise<boolean>;
  queueScrape: (orderId: number) => Promise<void>;
};
export type AmazonGiftCounts = { seen: number; noMatch: number; ambiguous: number; queued: number; skipped: number; failed: number };

export async function ingestAmazonGifts(
  mails: readonly AmazonGiftMail[],
  deps: AmazonGiftDeps,
  opts: { userId?: number | null } = {},
): Promise<AmazonGiftCounts> {
  const c: AmazonGiftCounts = { seen: 0, noMatch: 0, ambiguous: 0, queued: 0, skipped: 0, failed: 0 };
  const sents = mails.filter((m): m is Extract<AmazonGiftMail, { kind: 'sent' }> => m.kind === 'sent');
  const queued = new Set<number>();
  for (const g of mails) {
    if (g.kind !== 'gift') continue;
    c.seen++;
    try {
      const num = orderFromConfirmations(g, sents);
      if (num === 'ambiguous') { c.ambiguous++; continue; }
      let orders = num ? await deps.findAmazonOrders(num) : await deps.findOrdersByBrandAmount(g.brand, g.amount, new Date(g.at));
      if (opts.userId != null) orders = orders.filter(o => o.userId === opts.userId);
      if (orders.length !== 1) { c[orders.length > 1 ? 'ambiguous' : 'noMatch']++; continue; }
      const row = await deps.storeCard(orders[0], g.brand, g.amount, g.link);
      // Only a link still waiting is read: captured is done, failed is left for a person to retry.
      if (row.status !== 'pending' || queued.has(orders[0].id) || (await deps.hasPendingScrape(orders[0].id))) { c.skipped++; continue; }
      await deps.queueScrape(orders[0].id);
      queued.add(orders[0].id);
      c.queued++;
    } catch {
      c.failed++; // the error text could carry the link: count only
    }
  }
  return c;
}
