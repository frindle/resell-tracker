import { orderNumberPushState } from './bfmrReservationHealth.ts';
import { buyerGroups } from './commitmentMatch.ts';
import { autoPushBlock } from './bfmrAutoPushGate.ts';

// Catch-up for BFMR links made without an order number push (made before the matcher pushed, or when a push
// failed). Bounded on purpose: only links from the last 7 days, only those still 'not_sent', at most 10 per run.
export const CATCHUP_DAYS = 7;
export const CATCHUP_MAX = 10;

type Res = { status: string | null; bfmrOrderId: string | null; dealId?: string | null; itemId?: string | null };
export type CatchupLink = {
  id: number; orderId: number; reservationId: number; createdAt: Date;
  orderNumber: string | null; buyer?: string | null; reservation: Res;
  /** Links of the same order to BG or BigSky commitments. */
  otherGroupLinks?: number;
  /** Every other reservation linked to the same order. */
  siblings: Res[];
};

// Same certainty as the automatic path: explicit BFMR buyer, only BFMR rows of one deal item, no number to overwrite.
function certain(l: CatchupLink): boolean {
  if (!buyerGroups(l.buyer)?.includes('BFMR')) return false;
  if (autoPushBlock(l.orderNumber, l.reservation.bfmrOrderId)) return false;
  if (l.otherGroupLinks) return false;
  const key = (r: Res) => (r.dealId && r.itemId ? `${r.dealId}|${r.itemId}` : null);
  const k = key(l.reservation);
  return k != null && l.siblings.every(r => key(r) === k);
}

export function pickCatchupLinks<T extends CatchupLink>(links: readonly T[], nowMs: number): T[] {
  const since = nowMs - CATCHUP_DAYS * 86400000;
  return links
    .filter(l => l.createdAt.getTime() >= since && orderNumberPushState(l.orderNumber, l.reservation, l.siblings) === 'not_sent'
      && certain(l))
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
    .slice(0, CATCHUP_MAX);
}

/** Push each picked link; one failure never stops the rest. Returns how many were attempted. */
export async function catchUpWith<T extends CatchupLink>(
  load: (since: Date) => Promise<T[]>,
  push: (l: T) => Promise<unknown>,
  nowMs: number,
): Promise<number> {
  const picked = pickCatchupLinks(await load(new Date(nowMs - CATCHUP_DAYS * 86400000)), nowMs);
  for (const l of picked) {
    try { await push(l); } catch (e) {
      console.warn('[bfmr-catchup] push failed for reservation %s:', l.reservationId, String(e).slice(0, 160));
    }
  }
  return picked.length;
}
