import { prisma } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { getSetting } from '@/lib/db';
import { getBgAccessToken } from '@/lib/bgAuth';
import { submitTracking as bgSubmitTracking } from '@/lib/buyinggroup';
import { submitTracking as bsSubmitTracking } from '@/lib/bigsky';
import { normalizeTrackingForSubmit } from '@/lib/trackingUrl';
import { recordGroupAction } from '@/lib/groupActionLog';
import { groupActionOutcome, countSummary } from '@/lib/groupActionLabels';
import { NextRequest } from 'next/server';

export async function POST(req: NextRequest) {
  const userId = await getSessionUserId();
  const uid = userId ?? null;

  const { ids } = await req.json() as { ids: number[] };
  if (!Array.isArray(ids) || ids.length === 0) {
    return Response.json({ error: 'No order IDs provided' }, { status: 400 });
  }

  const orders = await prisma.order.findMany({
    where: { id: { in: ids }, ...(uid ? { userId: uid } : { userId: null }) },
    include: { buyer: true },
  });

  // Separate by buyer group, keeping a per-group order-id list so we can
  // mark trackingSubmittedToBg after a successful submit.
  const bgTrackings: string[] = [];
  const bgOrderIds: number[] = [];
  const bsTrackings: string[] = [];
  const bsOrderIds: number[] = [];
  const bgPerOrder = new Map<number, string[]>();
  const bsPerOrder = new Map<number, string[]>();

  // One group_action row per order covered by a batched submit (error undefined = the call returned).
  const record = async (group: 'BG' | 'BigSky', perOrder: Map<number, string[]>, error?: unknown) => {
    const outcome = groupActionOutcome(error);
    for (const [orderId, trackings] of perOrder) {
      await recordGroupAction({
        userId: uid, group, action: 'submit_tracking', orderId, source: 'manual',
        result: outcome.result, status: outcome.status ?? null,
        summary: countSummary(trackings.length, 'tracking number'),
        detail: { trackingNumbers: trackings },
      });
    }
  };

  for (const order of orders) {
    if (!order.trackingNumbers) continue;
    const trackings = order.trackingNumbers.split(',').map(normalizeTrackingForSubmit).filter(Boolean);
    // Nothing valid left after normalising: nothing is sent, so the order must not be marked submitted.
    if (trackings.length === 0) continue;
    const buyerName = order.buyer?.name?.toLowerCase() ?? '';
    if (buyerName.includes('buyinggroup') || buyerName.includes('buying group')) {
      bgTrackings.push(...trackings);
      bgOrderIds.push(order.id);
      bgPerOrder.set(order.id, trackings);
    } else if (buyerName.includes('bigsky') || buyerName.includes('big sky')) {
      bsTrackings.push(...trackings);
      bsOrderIds.push(order.id);
      bsPerOrder.set(order.id, trackings);
    }
  }

  const results: Record<string, unknown> = {};
  const errors: Record<string, string> = {};
  const submittedIds: number[] = [];

  if (bgTrackings.length > 0) {
    try {
      const token = await getBgAccessToken(uid);
      results.buyinggroup = await bgSubmitTracking(token, bgTrackings);
      results.buyinggroup_count = bgTrackings.length;
      submittedIds.push(...bgOrderIds);
      await record('BG', bgPerOrder);
    } catch (e) {
      await record('BG', bgPerOrder, e);
      errors.buyinggroup = String(e);
    }
  }

  if (bsTrackings.length > 0) {
    try {
      const cookieSetting = await getSetting(uid, 'bigsky_cookie');
      if (!cookieSetting?.value) throw new Error('BigSky cookie not configured');
      results.bigsky = await bsSubmitTracking(cookieSetting.value, bsTrackings, uid);
      results.bigsky_count = bsTrackings.length;
      submittedIds.push(...bsOrderIds);
      await record('BigSky', bsPerOrder);
    } catch (e) {
      await record('BigSky', bsPerOrder, e);
      errors.bigsky = String(e);
    }
  }

  if (submittedIds.length > 0) {
    await prisma.order.updateMany({
      where: { id: { in: submittedIds } },
      data: { trackingSubmittedToBg: true },
    });
  }

  const submitted = bgTrackings.length + bsTrackings.length;
  if (submitted === 0) {
    return Response.json({ error: 'No tracking numbers found on selected orders for BuyingGroup or BigSky buyers' }, { status: 400 });
  }

  return Response.json({ submitted, results, errors: Object.keys(errors).length ? errors : undefined });
}
