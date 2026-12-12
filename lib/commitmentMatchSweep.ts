import { prisma } from '@/lib/db';
import { gated } from '@/lib/primaryFlag';
import { matchOrdersToCommitments, LIVE_COMMITMENT } from '@/lib/commitmentMatchRun';
import { backfillDeadlines } from '@/lib/deliveryDeadlineDb';
import { linkBigSkyByTracking } from '@/lib/bigskyTrackingLinkRun';
import { catchUpWith } from '@/lib/bfmrPushCatchup';
import { pushBfmrOrderNumber } from '@/lib/bfmrOrderNumberPush';
import { changedLines as changed } from '@/lib/commitmentMatchIds';

// Re-runs the commitment matcher over recent orders that still have no group link (a link to a BG
// commitment that BG voided does not count). An order is often
// imported before its reservation or commitment has synced, and the import-time run never looks again.
// Same rules as at import (exactly one candidate, never submits anything). It does not alert: the
// "could not link" alert belongs to the import. Logs one line per order, and only when that order's
// reason changed since the last sweep, so a stuck order does not repeat every hour.

const EVERY_MS = 60 * 60 * 1000;
const BOOT_DELAY_MS = 15 * 60 * 1000;
export const SWEEP_DAYS = 21;

const lastLine = new Map<string, string>(); // `${userId}:${orderId}` -> last logged reason

// Links the matcher made without an order number push (see lib/bfmrPushCatchup.ts for the bounds).
async function catchUpBfmrPushes(userId: number, nowMs: number): Promise<void> {
  const n = await catchUpWith(async since => {
    const rows = await prisma.orderBfmrLink.findMany({
      where: { createdAt: { gte: since }, order: { userId }, reservation: { userId } },
      select: {
        id: true, orderId: true, reservationId: true, createdAt: true, quantity: true,
        order: { select: { orderNumber: true, buyer: { select: { name: true } }, bfmrLinks: { select: { reservationId: true, reservation: { select: { status: true, bfmrOrderId: true, dealId: true, itemId: true } } } }, _count: { select: { commitmentLinks: true, bigSkyLinks: true } } } },
        reservation: true,
      },
    });
    return rows.map(r => ({
      ...r, orderNumber: r.order.orderNumber, buyer: r.order.buyer?.name ?? null,
      otherGroupLinks: r.order._count.commitmentLinks + r.order._count.bigSkyLinks,
      siblings: r.order.bfmrLinks.filter(x => x.reservationId !== r.reservationId).map(x => x.reservation),
    }));
  }, async l => {
    return pushBfmrOrderNumber({ uid: userId, order: { id: l.orderId, orderNumber: l.orderNumber }, reservation: l.reservation, linkQuantity: l.quantity, source: 'auto' });
  }, nowMs);
  if (n) console.log(`[commitment-sweep] bfmr order-number catch-up: ${n} link(s)`);
}

export async function sweepRecentOrders(userId: number, nowMs = Date.now()): Promise<{ checked: number; linked: number }> {
  // Tracking evidence first (any order age: a scan can arrive weeks after the order).
  await linkBigSkyByTracking(userId);
  try { await catchUpBfmrPushes(userId, nowMs); } catch (e) { console.warn('[commitment-sweep] bfmr catch-up failed:', String(e).slice(0, 160)); }
  const since = new Date(nowMs - SWEEP_DAYS * 86400000);
  const orders = await prisma.order.findMany({
    where: {
      userId, cancelled: false, locked: false, paidBy: null, orderDate: { gte: since },
      bfmrLinks: { none: {} }, commitmentLinks: { none: LIVE_COMMITMENT }, bigSkyLinks: { none: {} },
    },
    select: { id: true },
  });
  if (!orders.length) return { checked: 0, linked: 0 };
  const r = await matchOrdersToCommitments(userId, orders.map(o => o.id), undefined, nowMs, undefined, false);
  for (const l of changed(userId, r.lines, lastLine)) console.log(`[commitment-sweep] ${l}`);
  return { checked: orders.length, linked: r.linked };
}

async function runSweep(): Promise<void> {
  const users = await prisma.setting.findMany({
    where: { key: { in: ['bfmr_api_key', 'bigsky_cookie', 'bg_email'] }, value: { not: '' } },
    select: { userId: true },
    distinct: ['userId'],
  });
  for (const u of users) {
    if (u.userId == null) continue;
    try {
      const r = await sweepRecentOrders(u.userId);
      // Idempotent: fills blank ship-by days on open linked orders (older links never got one).
      const filled = await backfillDeadlines(u.userId);
      if (filled) console.log(`[commitment-sweep] user=${u.userId} filled ${filled} ship-by deadline(s)`);
      if (r.linked) console.log(`[commitment-sweep] user=${u.userId} checked=${r.checked} linked=${r.linked}`);
    } catch (e) {
      console.warn('[commitment-sweep] failed:', String(e).slice(0, 160));
    }
  }
}

export function startCommitmentSweep(): void {
  const run = gated('commitment-sweep', runSweep);
  setTimeout(run, BOOT_DELAY_MS);
  setInterval(run, EVERY_MS);
}
