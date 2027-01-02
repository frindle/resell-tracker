// Pure rules for submitting cards automatically when a CardCenter reservation is approved (lib/ccAutoSubmitRun.ts does the I/O).
// No I/O here. Reason codes are fixed words: they end up in logs and alerts, never a code, PIN or mail text.
import { canonicalGiftBrand } from './giftBrand.ts';

/** Per-user Setting: submit cards automatically when a reservation is approved. Default off. */
export const AUTO_SUBMIT_KEY = 'cc_auto_submit_enabled';
export const RATE_DECIMALS = 4;
export const sameRate = (a: number, b: number): boolean => Math.round(a * 10 ** RATE_DECIMALS) === Math.round(b * 10 ** RATE_DECIMALS);
export const sameBrand = (a: string, b: string): boolean => canonicalGiftBrand(a).toLowerCase() === canonicalGiftBrand(b).toLowerCase();
const sameValue = (a: number, b: number): boolean => Math.abs(a - b) <= 0.01;

/** CardCenter's own words for a reservation that is over. Anything else that is not "approved" is still pending. */
const FINAL = new Set(['declined', 'cancelled', 'canceled', 'expired', 'rejected', 'completed', 'closed', 'submitted', 'fulfilled', 'withdrawn']);

export type CcRes = {
  /** CardCenter's own status word, as sent. */
  status: string;
  expired: boolean;
  /** false only when CardCenter says submitting is not allowed. */
  canSubmit: boolean;
  rate: number | null;
  brand: string;
  value: number;
  quantity: number | null;
};

/** One reservation as /Api/Reservations (list item or single) sends it. */
export function parseCcRes(raw: unknown): CcRes | null {
  const r = raw as Record<string, unknown> | null;
  if (!r || typeof r !== 'object') return null;
  const n = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const brand = (r.brand as { name?: unknown } | undefined)?.name;
  const value = n(r.value);
  if (typeof r.status !== 'string' || typeof brand !== 'string' || value == null) return null;
  const rate = n(r.rate);
  return {
    status: r.status, expired: r.expired === true,
    canSubmit: (r.permissions as Record<string, unknown> | undefined)?.submit !== false,
    rate: rate != null && rate > 0 && rate <= 1.5 ? rate : null, brand, value, quantity: n(r.quantity),
  };
}

export type ResState = 'approved' | 'pending' | 'final';
export function resState(r: Pick<CcRes, 'status' | 'expired'>): ResState {
  const s = r.status.trim().toLowerCase();
  if (r.expired || FINAL.has(s)) return 'final';
  return s === 'approved' ? 'approved' : 'pending';
}

export type PlanCard = { id: number; orderId: number | null; submitted: boolean; review: boolean; cardNumber: string; hasPhoto: boolean };
export type PlanInput = {
  savedRate: number | null;
  brand: string;
  value: number;
  res: CcRes | null;
  /** The cards linked to the plan, as they are now (a linked card that no longer exists is simply absent). */
  cards: PlanCard[];
  linkedCount: number;
  orderId: number | null;
  order: { locked: boolean; cancelled: boolean; buyerName: string | null } | null;
};
export type Decision = { action: 'wait' } | { action: 'done' } | { action: 'submit' } | { action: 'hold'; reason: string };

export const isCc = (name: string | null) => /card\s*center/i.test(name ?? '');

export function decideSubmit(i: PlanInput): Decision {
  const hold = (reason: string): Decision => ({ action: 'hold', reason });
  // The owner submitted them all by hand: nothing left to do, whatever the reservation says now.
  if (i.linkedCount > 0 && i.cards.length === i.linkedCount && i.cards.every(c => c.submitted)) return { action: 'done' };
  const r = i.res;
  if (!r) return hold('reservation_missing');
  const st = resState(r);
  if (st === 'final') return hold(r.expired ? 'reservation_expired' : 'reservation_closed');
  if (st === 'pending') return { action: 'wait' };
  if (!r.canSubmit) return hold('submit_not_allowed');
  if (i.savedRate == null || r.rate == null) return hold('rate_unreadable');
  if (!sameRate(r.rate, i.savedRate)) return hold('rate_changed'); // higher counts as a change too
  if (!sameBrand(r.brand, i.brand) || !sameValue(r.value, i.value)) return hold('brand_value_changed');
  if (r.quantity == null || r.quantity < i.linkedCount || i.linkedCount === 0) return hold('quantity_short');
  if (i.cards.length !== i.linkedCount || i.cards.some(c => c.orderId !== i.orderId)) return hold('card_missing');
  if (i.cards.some(c => c.submitted)) return hold('card_submitted');
  if (i.cards.some(c => c.review)) return hold('card_review');
  const seen = new Set<string>();
  for (const c of i.cards) {
    const k = c.cardNumber.replace(/\s+/g, '').toLowerCase();
    if (k && seen.has(k)) return hold('duplicate_code');
    seen.add(k);
  }
  if (i.cards.some(c => !c.hasPhoto)) return hold('picture_missing');
  if (!i.order || i.order.locked || i.order.cancelled) return hold('order_locked');
  if (!isCc(i.order.buyerName)) return hold('buyer_not_cardcenter');
  return { action: 'submit' };
}

export type Candidate = { id: number; orderId: number };
export type LinkPlan = { kind: 'link'; orderId: number; cardIds: number[] } | { kind: 'short' } | { kind: 'unclear'; reason: 'pick_order' | 'orders_span' };

/**
 * Which cards a reservation of `quantity` may take on its own. Candidates are already filtered (same brand and value,
 * unsubmitted, clear, not linked elsewhere). Anything but one clear answer is not guessed.
 */
export function planLink(quantity: number, cands: Candidate[]): LinkPlan {
  if (quantity < 1) return { kind: 'short' };
  const by = new Map<number, number[]>();
  for (const c of cands) by.set(c.orderId, [...(by.get(c.orderId) ?? []), c.id]);
  const exact = [...by.entries()].filter(([, ids]) => ids.length === quantity);
  if (exact.length === 1) return { kind: 'link', orderId: exact[0][0], cardIds: exact[0][1] };
  if (exact.length > 1) return { kind: 'unclear', reason: 'pick_order' };
  if (cands.length < quantity) return { kind: 'short' };
  // Cards from several orders making up exactly the quantity: one submit covers one order (lib/ccFulfill.ts), so it is not guessed.
  return { kind: 'unclear', reason: cands.length === quantity ? 'orders_span' : 'pick_order' };
}
