import { reportRouteFailure } from '@/lib/escalationFailures';
import type { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { retryDedupeWhere } from '@/lib/extensionCommandDedupe';
import { planRetry, retryTargetFor } from '@/lib/extensionCommandActions';
import { kickSidecarPoll } from '@/lib/sidecarKick';
import { retryMgcpLink } from '@/lib/mgcpLinkRetryDb';
import { requireOrderUnlocked } from '@/lib/orderLock';
import { getSessionUserId } from '@/lib/auth';
import { queueUberForChrome } from '@/lib/uberHandoffDb';
import { queueCostcoEgift } from '@/lib/costcoEgiftDb';

// POST /api/extension/commands/:id/retry -- the Sync Status popup's
// "Retry" (Amazon goes back to the browser extension, the rest to the sidecar). Like the DELETE beside it this is a web-UI action: it is
// gated by proxy.ts's session cookie and takes no extension secret.
export async function POST(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const cmd = await prisma.extensionCommand.findUnique({ where: { id: parseInt(id) } });
    if (!cmd) return Response.json({ error: 'command not found' }, { status: 404 });

    const pending = await prisma.extensionCommand.findMany({ where: { status: 'pending' } });
    const plan = planRetry(cmd, pending);
    // The target the retry actually goes to, so the popup can name it.
    const target = retryTargetFor(cmd);

    switch (plan.kind) {
      case 'unsupported':
        return Response.json({ error: 'this command type cannot be retried' }, { status: 409 });
      case 'busy':
        return Response.json({ error: 'command is already running' }, { status: 409 });
      case 'already':
        kickSidecarPoll();
        return Response.json({ id: plan.id, action: 'already-queued', target });
      case 'merge': {
        // Only a row nobody has claimed may be dropped.
        const del = await prisma.extensionCommand.deleteMany({ where: { id: plan.deleteId, status: 'pending' } });
        if (del.count === 0) return Response.json({ error: 'command is no longer pending' }, { status: 409 });
        kickSidecarPoll();
        return Response.json({ id: plan.keepId, action: 'already-queued', target });
      }
      case 'retarget': {
        const upd = await prisma.extensionCommand.updateMany({
          where: { id: plan.id, status: 'pending' },
          data: { type: plan.type, targetBrowser: plan.targetBrowser, claimedBy: null },
        });
        if (upd.count === 0) return Response.json({ error: 'command is no longer pending' }, { status: 409 });
        kickSidecarPoll();
        return Response.json({ id: plan.id, action: 'retargeted', target });
      }
      case 'link': {
        // Same rules as the order's link list: the user's own order, not locked.
        const lock = await requireOrderUnlocked(plan.orderId, await getSessionUserId());
        if (lock) return lock;
        // The saved link is queued again (an Uber one for the extension, as the sidecar hand-off does).
        let ok = false;
        try {
          ok = await retryMgcpLink(plan.orderId, plan.linkId);
          if (ok && cmd.type === 'FETCH_UBER_EGIFT') await queueUberForChrome(plan.orderId);
        } catch (e) {
          // The error kind only: a database error may carry the decrypted link.
          console.error('[egift-retry] failed', (e as { name?: string })?.name, (e as { code?: string })?.code);
          return Response.json({ error: 'retry failed' }, { status: 500 });
        }
        if (!ok) return Response.json({ error: 'this gift card link cannot be retried' }, { status: 409 });
        const row = await prisma.extensionCommand.findFirst({
          where: { type: cmd.type, status: { in: ['pending', 'running'] }, payload: { contains: `"linkId":${plan.linkId},` } }, select: { id: true },
        });
        return Response.json({ id: row?.id, action: 'queued', target }, { status: 201 });
      }
      case 'costco': {
        const lock = await requireOrderUnlocked(plan.orderId, await getSessionUserId());
        if (lock) return lock;
        const q = await queueCostcoEgift(plan.orderId, plan.dryRun);
        if (q.status === 'missing') return Response.json({ error: 'this order has no delivery link or email to read again' }, { status: 409 });
        kickSidecarPoll();
        return Response.json({ id: q.command.id, action: q.status === 'open' ? 'already-queued' : 'queued', target }, { status: q.status === 'open' ? 200 : 201 });
      }
      case 'create': {
        // Like POST /api/extension/commands, a pending or running copy (e.g.
        // auto-sync, or another tab's click) is reused, but a per-order
        // command only matches a row for the same orders (equal payload).
        const existing = await prisma.extensionCommand.findFirst({
          where: retryDedupeWhere(plan.type, plan.targetBrowser, plan.payload),
        });
        if (existing) {
          kickSidecarPoll();
          return Response.json({ id: existing.id, action: 'already-queued', target });
        }
        const row = await prisma.extensionCommand.create({
          data: { type: plan.type, payload: plan.payload, targetBrowser: plan.targetBrowser },
        });
        kickSidecarPoll();
        return Response.json({ id: row.id, action: 'queued', target }, { status: 201 });
      }
    }
  } catch (e) {
    reportRouteFailure('app/api/extension/commands/[id]/retry/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
