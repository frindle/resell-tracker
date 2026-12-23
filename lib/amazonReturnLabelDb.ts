import { prisma } from '@/lib/db';
import { AMAZON_EXTENSION_TARGET } from '@/lib/amazonSync';
import { fetchQrImage } from '@/lib/amazonQrFetch';
import { saveAmazonReturnLabel } from '@/lib/amazonReturnLabelSave';
import {
  FETCH_RETURN_LABEL, blocksRequeue, stuckFetchWhere, queueAmazonReturnLabelFetches as queue, type QueueDeps,
} from '@/lib/amazonReturnLabelQueue';
import { scrubEgiftPayload } from '@/lib/amazonEgift';
import type { ParsedEmailOrder } from '@/lib/emailMessage';

export { FETCH_RETURN_LABEL };

/** A FETCH_RETURN_LABEL left 'running' for over 15 minutes, or a FETCH_AMAZON_EGIFT / FETCH_CASHSTAR_EGIFT for over an hour (sidecar/extension died), becomes failed ('timed out'), so a retry or the email import may queue it again (blocksRequeue). */
export async function reapStuckReturnLabelFetches(now: Date = new Date()): Promise<number> {
  // A reaped eGift run still holds its decrypted link: drop it, and fail a CashStar link so a person's Retry can queue it again.
  const eg = await prisma.extensionCommand.findMany({
    where: { AND: [stuckFetchWhere(now), { type: { in: ['FETCH_AMAZON_EGIFT', 'FETCH_CASHSTAR_EGIFT'] } }] }, select: { id: true, type: true, payload: true },
  });
  // Fail first: the scrub below bumps updatedAt, which would take these rows out of the stuck window for another hour.
  const r = await prisma.extensionCommand.updateMany({
    where: stuckFetchWhere(now),
    data: { status: 'failed', result: JSON.stringify({ error: 'timed out' }) },
  });
  for (const c of eg) {
    const scrubbed = scrubEgiftPayload(c.payload);
    if (scrubbed !== c.payload) await prisma.extensionCommand.update({ where: { id: c.id }, data: { payload: scrubbed } });
    if (c.type !== 'FETCH_CASHSTAR_EGIFT') continue;
    try {
      const p = JSON.parse(scrubbed ?? '{}') as { orderId?: unknown; linkId?: unknown };
      if (typeof p.orderId === 'number' && typeof p.linkId === 'number') {
        await prisma.orderMgcpLink.updateMany({ where: { id: p.linkId, orderId: p.orderId, status: 'pending' }, data: { status: 'failed' } });
      }
    } catch { /* nothing to mark */ }
  }
  return r.count;
}

const defaultDeps: QueueDeps = {
  ordersByNumber: async orderNumber =>
    prisma.order.findMany({
      where: { platform: 'Amazon', orderNumber },
      select: { id: true, userId: true, blockedAddressPattern: true, darkbloomCategory: true },
    }),
  hasAttachment: async (orderId, sourceKey) => !!(await prisma.orderAttachment.findFirst({ where: { orderId, sourceKey }, select: { id: true } })),
  // The rmaId is alphanumeric (the parser checks), so matching it inside the JSON text is exact.
  hasCommand: async rmaId => blocksRequeue(await prisma.extensionCommand.findMany({
    where: { type: FETCH_RETURN_LABEL, payload: { contains: `"rmaId":"${rmaId}"` } },
    select: { status: true, result: true },
  })),
  createCommand: async payload => {
    await prisma.extensionCommand.create({ data: { type: FETCH_RETURN_LABEL, payload, targetBrowser: AMAZON_EXTENSION_TARGET } });
  },
  reapStuck: () => reapStuckReturnLabelFetches(),
  fetchQr: url => fetchQrImage(url),
  saveQr: (userId, body) => saveAmazonReturnLabel(userId, body),
};

export const queueAmazonReturnLabelFetches = (emails: readonly ParsedEmailOrder[], deps: QueueDeps = defaultDeps) => queue(emails, deps);
