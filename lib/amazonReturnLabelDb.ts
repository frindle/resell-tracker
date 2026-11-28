import { prisma } from '@/lib/db';
import { AMAZON_EXTENSION_TARGET } from '@/lib/amazonSync';
import { amazonLabelSourceKey } from '@/lib/amazonReturnLabel';
import type { ParsedEmailOrder } from '@/lib/emailMessage';

export const FETCH_RETURN_LABEL = 'FETCH_RETURN_LABEL';

export type QueueDeps = {
  orderIdsByNumber: (orderNumber: string) => Promise<number[]>;
  hasAttachment: (orderId: number, sourceKey: string) => Promise<boolean>;
  hasCommand: (rmaId: string) => Promise<boolean>;
  createCommand: (payload: string) => Promise<void>;
};

const defaultDeps: QueueDeps = {
  orderIdsByNumber: async orderNumber =>
    (await prisma.order.findMany({ where: { platform: 'Amazon', orderNumber }, select: { id: true } })).map(o => o.id),
  hasAttachment: async (orderId, sourceKey) => !!(await prisma.orderAttachment.findFirst({ where: { orderId, sourceKey }, select: { id: true } })),
  // The rmaId is alphanumeric (the parser checks), so matching it inside the JSON text is exact.
  hasCommand: async rmaId => !!(await prisma.extensionCommand.findFirst({
    where: { type: FETCH_RETURN_LABEL, status: { in: ['pending', 'running', 'done'] }, payload: { contains: `"rmaId":"${rmaId}"` } },
    select: { id: true },
  })),
  createCommand: async payload => {
    await prisma.extensionCommand.create({ data: { type: FETCH_RETURN_LABEL, payload, targetBrowser: AMAZON_EXTENSION_TARGET } });
  },
};

// Queues one extension command per Amazon return email, to fetch the label from the logged-in return page.
// Off unless AMAZON_RETURN_LABEL_FETCH=1. Safe on every poll: a return already queued or saved is skipped.
// One email failing never stops the rest. Logs counts only.
export async function queueAmazonReturnLabelFetches(
  emails: readonly ParsedEmailOrder[], deps: QueueDeps = defaultDeps,
): Promise<{ seen: number; queued: number }> {
  if (process.env.AMAZON_RETURN_LABEL_FETCH !== '1') return { seen: 0, queued: 0 };
  let seen = 0;
  let queued = 0;
  let failed = 0;
  for (const e of emails) {
    const r = e.amazonReturn;
    if (!r?.orderNumber) continue;
    seen++;
    try {
      const ids = await deps.orderIdsByNumber(r.orderNumber);
      if (ids.length !== 1) continue;
      if (await deps.hasAttachment(ids[0], amazonLabelSourceKey(r.rmaId))) continue;
      if (await deps.hasCommand(r.rmaId)) continue;
      await deps.createCommand(JSON.stringify({
        orderId: ids[0], orderNumber: r.orderNumber, store: 'amazon', contractId: r.contractId, rmaId: r.rmaId, labelUrl: r.labelUrl,
      }));
      queued++;
    } catch {
      failed++;
    }
  }
  if (seen) console.log(`[amazon-return-label] seen=${seen} queued=${queued}${failed ? ` failed=${failed}` : ''}`);
  return { seen, queued };
}
