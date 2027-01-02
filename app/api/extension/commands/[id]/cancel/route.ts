import { reportRouteFailure } from '@/lib/escalationFailures';
import type { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { canCancel } from '@/lib/extensionCommandActions';
import { FETCH_AMAZON_EGIFT, scrubEgiftPayload } from '@/lib/amazonEgift';
import { FETCH_CASHSTAR_EGIFT } from '@/lib/cashstarEgift';
import { FETCH_COSTCO_EGIFT } from '@/lib/costcoEgift';
import { queueNextAmazonEgift } from '@/lib/amazonGiftIngestDb';

// POST /api/extension/commands/:id/cancel -- the Sync Status popup's "Cancel".
// Session-cookie gated like the DELETE beside it. Marks a pending or running
// row failed ("cancelled by user") so the queue behind it goes ahead.
export async function POST(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const cmd = await prisma.extensionCommand.findUnique({ where: { id: parseInt(id) } });
    if (!cmd) return Response.json({ error: 'command not found' }, { status: 404 });
    if (!canCancel(cmd.status)) return Response.json({ error: `cannot cancel a ${cmd.status} command` }, { status: 409 });
    // Status guard: a worker finishing it between the read and now wins.
    const res = await prisma.extensionCommand.updateMany({
      where: { id: cmd.id, status: { in: ['pending', 'running'] } },
      data: { status: 'failed', result: JSON.stringify({ error: 'cancelled by user' }) },
    });
    if (res.count === 0) return Response.json({ error: 'command already ended' }, { status: 409 });
    // Same follow-up as a worker-reported failure: drop the eGift link, free its link row, queue the next capture.
    if (cmd.type === FETCH_COSTCO_EGIFT) {
      const scrubbed = scrubEgiftPayload(cmd.payload);
      if (scrubbed !== cmd.payload) await prisma.extensionCommand.update({ where: { id: cmd.id }, data: { payload: scrubbed } });
    }
    if (cmd.type === FETCH_AMAZON_EGIFT || cmd.type === FETCH_CASHSTAR_EGIFT) {
      const scrubbed = scrubEgiftPayload(cmd.payload);
      if (scrubbed !== cmd.payload) await prisma.extensionCommand.update({ where: { id: cmd.id }, data: { payload: scrubbed } });
      try {
        const p = JSON.parse(cmd.payload ?? '{}') as { orderId?: unknown; linkId?: unknown };
        if (typeof p.orderId === 'number' && typeof p.linkId === 'number') {
          await prisma.orderMgcpLink.updateMany({ where: { id: p.linkId, orderId: p.orderId, status: 'pending' }, data: { status: 'failed' } });
        }
      } catch { /* nothing to mark */ }
      await queueNextAmazonEgift();
    }
    return Response.json({ id: cmd.id, action: 'cancelled' });
  } catch (e) {
    reportRouteFailure('app/api/extension/commands/[id]/cancel/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
