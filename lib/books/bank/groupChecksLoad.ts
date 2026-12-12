// Loads what lib/groupChecks.ts needs: the group records the syncs stored, the orders linked to them, and the paid check.
// Reads only. Never calls a group.
import { prisma } from '../../db';
import { todayLA } from '../service.ts';
import { groupFindings, trackingHeld, type CheckOrder, type GroupChecksInput } from '../../groupChecks.ts';
import type { Finding } from './audit.ts';
import { loadPayoutOrders, loadGroupPayments } from './payoutOrders.ts';
import { paidMismatches } from './paidCheck.ts';

const parse = (s: string | null): Record<string, unknown> | null => {
  try { const v = s ? JSON.parse(s) : null; return v && typeof v === 'object' ? v as Record<string, unknown> : null; } catch { return null; }
};

/**
 * Which group payments the paid-vs-unpaid check may judge. 'all' is the page; a sync's push passes what the sync has also marked paid:
 * 'bfmr' after sync-orders (it stamps BFMR's paid days on the orders it matched: only those, passed as trackerOrderIds),
 * 'none' after a sync that only stored payments.
 */
export type PaidScope = 'all' | 'bfmr' | 'none';

export async function loadGroupChecksInput(userId: number, now = new Date(), paidScope: PaidScope = 'all', trackerOrderIds?: ReadonlySet<number>): Promise<GroupChecksInput> {
  // A deal is judged as one pool, so every commitment of a deal that has a linked one is loaded, linked or not.
  const dealIds = [...new Set((await prisma.buyingGroupCommitment.findMany({ where: { userId, orderLinks: { some: {} } }, select: { dealId: true } })).map(c => c.dealId))];
  const [bfmr, commitments] = await Promise.all([
    prisma.bfmrReservation.findMany({
      where: { userId, orderLinks: { some: {} } },
      select: { id: true, status: true, qty: true, raw: true, dealId: true, retailPrice: true, totalPayout: true, submittedShipments: { select: { qty: true } }, orderLinks: { select: { id: true, orderId: true, quantity: true } } },
    }),
    prisma.buyingGroupCommitment.findMany({
      where: { userId, dealId: { in: dealIds } },
      select: { id: true, commitmentId: true, dealId: true, dealTitle: true, count: true, fulfilled: true, status: true, expiryDay: true, raw: true, orderLinks: { select: { orderId: true, quantity: true } } },
    }),
  ]);
  const ids = [...new Set([...bfmr.flatMap(r => r.orderLinks.map(l => l.orderId)), ...commitments.flatMap(c => c.orderLinks.map(l => l.orderId))])];
  const rows = ids.length === 0 ? [] : await prisma.order.findMany({
    where: { userId, id: { in: ids } },
    select: { id: true, cancelled: true, locked: true, salePriceSynced: true, trackingSubmittedToBg: true, trackingNumbers: true, bgPaidAmount: true, bgExpectedPayout: true, _count: { select: { returns: true } } },
  });
  const orders: CheckOrder[] = rows.map(o => ({
    id: o.id, cancelled: o.cancelled, locked: o.locked, paid: o.salePriceSynced, trackingSubmittedToBg: o.trackingSubmittedToBg,
    hasTracking: !!o.trackingNumbers?.trim(), hasReturn: o._count.returns > 0, bgPaidAmount: o.bgPaidAmount, bgExpectedPayout: o.bgExpectedPayout,
  }));
  // Units recorded as returned, per reservation (OrderReturn on a BFMR link).
  const linkRes = new Map(bfmr.flatMap(r => r.orderLinks.map(l => [l.id, r.id] as const)));
  const retRows = linkRes.size === 0 ? [] : await prisma.orderReturn.findMany({ where: { bfmrLinkId: { in: [...linkRes.keys()] } }, select: { quantity: true, bfmrLinkId: true } });
  const returned = new Map<number, number>();
  for (const x of retRows) { const rid = linkRes.get(x.bfmrLinkId!)!; returned.set(rid, (returned.get(rid) ?? 0) + x.quantity); }
  // The paid check covers any order a group payment names, not only linked ones; a failure there leaves the rest of the checks.
  let paid: GroupChecksInput['paid'] = [];
  let paidFailed = false;
  try {
    // 'bfmr' judges only the orders whose tracker row was in the run's own items: a run that saw part of the list has not marked the rest paid.
    if (paidScope === 'all' || (paidScope === 'bfmr' && trackerOrderIds && trackerOrderIds.size > 0)) {
      const { all } = await loadPayoutOrders(userId, now);
      const payments = (await loadGroupPayments(userId)).filter(p => paidScope === 'all' || p.group === 'bfmr');
      paid = paidMismatches(payments, all, todayLA());
      if (paidScope === 'bfmr') paid = paid.filter(m => trackerOrderIds!.has(m.orderId));
    }
  } catch (e) { paidFailed = true; paid = []; console.warn('[group-checks] paid check failed:', String(e).slice(0, 160)); }
  return {
    orders, paid, paidFailed, now,
    bfmr: bfmr.map(r => ({ id: r.id, status: r.status, qty: r.qty, raw: parse(r.raw), submittedQty: r.submittedShipments.reduce((n, s) => n + s.qty, 0), dealId: r.dealId, retailPrice: r.retailPrice, totalPayout: r.totalPayout, returnedQty: returned.get(r.id) ?? 0, links: r.orderLinks.map(l => ({ orderId: l.orderId, quantity: l.quantity })) })),
    commitments: commitments.map(c => ({ id: c.id, commitmentId: c.commitmentId, dealId: c.dealId, dealTitle: c.dealTitle, count: c.count, fulfilled: c.fulfilled, status: c.status, expiryDay: c.expiryDay, raw: parse(c.raw), links: c.orderLinks })),
  };
}

/** The group cross-check findings for a user. */
export async function loadGroupFindings(userId: number, now = new Date(), paidScope: PaidScope = 'all', trackerOrderIds?: ReadonlySet<number>): Promise<Finding[]> {
  return groupFindings(await loadGroupChecksInput(userId, now, paidScope, trackerOrderIds));
}

/** What an alert run needs: the findings, the keys that stay armed though quiet, and whether the paid check errored. */
export async function loadGroupRun(userId: number, now = new Date(), paidScope: PaidScope = 'all', trackerOrderIds?: ReadonlySet<number>): Promise<{ findings: Finding[]; held: Set<string>; paidFailed: boolean }> {
  const input = await loadGroupChecksInput(userId, now, paidScope, trackerOrderIds);
  return { findings: groupFindings(input), held: trackingHeld(input), paidFailed: input.paidFailed === true };
}
