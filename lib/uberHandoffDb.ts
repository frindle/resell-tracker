import { prisma } from '@/lib/db';
import { decryptSetting } from '@/lib/secrets';
import { isUberLink, uberEgiftCommand, uberEgiftPayloadPrefix, FETCH_UBER_EGIFT } from '@/lib/uberEgift';

/**
 * The sidecar could not read an order's Uber cards (a bot check, or the card page never showed): queue one
 * FETCH_UBER_EGIFT per link still waiting, for the browser extension's uberEgift plan. Returns how many were queued.
 */
export async function queueUberForChrome(orderId: number): Promise<number> {
  const links = await prisma.orderMgcpLink.findMany({ where: { orderId, status: 'pending' }, orderBy: { id: 'asc' }, select: { id: true, linkEnc: true } });
  let n = 0;
  for (const l of links) {
    const link = decryptSetting(l.linkEnc);
    if (!isUberLink(link)) continue;
    const open = await prisma.extensionCommand.findFirst({
      where: { type: FETCH_UBER_EGIFT, payload: { startsWith: uberEgiftPayloadPrefix(orderId, l.id) }, status: { in: ['pending', 'running'] } }, select: { id: true },
    });
    if (open) continue;
    await prisma.extensionCommand.create({ data: uberEgiftCommand(orderId, l.id, link) });
    n++;
  }
  return n;
}
