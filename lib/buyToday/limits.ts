// What this person (and anyone who shares their household) may still buy at a store, from their own orders. Pure, unit tested.
//
// The rules are the ones the digest already uses (lib/resetLines.ts): Amazon 7 days per product, Walmart about 2 non-Apple
// orders in 24 hours, Costco one gift card order per 14 days. On top of them, a cancel by a store is read as a limit it
// does not publish, and pauses the item (or the store). This only ever says "less" or "wait": it never looks for another
// account, address or card to buy more with.
import { RESET_AFTER_MS, formatResetTime, isApple } from '../resetLines.ts';
import { itemFits } from '../commitmentMatch.ts';
import type { CancelledBy } from '../cancelBy.ts';
import { storeKey } from './stores.ts';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** Non-Apple Walmart orders in 24 hours (the rule in lib/resetLines.ts). */
export const WALMART_ORDERS_PER_DAY = 2;

// GUESSES. No store publishes these; they are plain waits, picked to be careful. Change them here.
/** An item a store cancelled is left alone this long. */
export const ITEM_PAUSE_DAYS = 3;
/** A second cancel of the same item at the same store inside CANCEL_MEMORY_DAYS waits this long. */
export const ITEM_PAUSE_AGAIN_DAYS = 7;
/** For this long after a cancel the item is suggested in half the cancelled quantity. */
export const CANCEL_MEMORY_DAYS = 14;
/** This many cancels at one store inside STORE_CANCEL_WINDOW_DAYS pauses the whole store for STORE_PAUSE_DAYS. */
export const STORE_CANCEL_COUNT = 3;
export const STORE_CANCEL_WINDOW_DAYS = 7;
export const STORE_PAUSE_DAYS = 5;

export type PastOrder = {
  platform: string;
  /** What was bought: titles (the description, or the store page's own item titles) and ASINs. */
  titles: string[];
  asins: string[];
  /** When it was placed; `exact` is false when only the day is known. */
  at: Date;
  exact: boolean;
  /** Costco gift cards: when the eGift email came. */
  egiftAt: Date | null;
};
export type PastCancel = {
  orderId: number;
  platform: string;
  item: string | null;
  units: number | null;
  by: CancelledBy;
  /** When it was cancelled; `exact` is false for a cancel from before the app recorded one (the order's own day is used). */
  at: Date;
  exact: boolean;
  /** The signed-in person's own order, not a household member's. */
  mine: boolean;
};
export type Product = { titles: readonly string[]; asins: readonly string[] };

const LA = 'America/Los_Angeles';
const dayOf = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: LA, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const dayGap = (a: Date, b: Date) => Math.round((Date.parse(dayOf(b)) - Date.parse(dayOf(a))) / DAY_MS);

/** "today", "tomorrow", "Tuesday" within six days either way, else "Jan 3". */
export function dayName(d: Date, now: Date): string {
  const gap = dayGap(now, d);
  if (gap === 0) return 'today';
  if (gap === 1) return 'tomorrow';
  if (gap === -1) return 'yesterday';
  if (Math.abs(gap) <= 6) return new Intl.DateTimeFormat('en-US', { timeZone: LA, weekday: 'long' }).format(d);
  return new Intl.DateTimeFormat('en-US', { timeZone: LA, month: 'short', day: 'numeric' }).format(d);
}
const on = (d: Date, now: Date) => { const n = dayName(d, now); return /^(today|yesterday|tomorrow)$/.test(n) ? n : `on ${n}`; };

export function sameProduct(p: Product, titles: readonly (string | null)[], asins: readonly string[]): boolean {
  if (p.asins.length && asins.length) { if (p.asins.some(a => asins.includes(a))) return true; }
  return titles.some(t => !!t && p.titles.some(x => itemFits(t, x)));
}

export type Wait = { until: Date; text: string };

/** When the store's own limit frees up for this product, or null when nothing blocks it. */
export function limitWait(store: string, p: Product, orders: readonly PastOrder[], now: Date): Wait | null {
  const at = (o: PastOrder) => (o.exact ? o.at.getTime() : o.at.getTime() + DAY_MS); // only the day known: count from its end
  const when = (d: Date, exact: boolean) => `${dayName(d, now)}${exact ? ` at ${formatResetTime(d)}` : ''}`;
  if (store === 'amazon') {
    const hits = orders.filter(o => storeKey(o.platform) === 'amazon' && at(o) + RESET_AFTER_MS.Amazon > now.getTime() && sameProduct(p, o.titles, o.asins));
    if (!hits.length) return null;
    const last = hits.reduce((a, b) => (at(b) > at(a) ? b : a));
    const until = new Date(at(last) + RESET_AFTER_MS.Amazon);
    return { until, text: `Bought at Amazon in the last 7 days. The limit resets ${when(until, last.exact)}` };
  }
  if (store === 'walmart' && !p.titles.some(isApple)) {
    const used = walmartUsed(orders, now);
    if (used.length < WALMART_ORDERS_PER_DAY) return null;
    // The slot that frees up next is the one that leaves fewer than the limit.
    const until = used[used.length - WALMART_ORDERS_PER_DAY];
    return { until, text: `${used.length} Walmart orders in the last 24 hours. The next slot opens ${dayName(until, now)} at ${formatResetTime(until)}` };
  }
  if (store === 'costco' && p.titles.some(t => /\bgift\s?cards?\b|\be-?gift\b/i.test(t))) {
    const times = orders.filter(o => storeKey(o.platform) === 'costco' && (o.egiftAt || o.titles.some(t => /\bgift\s?cards?\b|\be-?gift\b/i.test(t))))
      .map(o => (o.egiftAt?.getTime() ?? at(o)) + RESET_AFTER_MS.Costco).filter(t => t > now.getTime());
    if (!times.length) return null;
    const until = new Date(Math.max(...times));
    return { until, text: `Costco allows one gift card order in 14 days. The limit resets ${dayName(until, now)}` };
  }
  return null;
}

/** When each Walmart slot in use frees up, soonest first. */
export function walmartUsed(orders: readonly PastOrder[], now: Date): Date[] {
  return orders
    .filter(o => storeKey(o.platform) === 'walmart' && !o.titles.some(isApple))
    .map(o => (o.exact ? o.at.getTime() : o.at.getTime() + DAY_MS) + RESET_AFTER_MS.Walmart)
    .filter(t => t > now.getTime()).sort((a, b) => a - b).map(t => new Date(t));
}

/** A cancel that may point to a limit: a store's, or one whose record does not say who cancelled. */
export const mayBeLimit = (c: PastCancel) => c.by === 'store' || c.by === 'unknown';

function cancelText(c: PastCancel, storeName: string, now: Date): string {
  const whose = c.mine ? '' : ' (household order)';
  if (c.by === 'store') return `${storeName} cancelled this ${on(c.at, now)}${whose}`;
  if (c.exact) return `This was cancelled at ${storeName} ${on(c.at, now)}${whose}; who cancelled is not recorded`;
  return `A ${storeName} order for this from ${dayName(c.at, now)} was cancelled${whose}; who cancelled is not recorded`;
}

export type StorePause = Wait & { count: number };
/** Several cancels at one store in a short time: stop buying there for a while. */
export function storePause(store: string, storeName: string, cancels: readonly PastCancel[], now: Date): StorePause | null {
  const list = cancels.filter(c => mayBeLimit(c) && storeKey(c.platform) === store && c.at <= now).sort((a, b) => a.at.getTime() - b.at.getTime());
  for (let i = list.length - 1; i >= STORE_CANCEL_COUNT - 1; i--) {
    const last = list[i].at.getTime();
    const until = new Date(last + STORE_PAUSE_DAYS * DAY_MS);
    if (until <= now) return null; // older groups end sooner still
    const inWindow = list.filter(c => c.at.getTime() <= last && c.at.getTime() > last - STORE_CANCEL_WINDOW_DAYS * DAY_MS);
    if (inWindow.length >= STORE_CANCEL_COUNT) {
      return { until, count: inWindow.length, text: `${inWindow.length} ${storeName} orders were cancelled within ${STORE_CANCEL_WINDOW_DAYS} days, so all of ${storeName} is paused until ${dayName(until, now)}` };
    }
  }
  return null;
}

export type CancelEffect = { pause: (Wait & { orderId: number | null }) | null; lower: { units: number; text: string } | null };
/** What past cancels of this item at this store mean now: wait, or buy fewer. */
export function cancelEffect(store: string, storeName: string, p: Product, cancels: readonly PastCancel[], now: Date): CancelEffect {
  const hits = cancels.filter(c => mayBeLimit(c) && storeKey(c.platform) === store && c.at <= now
    && c.at.getTime() > now.getTime() - CANCEL_MEMORY_DAYS * DAY_MS && sameProduct(p, [c.item], []))
    .sort((a, b) => b.at.getTime() - a.at.getTime());
  if (!hits.length) return { pause: null, lower: null };
  const last = hits[0];
  const until = new Date(last.at.getTime() + (hits.length > 1 ? ITEM_PAUSE_AGAIN_DAYS : ITEM_PAUSE_DAYS) * DAY_MS);
  const text = cancelText(last, storeName, now);
  if (until > now) return { pause: { until, text: `${text}, paused until ${dayName(until, now)}`, orderId: last.mine ? last.orderId : null }, lower: null };
  return { pause: null, lower: { units: Math.max(1, Math.floor((last.units ?? 2) / 2)), text: `${text}, so fewer are suggested` } };
}
