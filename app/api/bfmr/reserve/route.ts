import { reportRouteFailure } from '@/lib/escalationFailures';
import { NextRequest } from 'next/server';
import { getSetting, upsertSetting, prisma } from '@/lib/db';
import { UNCONFIRMED_RESERVE_KEY_PREFIX, isReserveNotSent } from '@/lib/bfmrReservationHealth';
import { pendingItemIds, itemWaitingOnConfirmation, WAITING_ON_CONFIRMATION_MESSAGE } from '@/lib/bfmrReserveBlock';
import { checkAndReserve } from '@/lib/bfmrWeb';
import { getSessionUserId } from '@/lib/auth';
import { recordGroupAction } from '@/lib/groupActionLog';
import { groupActionOutcome } from '@/lib/groupActionLabels';

// Items whose reserve was sent but never confirmed, still blocked: flagged after the last
// completed BFMR sync (a sync is what shows whether the reservation exists).
export async function GET() {
  try {
    const uid = (await getSessionUserId()) ?? null;
    return Response.json({ itemIds: await pendingItemIds(prisma, uid) });
  } catch (e) {
    reportRouteFailure('app/api/bfmr/reserve/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}

const markUnconfirmed = (uid: number | null, itemId: number) =>
  upsertSetting(uid, UNCONFIRMED_RESERVE_KEY_PREFIX + itemId, new Date().toISOString()).catch(() => {});

export async function POST(req: NextRequest) {
  try {
  const userId = await getSessionUserId();
  const uid = userId ?? null;

  const emailRow = await getSetting(uid, 'bfmr_email');
  const passwordRow = await getSetting(uid, 'bfmr_password');
  if (!emailRow?.value || !passwordRow?.value) {
    return new Response('BFMR credentials not configured', { status: 400 });
  }

  const { dealSlug, itemId, qty } = await req.json() as { dealSlug: string; itemId: number; qty: number };
  if (!dealSlug || !itemId) return new Response('dealSlug and itemId required', { status: 400 });

  // Same persisted state the deals page uses (C5): refuse an item still waiting on confirmation.
  if (await itemWaitingOnConfirmation(prisma, uid, Number(itemId))) {
    return Response.json({ error: WAITING_ON_CONFIRMATION_MESSAGE, waitingOnConfirmation: true }, { status: 409 });
  }

  let result: Awaited<ReturnType<typeof checkAndReserve>>;
  try {
    result = await checkAndReserve(emailRow.value, passwordRow.value, dealSlug, itemId, qty ?? 1, uid);
  } catch (e) {
    await recordGroupAction({
      userId: uid, group: 'BFMR', action: 'reserve', source: 'manual', ...groupActionOutcome(e),
      summary: `reserve qty ${qty ?? 1} failed`, detail: { dealSlug, itemId, qty: qty ?? 1 },
    });
    // The POST may have taken effect: keep this item blocked until the next sync.
    // Not when it failed before the request went out: nothing can have been reserved.
    if (!isReserveNotSent(e)) await markUnconfirmed(uid, itemId);
    throw e;
  }
  if (result.unconfirmed) await markUnconfirmed(uid, itemId);
  await recordGroupAction({
    userId: uid, group: 'BFMR', action: 'reserve', source: 'manual',
    result: result.reserved ? 'ok' : result.unconfirmed ? 'error' : 'skipped',
    summary: result.reserved ? `reserved qty ${result.qtyReserved}` : result.unconfirmed ? 'BFMR did not confirm the reservation' : 'nothing available to reserve',
    detail: { dealSlug, itemId, qtyRequested: qty ?? 1, qtyReserved: result.qtyReserved },
  });
  return Response.json(result);
  } catch (e) {
    reportRouteFailure('app/api/bfmr/reserve/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
