import type { Prisma } from '@/app/generated/prisma/client';
import { prisma } from '@/lib/db';
import { deadlineToFill, deadlineRefresh, stillOwesShipmentWhere, bgLive, bigskyLive } from '@/lib/deliveryDeadline';
import { BFMR_TERMINAL_STATUSES } from '@/lib/bfmr';
import { parseUserEditedFields } from '@/lib/orderFieldSync';

// Fills Order.deliveryDeadline from the order's links (lib/deliveryDeadline.ts). A fill only writes a blank deadline,
// in one guarded update, so a value set by hand (or by a racing request) is never overwritten. refreshDeadline also
// drops a deadline whose link is gone (only one this module wrote: Order.deadlineFromLinks) (voided, expired, unlinked, relinked). Orders an ignore rule hides are skipped by the backfill. An order whose deadline the user edited
// (userEditedFields has 'deliveryDeadline') is never touched by either. Cancelled / expired BFMR reservations give no deadline.

const LINKS = {
  commitmentLinks: { select: { commitment: { select: { expiryDay: true, status: true } } } },
  bigSkyLinks: { select: { commitment: { select: { dealExpiration: true, status: true } } } },
  bfmrLinks: { where: { reservation: { status: { notIn: [...BFMR_TERMINAL_STATUSES] } } }, select: { reservation: { select: { raw: true } } } },
} satisfies Prisma.OrderSelect;

/** Fill the blank deadline of every order matching `where` that has links. Returns how many were filled. */
export async function fillDeadlines(where: Record<string, unknown>): Promise<number> {
  const orders = await prisma.order.findMany({ where: { ...where, deliveryDeadline: null }, select: { id: true, userEditedFields: true, ...LINKS } });
  let filled = 0;
  for (const o of orders) {
    if (parseUserEditedFields(o.userEditedFields).includes('deliveryDeadline')) continue;
    const day = deadlineToFill(null, {
      bg: o.commitmentLinks.filter(l => bgLive(l.commitment.status)).map(l => l.commitment.expiryDay),
      bigsky: o.bigSkyLinks.filter(l => bigskyLive(l.commitment.status)).map(l => l.commitment.dealExpiration),
      bfmrRaw: o.bfmrLinks.map(l => l.reservation?.raw),
    });
    if (!day) continue;
    const r = await prisma.order.updateMany({ where: { id: o.id, deliveryDeadline: null }, data: { deliveryDeadline: day, deadlineFromLinks: true } });
    filled += r.count;
  }
  return filled;
}

/**
 * Re-derive one order's deadline from its live links after a link was added, voided, removed or replaced: a deadline
 * that no live link gives any more is replaced by the earliest live one (or cleared). Never touches a user-edited value, nor
 * one it did not write itself (Order.deadlineFromLinks false).
 * Returns whether it changed. Never throws into the link path.
 */
export async function refreshDeadline(orderId: number): Promise<boolean> {
  try {
    const o = await prisma.order.findUnique({ where: { id: orderId }, select: { deliveryDeadline: true, deadlineFromLinks: true, userEditedFields: true, ...LINKS } });
    if (!o) return false;
    const next = deadlineRefresh(o.deliveryDeadline, {
      bg: o.commitmentLinks.filter(l => bgLive(l.commitment.status)).map(l => l.commitment.expiryDay),
      bigsky: o.bigSkyLinks.filter(l => bigskyLive(l.commitment.status)).map(l => l.commitment.dealExpiration),
      bfmrRaw: o.bfmrLinks.map(l => l.reservation?.raw),
    }, parseUserEditedFields(o.userEditedFields).includes('deliveryDeadline'), o.deadlineFromLinks);
    if (next === undefined) return false;
    // Guarded on the value and flag just read, so a racing hand edit wins. Refresh owns the value it writes; a clear releases it.
    return (await prisma.order.updateMany({
      where: {
        id: orderId, deliveryDeadline: o.deliveryDeadline, deadlineFromLinks: o.deadlineFromLinks,
        // A hand edit that landed after the read wins. NOT contains alone would also drop NULL rows (SQL NULL), so allow them.
        OR: [{ userEditedFields: null }, { NOT: { userEditedFields: { contains: 'deliveryDeadline' } } }],
      },
      data: { deliveryDeadline: next, deadlineFromLinks: next != null },
    })).count > 0;
  } catch (e) { console.warn('[deadline-refresh] failed:', String(e).slice(0, 120)); return false; }
}

/** After a link was created (auto or manual): fill that one order. Never throws into the link path. */
export async function fillDeadlineFromLinks(orderId: number): Promise<boolean> {
  try { return (await fillDeadlines({ id: orderId })) > 0; }
  catch (e) { console.warn('[deadline-fill] failed:', String(e).slice(0, 120)); return false; }
}

/**
 * Idempotent backfill for orders linked before deadlines were filled: open orders (not cancelled, lost, paid, credited, processed or shipped)
 * with a blank deadline and at least one link. Safe to run on every sweep.
 */
export async function backfillDeadlines(userId: number): Promise<number> {
  const owes = stillOwesShipmentWhere();
  const open = {
    userId, ignoredByRule: false, ...owes,
    OR: [{ trackingNumbers: null }, { trackingNumbers: '' }],
    AND: [...owes.AND, { OR: [{ commitmentLinks: { some: {} } }, { bigSkyLinks: { some: {} } }, { bfmrLinks: { some: {} } }] }],
  };
  const filled = await fillDeadlines(open);
  // A deadline a link set follows its commitment: move it when the expiry changed. refreshDeadline skips user-edited ones.
  const fromLinks = await prisma.order.findMany({ where: { ...open, deadlineFromLinks: true, deliveryDeadline: { not: null } }, select: { id: true } });
  for (const o of fromLinks) await refreshDeadline(o.id);
  return filled;
}
