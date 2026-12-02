import { prisma } from '@/lib/db';
import { parseCarrierPage } from '@/lib/carrierPage';
import { nextCarrierStatus } from '@/lib/carrierPlan';
import { reportCarrierPageUnknown } from '@/lib/escalationFailures';
import { recordExpectedForTracking } from '@/lib/expectedDeliveryDb';

/** The most page text a carrier page post may carry. */
export const CARRIER_PAGE_MAX_TEXT = 200_000;

/**
 * Reads the visible text of a FedEx / UPS tracking page the extension opened and saves what it says (CarrierDelivery,
 * and the carrier's estimate for the order). Shared by the TRACK_CARRIER post (app/api/extension/carrier-page) and the
 * trackCarrier plan's result (lib/planResultHandlers.ts), so both end in the same parse and the same rows. Neither the
 * text nor the tracking number is logged.
 */
export async function saveCarrierPage(userId: number, carrier: 'fedex' | 'ups', trackingNumber: string, text: string, now = new Date()): Promise<{ status: string }> {
  const result = parseCarrierPage(text, now);
  if (result.status === 'unknown') reportCarrierPageUnknown(carrier, text);
  const existing = await prisma.carrierDelivery.findUnique({ where: { userId_trackingNumber: { userId, trackingNumber } } });
  // A delivery already recorded is not undone by a later page that reads differently.
  if (existing?.status === 'delivered' && existing.deliveredAt) return { status: 'delivered' };
  const status = nextCarrierStatus(result.status, existing?.status);
  const data = {
    carrier,
    status,
    deliveredAt: result.status === 'delivered' ? result.deliveredAt ?? null : null,
    source: 'carrier-page',
    checkedAt: now,
  };
  await prisma.carrierDelivery.upsert({
    where: { userId_trackingNumber: { userId, trackingNumber } },
    create: { userId, trackingNumber, attempts: 1, ...data },
    update: data,
  });
  // "Estimated delivery ..." on a package that is not delivered: the carrier's own expected day for its orders.
  if (result.status !== 'delivered') await recordExpectedForTracking(userId, trackingNumber, text, now);
  return { status: result.status };
}
