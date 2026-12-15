import { readFile } from 'fs/promises';
import { prisma } from '@/lib/db';
import { readGiftCardImage, isGiftCardOcrEnabled } from '@/lib/giftCardOcr';
import { checkCardAgainstOcr } from '@/lib/giftCardOcrVerify';
import { faceValueFromTexts } from '@/lib/egiftFaceValue';
import { withKeyedLock } from '@/lib/keyedLock';
import { FILES_DIR } from '@/lib/mgcpCaptureDb';

/**
 * A captured card whose value is unset (0) is read by the existing gift-card OCR: the code it reads must match the saved
 * one (CONFIRMED) and the page must show one amount; then the value is set and the CardCenter hold released.
 * Anything else (OCR off, no read, no match, two amounts) leaves the card on hold with value 0 and logs why.
 * Never throws; one read at a time (the OCR service is two CPUs).
 */
export function readFaceValueInBackground(orderId: number, giftCardId: number, image: { filename: string; mimeType: string } | null): void {
  if (!image || !isGiftCardOcrEnabled()) return;
  void withKeyedLock('egift-face-value', async () => {
    try {
      const card = await prisma.giftCard.findUnique({ where: { id: giftCardId }, select: { id: true, value: true, cardNumber: true, pin: true } });
      if (!card || card.value !== 0) return;
      const bytes = await readFile(`${FILES_DIR}/${orderId}/${image.filename}`);
      const ocr = await readGiftCardImage(bytes, { filename: image.filename, contentType: image.mimeType });
      const check = checkCardAgainstOcr({ id: card.id, cardNumber: card.cardNumber, pin: card.pin }, ocr);
      const value = faceValueFromTexts(ocr.texts ?? []);
      if (check.verdict !== 'CONFIRMED' || value == null) {
        console.error(`[egift-face-value] card ${card.id} left unset: code ${check.verdict}, amount ${value == null ? 'not found' : 'found'}`);
        return;
      }
      await prisma.giftCard.updateMany({ where: { id: card.id, value: 0 }, data: { value, codeSource: null } });
    } catch { console.error(`[egift-face-value] card ${giftCardId} read failed`); }
  });
}
