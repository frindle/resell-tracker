import { prisma } from '@/lib/db';
import { encryptSetting } from '@/lib/secrets';
import { hashMgcpLink } from '@/lib/mgcpLinkApi';
import { planCardCenterSale } from '@/lib/cardCenterDefaultDb';
import { withKeyedLock } from '@/lib/keyedLock';
import { ingestUberLinks, uberOrderNumbersBefore, type UberIngestDeps } from '@/lib/uberGiftIngest';

// prisma wiring for lib/uberGiftIngest.ts. Safe on every run: it acts once per order and link.
const deps: UberIngestDeps = {
  findUberOrders: (orderNumbers) =>
    prisma.order.findMany({ where: { platform: 'Uber', orderNumber: { in: [...orderNumbers] } }, select: { id: true, userId: true } }),
  storeLink: async (order, link) => {
    const linkHash = hashMgcpLink(link);
    const where = { orderId_linkHash: { orderId: order.id, linkHash } };
    const row = await prisma.orderMgcpLink.findUnique({ where, select: { id: true, status: true } });
    if (row) return row;
    await planCardCenterSale(order.id);
    return prisma.orderMgcpLink.create({ data: { orderId: order.id, linkEnc: encryptSetting(link), linkHash }, select: { id: true, status: true } });
  },
  hasOpenScrape: async (orderId) =>
    !!(await prisma.extensionCommand.findFirst({
      where: { type: 'SCRAPE_MGCP', payload: JSON.stringify({ orderId }), status: { in: ['pending', 'running'] } }, select: { id: true },
    })),
  queueScrape: async (orderId) => {
    await prisma.extensionCommand.create({ data: { type: 'SCRAPE_MGCP', targetBrowser: 'sidecar', payload: JSON.stringify({ orderId }) } });
  },
};

/** Handles every Uber gift receipt in a fetched batch. Never throws; logs counts only. */
export async function ingestUberGiftEmails(
  emails: readonly { orderNumber?: string; uberRedeemLink?: string; date?: string }[],
  opts: { userId?: number | null } = {},
): Promise<void> {
  // A receipt names its order; the separate gift email does not, so its send time picks the receipt just before it.
  const items = emails.flatMap(e => !e.uberRedeemLink ? [] : [{
    orderNumbers: e.orderNumber ? [e.orderNumber] : e.date ? uberOrderNumbersBefore(new Date(e.date)) : [],
    link: e.uberRedeemLink,
  }]);
  if (!items.length) return;
  try {
    const c = await withKeyedLock('uber-gift-ingest', () => ingestUberLinks(items, deps, opts));
    console.log(`[uber-gift-ingest] ${Object.entries(c).map(([k, v]) => `${k}=${v}`).join(' ')}`);
  } catch {
    console.error('[uber-gift-ingest] run failed');
  }
}
