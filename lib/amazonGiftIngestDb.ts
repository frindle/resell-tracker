import { prisma } from '@/lib/db';
import { encryptSetting } from '@/lib/secrets';
import { hashMgcpLink } from '@/lib/mgcpLinkApi';
import { withKeyedLock } from '@/lib/keyedLock';
import { planCardCenterSale } from '@/lib/cardCenterDefaultDb';
import { canonicalGiftBrand } from '@/lib/giftBrand';
import { AWAITING_CODE_SOURCE } from '@/lib/giftCardReview';
import { decryptSetting } from '@/lib/secrets';
import { amazonEgiftCommand, FETCH_AMAZON_EGIFT, isAmazonEgiftLink, queueEgiftLinks, amazonEgiftLinkMarker } from '@/lib/amazonEgift';
import { ingestAmazonGifts, type AmazonGiftDeps, type AmazonGiftMail } from '@/lib/amazonGiftIngest';

const DAY = 24 * 60 * 60 * 1000;

// prisma wiring for lib/amazonGiftIngest.ts. Safe on every run: it acts once per order and link.
const deps: AmazonGiftDeps = {
  findAmazonOrders: (orderNumber) =>
    prisma.order.findMany({ where: { platform: 'Amazon', orderNumber }, select: { id: true, userId: true } }),
  findOrdersByBrandAmount: (brand, amount, at) =>
    prisma.order.findMany({
      where: {
        platform: 'Amazon', cost: amount, itemDescription: { contains: brand },
        OR: [{ orderedAt: { gte: new Date(at.getTime() - 3 * DAY), lte: new Date(at.getTime() + 3_600_000) } },
          { orderedAt: null, createdAt: { gte: new Date(at.getTime() - 3 * DAY), lte: new Date(at.getTime() + 3_600_000) } }],
      },
      select: { id: true, userId: true }, take: 2,
    }),
  storeCard: async (order, brand, amount, link) => {
    const linkHash = hashMgcpLink(link);
    const where = { orderId_linkHash: { orderId: order.id, linkHash } };
    const row = await prisma.orderMgcpLink.findUnique({ where, select: { status: true } });
    if (row) return row;
    // The card exists from now on, with its brand and face value; the extension fills in number and PIN.
    await planCardCenterSale(order.id);
    return prisma.$transaction(async (tx) => {
      const card = await tx.giftCard.create({ data: { orderId: order.id, merchant: canonicalGiftBrand(brand), value: amount, cardNumber: '', codeSource: AWAITING_CODE_SOURCE } });
      return tx.orderMgcpLink.create({ data: { orderId: order.id, linkEnc: encryptSetting(link), linkHash, giftCardId: card.id }, select: { status: true } });
    });
  },
  // Nothing to queue when every pending link of the order already has a capture waiting or running.
  hasPendingScrape: async (orderId) => (await pendingLinks(orderId)).every(l => l.active),
  // Every pending link of the order, each once: the extension runs a poll's commands back to back, so there is no gap between them.
  queueScrape: async (orderId) => { await queuePending(orderId); },
};

/** Handles every Amazon eGift email in a fetched batch. Never throws; logs counts only. */
export async function ingestAmazonGiftEmails(
  emails: readonly { amazonGift?: AmazonGiftMail }[],
  opts: { userId?: number | null } = {},
): Promise<void> {
  const mails = emails.flatMap(e => (e.amazonGift ? [e.amazonGift] : []));
  if (!mails.some(m => m.kind === 'gift')) return;
  try {
    const c = await withKeyedLock('amazon-gift-ingest', () => ingestAmazonGifts(mails, deps, opts));
    console.log(`[amazon-gift-ingest] ${Object.entries(c).map(([k, v]) => `${k}=${v}`).join(' ')}`);
  } catch {
    console.error('[amazon-gift-ingest] run failed');
  }
}

/** Pending Amazon links (of one order, or all) with whether a capture for each is already waiting or running. */
async function pendingLinks(orderId?: number) {
  const rows = await prisma.orderMgcpLink.findMany({ where: { status: 'pending', giftCardId: { not: null }, ...(orderId ? { orderId } : {}) }, orderBy: { id: 'asc' }, select: { id: true, orderId: true, linkEnc: true } });
  const out: { id: number; orderId: number; link: string; active: boolean }[] = [];
  for (const r of rows) {
    const link = decryptSetting(r.linkEnc);
    if (!isAmazonEgiftLink(link)) continue;
    const active = !!(await prisma.extensionCommand.findFirst({ where: { type: FETCH_AMAZON_EGIFT, status: { in: ['pending', 'running'] }, payload: { contains: amazonEgiftLinkMarker(r.id) } }, select: { id: true } }));
    out.push({ id: r.id, orderId: r.orderId, link, active });
  }
  return out;
}

async function queuePending(orderId?: number): Promise<number> {
  const rows = await pendingLinks(orderId);
  const active = new Set(rows.filter(r => r.active).map(r => r.id));
  return queueEgiftLinks({
    pending: async () => rows,
    isActive: async (id) => active.has(id),
    queue: async (o, l, link) => { await prisma.extensionCommand.create({ data: amazonEgiftCommand(o, l, link) }); },
  });
}

/** A finished capture (saved or failed) queues any pending Amazon link that has no capture yet. Never throws. */
export async function queueNextAmazonEgift(): Promise<void> {
  try {
    await withKeyedLock('amazon-gift-ingest', () => queuePending());
  } catch { console.error('[amazon-egift] chain failed'); }
}
