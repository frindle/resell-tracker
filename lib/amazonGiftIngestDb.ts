import { prisma } from '@/lib/db';
import { encryptSetting } from '@/lib/secrets';
import { hashMgcpLink } from '@/lib/mgcpLinkApi';
import { withKeyedLock } from '@/lib/keyedLock';
import { planCardCenterSale } from '@/lib/cardCenterDefaultDb';
import { canonicalGiftBrand } from '@/lib/giftBrand';
import { AWAITING_CODE_SOURCE } from '@/lib/giftCardReview';
import { decryptSetting } from '@/lib/secrets';
import { amazonEgiftCommand, amazonEgiftPayloadPrefix, FETCH_AMAZON_EGIFT } from '@/lib/amazonEgift';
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
  hasPendingScrape: async (orderId) =>
    !!(await prisma.extensionCommand.findFirst({
      where: { type: FETCH_AMAZON_EGIFT, payload: { startsWith: amazonEgiftPayloadPrefix(orderId) }, status: { in: ['pending', 'running'] } }, select: { id: true },
    })),
  // One command per order: the first link still waiting. The plan reads it; a later link is queued by the next import run.
  queueScrape: async (orderId) => {
    const link = await prisma.orderMgcpLink.findFirst({ where: { orderId, status: 'pending', giftCardId: { not: null } }, orderBy: { id: 'asc' }, select: { id: true, linkEnc: true } });
    if (!link) return;
    await prisma.extensionCommand.create({ data: amazonEgiftCommand(orderId, link.id, decryptSetting(link.linkEnc)) });
  },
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
