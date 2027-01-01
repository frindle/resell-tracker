import { writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { encryptSetting, decryptSetting } from '@/lib/secrets';
import { hashMgcpLink } from '@/lib/mgcpLinkApi';
import { withKeyedLock } from '@/lib/keyedLock';
import { planCardCenterSale } from '@/lib/cardCenterDefaultDb';
import { canonicalGiftBrand } from '@/lib/giftBrand';
import { AWAITING_CODE_SOURCE } from '@/lib/giftCardReview';
import { loadImportCards } from '@/lib/importCardLoad';
import { queueEgiftLinks } from '@/lib/amazonEgift';
import { cashstarEgiftCommand, cashstarEgiftLinkMarkers, FETCH_CASHSTAR_EGIFT, isCashstarEgiftLink } from '@/lib/cashstarEgift';
import { egiftEmailForOrder } from '@/lib/egiftEmailDb';
import { emailReceiptPdf } from '@/lib/emailReceiptPdf';
import { sha256 } from '@/lib/walmartLabelPdf';
import type { CashstarGiftMail } from '@/lib/cashstarGift';
import { BEST_BUY, cashstarItem, ingestCashstarGifts, type CashstarGiftDeps } from '@/lib/cashstarGiftIngest';

// prisma wiring for lib/cashstarGiftIngest.ts. Safe on every run: an order exists once, a link is stored once.
// Receipt mail outlives the order: a deleted order's number is in BfmrSkip (both delete routes write it), so it does not come back on the next sync.

const FILES_DIR = '/data/files';

const deps: CashstarGiftDeps = {
  orderExists: async (userId, orderNumber) =>
    !!(await prisma.order.findFirst({ where: { userId, platform: BEST_BUY, orderNumber }, select: { id: true } }))
    || !!(await prisma.bfmrSkip.findUnique({ where: { orderNumber }, select: { id: true } })),
  createOrder: async (userId, o) => {
    // The paying card by its last 4, as the importer does (a last 4 shared by two cards picks none).
    const { picker } = await loadImportCards(prisma, userId);
    const row = { paymentLast4: o.last4, orderDate: o.at.toISOString(), cost: o.paid, shippingCost: 0 };
    const cardId = picker.resolveCardId(row);
    await prisma.order.create({
      data: {
        userId, platform: BEST_BUY, orderNumber: o.orderNumber, orderDate: o.at, orderedAt: o.at,
        itemDescription: cashstarItem(o.face), cost: o.paid, shippingCost: 0,
        cardId, cashbackAmount: picker.cashbackFor(row, cardId), skipAddressBlock: true,
      },
    });
  },
  linkStored: async (link) => !!(await prisma.orderMgcpLink.findFirst({ where: { linkHash: hashMgcpLink(link) }, select: { id: true } })),
  candidates: async (userId, q) => {
    const rows = await prisma.order.findMany({
      where: {
        userId, platform: BEST_BUY, cost: q.paid, itemDescription: { contains: cashstarItem(q.face) },
        orderedAt: { gte: q.from, lte: q.to }, mgcpLinks: { none: {} },
      },
      select: { id: true, orderedAt: true },
    });
    return rows.flatMap(r => (r.orderedAt ? [{ id: r.id, orderedAt: r.orderedAt }] : []));
  },
  storeCard: async (orderId, face, link) => {
    // The card exists from now on, with its brand and face value; the extension fills in number and PIN.
    await planCardCenterSale(orderId);
    await prisma.$transaction(async (tx) => {
      const card = await tx.giftCard.create({ data: { orderId, merchant: canonicalGiftBrand(BEST_BUY), value: face, cardNumber: '', codeSource: AWAITING_CODE_SOURCE } });
      await tx.orderMgcpLink.create({ data: { orderId, linkEnc: encryptSetting(link), linkHash: hashMgcpLink(link), giftCardId: card.id } });
    });
  },
  saveEmail: async (userId, link, email) => {
    const row = await prisma.orderMgcpLink.findFirst({ where: { linkHash: hashMgcpLink(link), order: { userId, egiftEmail: null } }, select: { orderId: true } });
    if (row) await prisma.orderEgiftEmail.upsert({ where: { orderId: row.orderId }, create: { orderId: row.orderId, emailEnc: encryptSetting(email) }, update: {} });
  },
  saveReceipt: async (userId, orderNumber, loadRaw) => {
    // The real row, not orderExists: an order the user deleted stays deleted and gets no file.
    const order = await prisma.order.findFirst({ where: { userId, platform: BEST_BUY, orderNumber }, select: { id: true, orderDate: true } });
    if (!order) return false;
    const sourceKey = `cashstar-receipt:${orderNumber}`;
    if (await prisma.orderAttachment.findFirst({ where: { orderId: order.id, sourceKey }, select: { id: true } })) return false;
    const raw = await loadRaw();
    const pdf = raw && await emailReceiptPdf(raw);
    if (!pdf) return false;
    const filename = `${randomUUID()}.pdf`;
    const dir = join(FILES_DIR, String(order.id));
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, filename), pdf);
    // receipt: true keeps it out of what is sent to CardCenter.
    await prisma.orderAttachment.create({
      data: {
        orderId: order.id, userId, filename, originalName: `Best Buy receipt ${order.orderDate.toISOString().slice(0, 10)}.pdf`,
        mimeType: 'application/pdf', contentSha256: sha256(pdf), sourceKey, receipt: true,
      },
    });
    return true;
  },
};

/**
 * Handles every CashStar eGift email in a fetched batch, then queues one capture per new pending link. Never throws; logs counts only.
 * `owner` is the user the email belongs to (the sync route's routeEmail rule); with `userId` only that user's mail is acted on.
 */
export async function ingestCashstarGiftEmails<E extends { cashstarGift?: CashstarGiftMail }>(
  emails: readonly E[],
  owner: (email: E) => number | null,
  opts: { userId?: number | null; loadRaw?: (email: E) => Promise<Buffer | null> } = {},
): Promise<void> {
  const items = emails.flatMap(e => (e.cashstarGift && e.cashstarGift.kind !== 'other' ? [{ mail: e.cashstarGift, owner: owner(e), ...(opts.loadRaw ? { loadRaw: () => opts.loadRaw!(e) } : {}) }] : []));
  if (!items.length) return;
  try {
    const c = await withKeyedLock('cashstar-gift-ingest', async () => {
      const counts = await ingestCashstarGifts(items, deps, { userId: opts.userId });
      return { ...counts, queued: await queuePending() };
    });
    console.log(`[cashstar-gift-ingest] ${Object.entries(c).map(([k, v]) => `${k}=${v}`).join(' ')}`);
  } catch {
    console.error('[cashstar-gift-ingest] run failed');
  }
}

/** Queues a capture for each pending CashStar link that never had one (any status): a failed read waits for a person's Retry, because the page's bot check needs one and a re-queue every sync would pop the window again and again. */
async function queuePending(): Promise<number> {
  const rows = await prisma.orderMgcpLink.findMany({ where: { status: 'pending', giftCardId: { not: null } }, orderBy: { id: 'asc' }, select: { id: true, orderId: true, linkEnc: true } });
  const links = rows.flatMap(r => { const link = decryptSetting(r.linkEnc); return isCashstarEgiftLink(link) ? [{ id: r.id, orderId: r.orderId, link }] : []; });
  return queueEgiftLinks({
    pending: async () => links,
    isActive: async (id) => !!(await prisma.extensionCommand.findFirst({
      where: { type: FETCH_CASHSTAR_EGIFT, OR: cashstarEgiftLinkMarkers(id).map(m => ({ payload: { contains: m } })) }, select: { id: true },
    })),
    queue: async (o, l, link) => { await prisma.extensionCommand.create({ data: cashstarEgiftCommand(o, l, link, await egiftEmailForOrder(o)) }); },
  });
}
