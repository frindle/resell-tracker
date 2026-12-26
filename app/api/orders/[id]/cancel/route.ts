import { reportRouteFailure } from '@/lib/escalationFailures';
import { getSessionUserId } from '@/lib/auth';
import { requireOrderUnlocked } from '@/lib/orderLock';
import { cancelOrder, uncancelOrder } from '@/lib/orderCancel';
import { reduceAfterCancel } from '@/lib/cancelReduceRun';
import { NextRequest } from 'next/server';

export async function POST(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const userId = await getSessionUserId();
    const { id } = await params;
    const orderId = parseInt(id);
    const lockErr = await requireOrderUnlocked(orderId, userId ?? null);
    if (lockErr) return lockErr;

    const { order, released } = await cancelOrder(orderId, userId ?? null, { log: { source: 'button', by: 'self' } });
    // The cancel is done; a BG problem must never fail it (the helper never throws, this is belt and braces).
    if (userId != null) await reduceAfterCancel(userId, released, undefined, { orderId, source: 'manual' }).catch(() => []);
    return Response.json(order);
  } catch (e) {
    reportRouteFailure('app/api/orders/[id]/cancel/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}

// Undo a wrong cancel. The order is locked by the cancel, so the unlocked check POST does would always refuse.
export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const userId = await getSessionUserId();
    const { id } = await params;
    const order = await uncancelOrder(parseInt(id), userId ?? null);
    if (!order) return Response.json({ error: 'Not found or not cancelled' }, { status: 404 });
    return Response.json(order);
  } catch (e) {
    reportRouteFailure('app/api/orders/[id]/cancel/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
