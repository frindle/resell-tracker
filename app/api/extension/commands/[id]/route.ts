import { reportRouteFailure } from '@/lib/escalationFailures';
import type { NextRequest } from 'next/server';
import { reportCommandFailure } from '@/lib/escalationFailures';
import { prisma } from '@/lib/db';
import { verifyExtensionSecret } from '@/lib/extensionAuth';
import { TRACK_AMAZON } from '@/lib/amazonTracking';
import { VISIT_AMAZON, pauseAutoVisits, settleAutoVisits } from '@/lib/amazonVisitQueue';
import type { Stage } from '@/lib/amazonVisitPlan';
import { egiftCommandEnded } from '@/lib/egiftShadowDb';
import { reportTrackFailure } from '@/lib/amazonTrackingQueue';
import { FETCH_AMAZON_EGIFT, scrubEgiftPayload } from '@/lib/amazonEgift';
import { FETCH_UBER_EGIFT } from '@/lib/uberEgift';
import { FETCH_CASHSTAR_EGIFT } from '@/lib/cashstarEgift';
import { FETCH_COSTCO_EGIFT } from '@/lib/costcoEgift';
import { queueNextAmazonEgift } from '@/lib/amazonGiftIngestDb';
import { isSiteBlocked } from '@/lib/amazonEgiftBackoff';
import { checksMustStop } from '@/lib/buyToday/check';
import { stopChecks } from '@/lib/buyToday/checkDb';
import { recordEgiftBlock, resetEgiftBlocks } from '@/lib/amazonEgiftBackoffDb';

// PATCH is exclusively how a poller (sidecar or a real browser extension)
// reports a command's status back -- see the matching comment in
// ../route.ts's GET for why proxy.ts's own secret gate can't be relied on
// alone here. Nothing else in this repo calls this endpoint.
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
  if (!verifyExtensionSecret(req)) {
    return Response.json({ error: 'extension secret missing or invalid' }, { status: 401 });
  }
  const { id } = await params;
  const { status, result } = await req.json() as { status: string; result?: unknown };

  const valid = ['running', 'done', 'failed'];
  if (!valid.includes(status)) return new Response(`invalid status: ${status}`, { status: 400 });

  const claimedBy = req.headers.get('X-Extension-Browser');
  // A report sent twice must not count a run's unread orders twice.
  const before = await prisma.extensionCommand.findUnique({ where: { id: parseInt(id) }, select: { status: true } });
  const alreadyEnded = before?.status === 'done' || before?.status === 'failed';
  // A capture the card site blocked: the link stays pending and its next command waits out the shared cooldown (lib/amazonEgiftBackoff.ts).
  let waitingOutBlock = false;
  const command = await prisma.extensionCommand.update({
    where: { id: parseInt(id) },
    data: {
      status,
      result: result != null ? JSON.stringify(result) : null,
      ...(claimedBy ? { claimedBy } : {}),
    },
  });
  // The eGift link is a bearer secret: once the command ends it is dropped from the row. A failed read is left for a person to retry.
  if ((command.type === FETCH_AMAZON_EGIFT || command.type === FETCH_UBER_EGIFT || command.type === FETCH_CASHSTAR_EGIFT) && (status === 'done' || status === 'failed')) {
    const scrubbed = scrubEgiftPayload(command.payload);
    if (scrubbed !== command.payload) {
      await prisma.extensionCommand.update({ where: { id: command.id }, data: { payload: scrubbed } });
      command.payload = scrubbed;
    }
    // The shared cooldown is Amazon's. A CashStar bot check needs a person: its link is failed (below) so Retry can queue it again.
    const backoff = command.type !== FETCH_CASHSTAR_EGIFT;
    if (backoff && status === 'done' && !alreadyEnded) await resetEgiftBlocks().catch(() => {});
    if (backoff && status === 'failed' && !alreadyEnded && isSiteBlocked(result)) {
      waitingOutBlock = true;
      // Reported once, when the cooldown first reaches its cap; the link is never failed for a block.
      if (await recordEgiftBlock().catch(() => false)) reportCommandFailure(command.type, result);
    }
    if (status === 'failed' && !alreadyEnded && !waitingOutBlock) {
      try {
        const p = JSON.parse(command.payload ?? '{}') as { orderId?: unknown; linkId?: unknown };
        if (typeof p.orderId === 'number' && typeof p.linkId === 'number') {
          await prisma.orderMgcpLink.updateMany({ where: { id: p.linkId, orderId: p.orderId, status: 'pending' }, data: { status: 'failed' } });
        }
      } catch { /* nothing to mark */ }
    }
    if (!alreadyEnded) await queueNextAmazonEgift();
  }
  // The Costco delivery link and email are secrets too: dropped once the command ends. A failed read is queued again from the order (Retry).
  if (command.type === FETCH_COSTCO_EGIFT && (status === 'done' || status === 'failed')) {
    const scrubbed = scrubEgiftPayload(command.payload);
    if (scrubbed !== command.payload) {
      await prisma.extensionCommand.update({ where: { id: command.id }, data: { payload: scrubbed } });
      command.payload = scrubbed;
    }
  }
  // A run the extension gave up on: send the failure (shaped, no ids) to the home lab queue.
  if (status === 'failed' && !alreadyEnded && !waitingOutBlock) reportCommandFailure(command.type, result);
  // eGift shadow mode: a finished real scrape queues its one dry run; a finished dry run logs the comparison.
  if ((command.type === 'SCRAPE_EGIFT' || command.type === FETCH_COSTCO_EGIFT) && !alreadyEnded && (status === 'done' || status === 'failed')) {
    await egiftCommandEnded({ type: command.type, payload: command.payload, status, result: command.result });
  }
  // Tell the user when the browser extension gives up on a tracking lookup.
  if (command.type === TRACK_AMAZON && status === 'failed' && claimedBy) {
    await reportTrackFailure(command.payload, result).catch(e => console.error('[amazon-tracking] failure report failed:', String(e).slice(0, 160)));
  }
  // Amazon asked for a sign-in or a robot check on a Buy today page: no more pages are opened until the next Sync click.
  if (status === 'failed' && !alreadyEnded && checksMustStop(command, result)) {
    await stopChecks().catch(e => console.error('[buy-today] stopping the page checks failed:', String(e).slice(0, 160)));
  }
  // A block page stops the automatic visits until the next Sync click.
  if (command.type === VISIT_AMAZON && status === 'failed' && (result as { blocked?: boolean } | null)?.blocked) {
    let uid = 0;
    try { uid = Number((JSON.parse(command.payload ?? '{}') as { userId?: unknown }).userId); } catch { /* none */ }
    if (uid > 0) await pauseAutoVisits(uid).catch(e => console.error('[amazon-visits] pause failed:', String(e).slice(0, 160)));
  }
  // An automatic run ended: orders whose pages were never read go back in line.
  if (command.type === VISIT_AMAZON && !alreadyEnded && (status === 'done' || status === 'failed')) {
    try {
      const p = JSON.parse(command.payload ?? '{}') as { userId?: unknown; visits?: { orderNumber?: unknown; stages?: unknown }[] };
      const uid = Number(p.userId);
      const visits = (Array.isArray(p.visits) ? p.visits : [])
        .map(v => ({
          orderNumber: String(v?.orderNumber ?? ''),
          stages: (Array.isArray(v?.stages) ? v.stages : []).filter((s): s is Stage => s === 'detail' || s === 'track'),
        }))
        .filter(v => v.orderNumber);
      const r = (result ?? {}) as { blocked?: unknown; notStarted?: unknown };
      if (uid > 0 && visits.length) {
        await settleAutoVisits(uid, visits, command.createdAt, {
          // Not the orders' fault: a block page, or another run was already going.
          refund: r.blocked === true || r.notStarted === true,
        });
      }
    } catch (e) {
      console.error('[amazon-visits] settle failed:', String(e).slice(0, 160));
    }
  }
  return Response.json(command);
  } catch (e) {
    reportRouteFailure('app/api/extension/commands/[id]/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
  const { id } = await params;
  await prisma.extensionCommand.delete({ where: { id: parseInt(id) } });
  return new Response(null, { status: 204 });
  } catch (e) {
    reportRouteFailure('app/api/extension/commands/[id]/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
