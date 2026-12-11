import { prisma } from '@/lib/db';
import { AMAZON_EXTENSION_TARGET } from '@/lib/amazonSync';
import { fetchQrImage } from '@/lib/amazonQrFetch';
import { saveAmazonReturnLabel } from '@/lib/amazonReturnLabelSave';
import {
  FETCH_RETURN_LABEL, stuckFetchWhere, queueAmazonReturnLabelFetches as queue, type QueueDeps,
} from '@/lib/amazonReturnLabelQueue';
import type { ParsedEmailOrder } from '@/lib/emailMessage';

export { FETCH_RETURN_LABEL };

/** A FETCH_RETURN_LABEL left 'running' for over 15 minutes (sidecar/extension died) becomes failed, so it stops blocking a re-queue. */
export async function reapStuckReturnLabelFetches(now: Date = new Date()): Promise<number> {
  const r = await prisma.extensionCommand.updateMany({
    where: stuckFetchWhere(now),
    data: { status: 'failed', result: JSON.stringify({ error: 'timed out' }) },
  });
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
  hasCommand: async rmaId => !!(await prisma.extensionCommand.findFirst({
    where: { type: FETCH_RETURN_LABEL, status: { in: ['pending', 'running', 'done'] }, payload: { contains: `"rmaId":"${rmaId}"` } },
    select: { id: true },
  })),
  failedFetchTimes: async rmaId => (await prisma.extensionCommand.findMany({
    where: { type: FETCH_RETURN_LABEL, status: 'failed', payload: { contains: `"rmaId":"${rmaId}"` } },
    select: { updatedAt: true },
  })).map(r => r.updatedAt),
  createCommand: async payload => {
    await prisma.extensionCommand.create({ data: { type: FETCH_RETURN_LABEL, payload, targetBrowser: AMAZON_EXTENSION_TARGET } });
  },
  reapStuck: () => reapStuckReturnLabelFetches(),
  fetchQr: url => fetchQrImage(url),
  saveQr: (userId, body) => saveAmazonReturnLabel(userId, body),
};

export const queueAmazonReturnLabelFetches = (emails: readonly ParsedEmailOrder[], deps: QueueDeps = defaultDeps) => queue(emails, deps);
