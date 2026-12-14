// Uber gift-card receipt -> OrderMgcpLink + a SCRAPE_MGCP for the sidecar. The redeem link is a secret:
// it passes through memory only and nothing here logs it (counts only).

import { parseMgcpLink } from './mgcpLinkParse.ts';

const URL_RE = /https?:\/\/(?:www\.)?uber\.com\/gifts\/redeem\?[^\s)>"'\]<]*/gi;
/** For lib/emailMessage.ts: cuts the link out of the snippet the browser sees. */
export const UBER_URL_RE = URL_RE;

/** The receipt's redeem link (HTML href or text), normalised, or null. */
export function extractUberRedeemLink(...parts: string[]): string | null {
  for (const part of parts) {
    for (const m of part.replace(/&amp;/g, '&').matchAll(URL_RE)) {
      const p = parseMgcpLink(m[0].replace(/^http:/i, 'https:').replace(/^https:\/\/uber\.com/i, 'https://www.uber.com'));
      if (p.ok) return p.normalized;
    }
  }
  return null;
}

const LA_MINUTE = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

/**
 * The receipt order numbers (UBER-YYYYMMDD-HHMM, Pacific time) a gift email sent at `at` can belong to: Uber sends the
 * "sent you a gift" email, which alone holds the redeem link, within a minute or two of the receipt.
 * shortcut: a gift scheduled for a later day matches nothing (counted noMatch); match on amount if Penn schedules gifts.
 */
export function uberOrderNumbersBefore(at: Date, minutes = 15): string[] {
  if (Number.isNaN(at.getTime())) return [];
  return Array.from({ length: minutes + 1 }, (_, i) => {
    const p = Object.fromEntries(LA_MINUTE.formatToParts(new Date(at.getTime() - i * 60_000)).map(x => [x.type, x.value]));
    return `UBER-${p.year}${p.month}${p.day}-${p.hour}${p.minute}`;
  });
}

export type UberOrder = { id: number; userId: number | null };
export type UberLinkRow = { id: number; status: string };
export type UberIngestDeps = {
  findUberOrders: (orderNumbers: readonly string[]) => Promise<UberOrder[]>;
  /** Stores the link once per (order, link); returns the row, new or existing. */
  storeLink: (order: UberOrder, link: string) => Promise<UberLinkRow>;
  hasOpenScrape: (orderId: number) => Promise<boolean>;
  queueScrape: (orderId: number) => Promise<void>;
};
export type UberIngestCounts = { seen: number; noMatch: number; queued: number; skipped: number; failed: number };

export async function ingestUberLinks(
  items: readonly { orderNumbers: readonly string[]; link: string }[],
  deps: UberIngestDeps,
  opts: { userId?: number | null } = {},
): Promise<UberIngestCounts> {
  const c: UberIngestCounts = { seen: 0, noMatch: 0, queued: 0, skipped: 0, failed: 0 };
  for (const it of items) {
    c.seen++;
    try {
      let orders = it.orderNumbers.length ? await deps.findUberOrders(it.orderNumbers) : [];
      if (opts.userId != null) orders = orders.filter(o => o.userId === opts.userId);
      if (orders.length !== 1) { c.noMatch++; continue; }
      const row = await deps.storeLink(orders[0], it.link);
      // Only a link still waiting is scraped: captured is done, failed is left for a person to retry.
      if (row.status !== 'pending' || (await deps.hasOpenScrape(orders[0].id))) { c.skipped++; continue; }
      await deps.queueScrape(orders[0].id);
      c.queued++;
    } catch {
      c.failed++; // the error text could carry the link: count only
    }
  }
  return c;
}
