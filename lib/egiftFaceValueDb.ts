import { readFile, mkdtemp, rm, writeFile } from 'fs/promises';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { tmpdir } from 'os';
import { join } from 'path';
import { prisma } from '@/lib/db';
import { readGiftCardImage, isGiftCardOcrEnabled } from '@/lib/giftCardOcr';
import { checkCardAgainstOcr } from '@/lib/giftCardOcrVerify';
import { faceValueFromTexts, releaseValue } from '@/lib/egiftFaceValue';
import { AWAITING_CODE_SOURCE } from '@/lib/giftCardReview';
import { withKeyedLock } from '@/lib/keyedLock';
import { FILES_DIR } from '@/lib/mgcpCaptureDb';

/** The OCR service reads images only, so a PDF page is rendered to a PNG (first page, poppler's pdftoppm) first. */
async function pdfFirstPagePng(pdf: Buffer): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'egift-'));
  try {
    await writeFile(join(dir, 'in.pdf'), pdf);
    await promisify(execFile)('pdftoppm', ['-png', '-r', '200', '-f', '1', '-l', '1', '-singlefile', join(dir, 'in.pdf'), join(dir, 'out')], { timeout: 60_000 });
    return await readFile(join(dir, 'out.png'));
  } finally { await rm(dir, { recursive: true, force: true }); }
}

/**
 * A captured card whose value is unset (0), or that is still held awaiting its code, is read by the existing gift-card OCR: the code it reads must match the saved
 * one (CONFIRMED) and the page must show one amount; then the value is set and the CardCenter hold released.
 * Anything else (OCR off, no read, no match, two amounts) leaves the card on hold with value 0 and logs why.
 * Never throws; one read at a time (the OCR service is two CPUs).
 */
export function readFaceValueInBackground(orderId: number, giftCardId: number, image: { filename: string; mimeType: string } | null): void {
  if (!image || !isGiftCardOcrEnabled()) return;
  void withKeyedLock('egift-face-value', async () => {
    try {
      const card = await prisma.giftCard.findUnique({ where: { id: giftCardId }, select: { id: true, value: true, cardNumber: true, pin: true, codeSource: true } });
      if (!card || (card.value !== 0 && card.codeSource !== AWAITING_CODE_SOURCE)) return;
      const raw = await readFile(`${FILES_DIR}/${orderId}/${image.filename}`);
      const pdf = image.mimeType === 'application/pdf';
      const bytes = pdf ? await pdfFirstPagePng(raw) : raw;
      const ocr = await readGiftCardImage(bytes, pdf ? { filename: 'page.png', contentType: 'image/png' } : { filename: image.filename, contentType: image.mimeType });
      const check = checkCardAgainstOcr({ id: card.id, cardNumber: card.cardNumber, pin: card.pin }, ocr);
      const value = faceValueFromTexts(ocr.texts ?? []);
      const released = releaseValue(card.value, check.verdict, value);
      if (released == null) {
        console.error(`[egift-face-value] card ${card.id} left held: code ${check.verdict}, amount ${value == null ? 'not found' : value === card.value || card.value === 0 ? 'found' : 'differs'}`);
        return;
      }
      await prisma.giftCard.updateMany({ where: { id: card.id, value: card.value }, data: { value: released, codeSource: null } });
    } catch (e) { console.error(`[egift-face-value] card ${giftCardId} read failed: ${(e as Error)?.name ?? 'error'} ${String((e as Error)?.message ?? '').slice(0, 80).replace(/[A-Za-z0-9]{10,}/g, '<x>')}`); }
  });
}
