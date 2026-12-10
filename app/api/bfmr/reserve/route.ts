import { reportRouteFailure } from '@/lib/escalationFailures';
import { NextRequest } from 'next/server';
import { getSetting } from '@/lib/db';
import { checkAndReserve } from '@/lib/bfmrWeb';
import { getSessionUserId } from '@/lib/auth';
import { recordGroupAction } from '@/lib/groupActionLog';
import { groupActionOutcome } from '@/lib/groupActionLabels';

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

  let result: Awaited<ReturnType<typeof checkAndReserve>>;
  try {
    result = await checkAndReserve(emailRow.value, passwordRow.value, dealSlug, itemId, qty ?? 1, uid);
  } catch (e) {
    await recordGroupAction({
      userId: uid, group: 'BFMR', action: 'reserve', source: 'manual', ...groupActionOutcome(e),
      summary: `reserve qty ${qty ?? 1} failed`, detail: { dealSlug, itemId, qty: qty ?? 1 },
    });
    throw e;
  }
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
