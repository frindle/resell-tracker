import { planCardCenterSale } from '@/lib/cardCenterDefaultDb';
import { dropReconciled } from '@/lib/ccReconciledDb';
import { prisma } from '@/lib/db';
import { normalizeCardNumber, reviewFill, type EgiftCardData, type EgiftImage } from '@/lib/egiftScrape';
import { withKeyedLock } from '@/lib/keyedLock';
import { scheduleBooksReconcile } from '@/lib/books/service';
import { canonicalGiftBrand } from '@/lib/giftBrand';
import { REVIEW_CODE_SOURCE } from '@/lib/giftCardReview';
import { writeFile, mkdir } from 'fs/promises';
import { join } from 'path';
import { randomUUID } from 'crypto';

const FILES_DIR = '/data/files';

/**
 * Stores one read eGift card as an ordinary gift card on the order. The one save both POST /api/extension/egift (the
 * built-in scrape) and the costcoEgiftCards plan result use. A card whose merchant/value could not be read is held for
 * review (lib/giftCardReview.ts). A code already on the order is not added twice, so re-running a scrape is safe: it
 * only fills in a card held for review and adds a missing photo.
 */
export async function saveEgiftCard(userId: number, orderId: number, card: EgiftCardData, image: EgiftImage | null): Promise<{ status: number; json: Record<string, unknown> }> {
  const order = await prisma.order.findFirst({ where: { id: orderId, userId }, select: { id: true, locked: true } });
  if (!order) return { status: 404, json: { error: 'Not found' } };
  if (order.locked) return { status: 409, json: { error: 'Order is locked' } };
  // One writer per order, so a retry racing the first request cannot add the card twice.
  // Compared without spaces/dashes: stored cards may have been typed either way.
  const result = await withKeyedLock(`egift-card:${orderId}`, async () => {
    const wanted = normalizeCardNumber(card.cardNumber);
    const cards = await prisma.giftCard.findMany({ where: { orderId }, select: { id: true, cardNumber: true, codeSource: true } });
    const existing = cards.find(c => normalizeCardNumber(c.cardNumber) === wanted);
    // The card's image rides along (one per card); a rerun adds it to a card saved without one.
    const saveImage = async (giftCardId: number) => {
      if (!image || (await prisma.orderAttachment.count({ where: { orderId, giftCardId } }))) return;
      const filename = `${randomUUID()}${image.ext}`;
      // A numeric order id and a generated file name: no path part comes from the page.
      const dir = join(FILES_DIR, String(orderId)); // nosemgrep
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, filename), image.bytes); // nosemgrep
      await prisma.orderAttachment.create({ data: { orderId, giftCardId, filename, originalName: `egift-card${image.ext}`, mimeType: image.mimeType } });
    };
    if (existing) {
      // A rerun fills in a card the first run held for review, and adds a missing photo.
      const fill = reviewFill(existing, card);
      if (fill) {
        await prisma.giftCard.update({ where: { id: existing.id }, data: { ...fill, merchant: canonicalGiftBrand(fill.merchant) } });
        await dropReconciled(userId);
      }
      await saveImage(existing.id).catch(() => undefined);
      return { duplicateId: existing.id, created: null, filled: !!fill };
    }
    const row = await prisma.giftCard.create({
      data: { orderId, merchant: canonicalGiftBrand(card.merchant), value: card.value, cardNumber: card.cardNumber, pin: card.pin, codeSource: card.codeSource },
    });
    await planCardCenterSale(orderId);
    await dropReconciled(userId);
    await saveImage(row.id).catch(() => undefined); // the code is saved either way
    return { duplicateId: null, created: row, filled: false };
  });
  if (result.created === null) {
    if (result.filled) scheduleBooksReconcile(userId);
    return { status: 200, json: { saved: false, duplicate: true, id: result.duplicateId, filled: result.filled } };
  }
  scheduleBooksReconcile(userId);
  return { status: 200, json: { saved: true, duplicate: false, id: result.created.id, needsReview: card.codeSource === REVIEW_CODE_SOURCE } };
}
