import { writeFile, mkdir } from 'fs/promises';
import { randomUUID } from 'crypto';
import { prisma } from '@/lib/db';
import { canonicalGiftBrand } from '@/lib/giftBrand';
import { dropReconciled } from '@/lib/ccReconciledDb';
import type { CaptureDeps } from '@/lib/mgcpCaptureApi';

const FILES_DIR = '/data/files';

/** Stores bytes under the order's folder and returns the stored name. */
export async function saveOrderFile(orderId: number, bytes: Uint8Array, ext: string): Promise<string> {
  const filename = `${randomUUID()}${ext}`;
  if (!Number.isInteger(orderId) || orderId <= 0) throw new Error('bad order id');
  const dir = `${FILES_DIR}/${orderId}`;
  await mkdir(dir, { recursive: true });
  await writeFile(`${dir}/${filename}`, bytes);
  return filename;
}

/** One atomic write: gift card (filled in, or created) + attachments + link marked captured. Shared by /api/extension/mgcp and the amazonEgift plan result. */
export const commitMgcpCapture: CaptureDeps['commitCapture'] = async (a) => {
  const id = await prisma.$transaction(async (tx) => {
    // A pending card (Amazon eGift) keeps the brand and face value from the email; only the code is filled in, and codeSource null releases its CardCenter hold.
    const card = a.giftCardId != null
      ? await tx.giftCard.update({ where: { id: a.giftCardId }, data: { cardNumber: a.cardNumber, pin: a.pin, codeSource: null } })
      : await tx.giftCard.create({
        data: { orderId: a.orderId, merchant: canonicalGiftBrand(a.merchant), value: a.value, cardNumber: a.cardNumber, pin: a.pin },
      });
    for (const f of a.files) {
      await tx.orderAttachment.create({
        data: { orderId: a.orderId, giftCardId: card.id, filename: f.filename, originalName: f.originalName, mimeType: f.mimeType },
      });
    }
    await tx.orderMgcpLink.update({ where: { id: a.linkId }, data: { status: 'captured', giftCardId: card.id } });
    return card.id;
  });
  // A new card may match a CardCenter payment the sync skipped as reconciled.
  const owner = await prisma.order.findUnique({ where: { id: a.orderId }, select: { userId: true } });
  await dropReconciled(owner?.userId);
  return id;
};
