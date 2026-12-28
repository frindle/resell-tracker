// What a store's own page says about an item on the Buy today list: in stock or not, and the price now. Pure.
// The person's browser extension opens the page with the signed productCheck plan (config/plans.json); the server never asks a store.
// shortcut: Amazon only, add a store when its rows keep saying the stock is not confirmed.
import { asinFromUrl } from '../asinPrices.ts';
import { RUN_PLAN } from '../carrierPlan.ts';
import type { DealIn } from './plan.ts';

export const PRODUCT_PLAN = 'productCheck';
/** The text that marks a productCheck RUN_PLAN payload (for a database `contains`). */
export const PRODUCT_PLAN_MARK = `"plan":"${PRODUCT_PLAN}"`;
/** How long a check counts, and how long a page is left alone after it was asked for, read or not. */
export const FRESH_MS = 60 * 60_000;

/** null = the page did not say. */
export type Check = { price: number | null; inStock: boolean | null; at: number };
/** By ASIN. */
export type Checks = Record<string, Check>;

export const productPayload = (asin: string): string => JSON.stringify({ plan: PRODUCT_PLAN, inputs: { pageUrl: `https://www.amazon.com/dp/${asin}` } });

type Command = { type: string; payload: string | null };
const isCheck = (c: Command): boolean => c.type === RUN_PLAN && !!c.payload?.includes(PRODUCT_PLAN_MARK);

/** Hands out one page per poll: the extension runs all it was given, so later pages could not be called off after a robot check. */
export function oneCheckAtATime<T extends Command>(commands: T[]): T[] {
  const first = commands.find(isCheck);
  return commands.filter(c => c === first || !isCheck(c));
}

/** Amazon wants a sign-in or a robot check: opening the next page would only make it worse. */
export const checksMustStop = (command: Command, result: unknown): boolean =>
  isCheck(command) && /^(checkpoint|signed-out)\b/.test(String((result as { error?: unknown } | null)?.error ?? ''));

/** The ASIN a plan result is for, once the command it claims is a running productCheck for that page; else why not. */
export function checkedAsin(row: { type: string; payload: string | null; status: string } | null, data: Record<string, unknown>): { asin: string } | { error: string } {
  if (!row) return { error: 'unknown command' };
  if (row.status !== 'running') return { error: 'command is not running' };
  const asin = typeof data.pageUrl === 'string' ? asinFromUrl(data.pageUrl) : null;
  if (!asin) return { error: 'pageUrl is not a product page' };
  if (row.type !== RUN_PLAN || row.payload !== productPayload(asin)) return { error: 'command is for another page' };
  return { asin };
}

/** "1,299" and "99" as 1299.99; null unless both halves were read. */
function money(whole: unknown, cents: unknown): number | null {
  const w = String(whole ?? '').replace(/,/g, '');
  const c = String(cents ?? '');
  if (!/^\d{1,6}$/.test(w) || !/^\d{2}$/.test(c)) return null;
  return Number(`${w}.${c}`) || null;
}

export function parseCheck(data: Record<string, unknown>, at: number): Check {
  // The words win over the button: "Temporarily out of stock" can still be ordered. A page with Subscribe & Save lists its one-time price apart.
  const out = data.state === 'gone' || /unavailable|out of stock|available from these sellers/i.test(String(data.availability ?? ''));
  return { price: money(data.oneWhole, data.oneCents) ?? money(data.whole, data.cents), inStock: out ? false : data.state === 'buy' ? true : null, at };
}

export function freshCheck(checks: Checks, url: string, now: Date): Check | null {
  const c = checks[asinFromUrl(url) ?? ''];
  return c && now.getTime() - c.at < FRESH_MS ? c : null;
}

/** The deals with what the store's page said put over what the group said. `linkOf` gives a short link's store page when it is known. */
export function applyChecks(deals: DealIn[], checks: Checks, now: Date, linkOf: (url: string) => string): DealIn[] {
  return deals.map(d => ({
    ...d,
    offers: d.offers.map(o => {
      const c = freshCheck(checks, linkOf(o.url), now);
      if (!c) return o;
      return { ...o, price: c.price ?? o.price, inStock: c.inStock ?? o.inStock, ...(c.price != null && c.inStock != null ? { checkedAt: c.at } : {}) };
    }),
  }));
}
