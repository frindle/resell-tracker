import { prisma, getSetting } from './db';
import {
  bfmrRiskInput, commitmentRisks, parseDeadline, parseRiskWindow, BG_OPEN, BIGSKY_OPEN, BFMR_DONE, RISK_WINDOW_SETTING,
  type CommitmentRisk, type RiskInput, type RiskLinkedOrder,
} from './commitmentExpiryRisk.ts';

// Loads the open commitments and reservations of one user and runs lib/commitmentExpiryRisk.ts. Reads only.

type LinkedOrder = { id: number; trackingNumbers: string | null; locked: boolean; cancelled: boolean; lost: boolean; expectedDeliveryEnd: Date | null };
const orderSelect = { id: true, trackingNumbers: true, locked: true, cancelled: true, lost: true, expectedDeliveryEnd: true } as const;

function linkedOf(links: { quantity: number; order: LinkedOrder }[]): RiskLinkedOrder[] {
  return links
    .filter(l => !l.order.cancelled && !l.order.lost)
    .map(l => ({
      orderId: l.order.id,
      units: l.quantity,
      hasTracking: l.order.locked || !!l.order.trackingNumbers?.split(',').some(t => t.trim()),
      etaEnd: l.order.expectedDeliveryEnd,
    }));
}

function bfmrDeadlines(raw: string | null): { tracking: Date | null; order: Date | null } {
  if (!raw) return { tracking: null, order: null };
  try {
    const j = JSON.parse(raw) as Record<string, unknown>;
    return { tracking: parseDeadline(j.tracking_deadline), order: parseDeadline(j.order_deadline) };
  } catch { return { tracking: null, order: null }; }
}

export async function riskWindowFor(userId: number | null): Promise<number> {
  return parseRiskWindow((await getSetting(userId, RISK_WINDOW_SETTING))?.value);
}

/** Every open commitment/reservation of `userId` at risk of missing its deadline, soonest first. */
export async function loadCommitmentRisks(userId: number, now: Date = new Date()): Promise<CommitmentRisk[]> {
  const windowDays = await riskWindowFor(userId);
  const [bg, sky, bfmr] = await Promise.all([
    prisma.buyingGroupCommitment.findMany({
      where: { userId, status: { in: [...BG_OPEN] }, expiryDay: { not: null } },
      select: { id: true, dealTitle: true, status: true, count: true, fulfilled: true, expiryDay: true, orderLinks: { select: { quantity: true, order: { select: orderSelect } } } },
    }),
    prisma.bigSkyCommitment.findMany({
      where: { userId, status: { in: [...BIGSKY_OPEN] }, dealExpiration: { not: null } },
      select: { id: true, itemName: true, status: true, commitmentAmount: true, fulfilled: true, dealExpiration: true, orderLinks: { select: { quantity: true, order: { select: orderSelect } } } },
    }),
    prisma.bfmrReservation.findMany({
      where: { userId, status: { notIn: [...BFMR_DONE] }, raw: { contains: 'deadline' } },
      select: {
        id: true, itemName: true, dealTitle: true, status: true, qty: true, trackingNumber: true, bfmrOrderId: true, raw: true,
        orderLinks: { select: { quantity: true, order: { select: orderSelect } } },
        _count: { select: { submittedShipments: true } },
      },
    }),
  ]);
  const inputs: RiskInput[] = [];
  for (const c of bg) {
    inputs.push({ group: 'buyinggroup', id: c.id, label: c.dealTitle, status: c.status, committed: c.count, fulfilled: c.fulfilled, deadline: c.expiryDay, deadlineKind: 'expiry', linked: linkedOf(c.orderLinks) });
  }
  for (const c of sky) {
    inputs.push({ group: 'bigsky', id: c.id, label: c.itemName, status: c.status, committed: c.commitmentAmount, fulfilled: c.fulfilled, deadline: c.dealExpiration, deadlineKind: 'expiry', linked: linkedOf(c.orderLinks) });
  }
  for (const r of bfmr) {
    const d = bfmrDeadlines(r.raw);
    const input = bfmrRiskInput({
      id: r.id, label: r.itemName || r.dealTitle || `reservation ${r.id}`, status: r.status, qty: r.qty,
      trackingSubmitted: !!r.trackingNumber || r._count.submittedShipments > 0, bfmrOrderId: r.bfmrOrderId,
      trackingDeadline: d.tracking, orderDeadline: d.order, linked: linkedOf(r.orderLinks),
    });
    if (input) inputs.push(input);
  }
  return commitmentRisks(inputs, now, windowDays);
}
