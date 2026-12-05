import { prisma, getSetting } from './db';
import {
  commitmentRisks, parseRiskWindow, BG_OPEN, BIGSKY_OPEN, BFMR_DONE, RISK_WINDOW_SETTING, type CommitmentRisk,
} from './commitmentExpiryRisk.ts';
import { buildRiskInputs, bfmrDeadlineWarning, trackingKeys } from './commitmentExpiryRiskRows.ts';

const DAY_MS = 86_400_000;

// Loads the open commitments and reservations of one user and runs lib/commitmentExpiryRisk.ts. Reads only.

const orderSelect = {
  id: true, trackingNumbers: true, locked: true, cancelled: true, lost: true, expectedDeliveryEnd: true,
  returns: { select: { quantity: true, status: true, commitmentLinkId: true, bfmrLinkId: true } },
} as const;

export async function riskWindowFor(userId: number | null): Promise<number> {
  return parseRiskWindow((await getSetting(userId, RISK_WINDOW_SETTING))?.value);
}

/** Every open commitment/reservation of `userId` at risk of missing its deadline, soonest first. */
export async function loadCommitmentRisks(userId: number, now: Date = new Date()): Promise<CommitmentRisk[]> {
  const windowDays = await riskWindowFor(userId);
  const [bg, sky, bfmr] = await Promise.all([
    prisma.buyingGroupCommitment.findMany({
      where: { userId, status: { in: [...BG_OPEN] }, expiryDay: { not: null } },
      select: { id: true, dealTitle: true, status: true, count: true, fulfilled: true, expiryDay: true, orderLinks: { select: { id: true, quantity: true, order: { select: orderSelect } } } },
    }),
    prisma.bigSkyCommitment.findMany({
      where: { userId, status: { in: [...BIGSKY_OPEN] }, dealExpiration: { not: null } },
      select: { id: true, itemName: true, status: true, commitmentAmount: true, fulfilled: true, fulfillments: true, creationDate: true, dealCreated: true, dealExpiration: true, orderLinks: { select: { id: true, quantity: true, order: { select: orderSelect } } } },
    }),
    prisma.bfmrReservation.findMany({
      where: { userId, status: { notIn: [...BFMR_DONE] } },
      select: {
        id: true, itemName: true, dealTitle: true, status: true, qty: true, trackingNumber: true, bfmrOrderId: true, raw: true,
        orderLinks: { select: { id: true, quantity: true, order: { select: orderSelect } } },
        submittedShipments: { select: { qty: true } },
      },
    }),
  ]);
  // The deadline key names are unconfirmed: say so once per run (count and ids) when open reservations show neither.
  const warn = bfmrDeadlineWarning(bfmr);
  if (warn) console.warn(warn);
  // Orders a BigSky scan may have filled (as app/api/bigsky/commitments/route.ts: placed from 60 days before the oldest commitment).
  const starts = sky.map(r => (r.creationDate ?? r.dealCreated)?.getTime()).filter((t): t is number => t != null);
  const since = starts.length ? new Date(Math.min(...starts) - 60 * DAY_MS) : null;
  const scanOrders = sky.length === 0 ? [] : await prisma.order.findMany({
    where: { userId, trackingNumbers: { not: null }, ...(since ? { orderDate: { gte: since } } : {}) },
    select: { id: true, trackingNumbers: true },
  });
  // Tracking numbers the carrier says were delivered: a delivered order covers whatever its merchant ETA says.
  const keys = trackingKeys([...bg, ...sky, ...bfmr]);
  const carrier = keys.length === 0 ? [] : await prisma.carrierDelivery.findMany({
    where: { userId, trackingNumber: { in: keys }, OR: [{ status: 'delivered' }, { deliveredAt: { not: null } }] },
    select: { trackingNumber: true },
  });
  const inputs = buildRiskInputs({ bg, sky, bfmr }, scanOrders, new Set(carrier.map(c => c.trackingNumber)));
  return commitmentRisks(inputs, now, windowDays);
}
