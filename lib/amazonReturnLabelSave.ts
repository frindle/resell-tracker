import { writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { bundleReturnLabelPdf, qrForStorage } from '@/lib/returnLabelBundle';
import {
  validateReturnLabelBody, amazonLabelSourceKey, amazonLabelOriginalName, amazonQrSourceKey, amazonQrPdfOriginalName, amazonQrImageOriginalName,
} from '@/lib/amazonReturnLabel';
import { labelSkipReason, sha256 } from '@/lib/walmartLabelPdf';

const FILES_DIR = '/data/files';

export type SaveAnswer = { status: number; json: Record<string, unknown> };

// Saves an Amazon return label the extension read off the return page: a printed label becomes ONE PDF on the
// order; a QR drop-off becomes the page PDF plus the QR image. Shared by POST /api/extension/return-label (the
// built-in runner) and the plan-result handler for the amazonReturnLabel plan. Neither the images nor the ids are logged.
export async function saveAmazonReturnLabel(userId: number, body: unknown): Promise<SaveAnswer> {
  const check = validateReturnLabelBody(body);
  if (!check.ok) return { status: 400, json: { error: check.error } };
  const { orderId, rmaId, returnTracking, parts, kind, qr, page } = check.value;

  const order = await prisma.order.findFirst({
    where: { id: orderId, userId },
    select: { id: true, userId: true, orderNumber: true },
  });
  if (!order) return { status: 404, json: { error: 'order not found' } };

  const sourceKey = amazonLabelSourceKey(rmaId);
  const existing = (key: string) => prisma.orderAttachment.findMany({
    where: { orderId: order.id, OR: [{ sourceKey: key }, { contentSha256: { not: null } }] },
    select: { sourceKey: true, contentSha256: true },
  });
  const save = async (bytes: Buffer, mimeType: string, ext: string, originalName: string, key: string, contentSha256: string) => {
    const filename = `${randomUUID()}.${ext}`;
    const orderDir = join(FILES_DIR, String(order.id));
    await mkdir(orderDir, { recursive: true });
    await writeFile(join(orderDir, filename), bytes);
    return prisma.orderAttachment.create({
      data: { orderId: order.id, userId: order.userId, filename, originalName, mimeType, contentSha256, sourceKey: key },
      select: { id: true },
    });
  };

  let saved = false;
  let attachmentId: number | undefined;
  let qrAttachmentId: number | undefined;
  let pageSkipped = false;

  if (kind === 'qr') {
    // A store drop-off: the printed page and the QR image (either can be missing, not both), each deduped on its own key.
    const qrKey = amazonQrSourceKey(rmaId);
    if (page) {
      if (labelSkipReason(await existing(sourceKey), sourceKey)) pageSkipped = true;
      else {
        const sha = sha256(page);
        if (labelSkipReason(await existing(sourceKey), sourceKey, sha)) pageSkipped = true;
        else { attachmentId = (await save(page, 'application/pdf', 'pdf', amazonQrPdfOriginalName(order.orderNumber), sourceKey, sha)).id; saved = true; }
      }
    }
    if (qr) {
      let img: Awaited<ReturnType<typeof qrForStorage>>;
      try {
        img = await qrForStorage(qr);
      } catch (e) {
        return { status: 400, json: { error: String(e instanceof Error ? e.message : e).slice(0, 120) } };
      }
      const qrSha = sha256(img.bytes);
      if (!labelSkipReason(await existing(qrKey), qrKey, qrSha)) {
        qrAttachmentId = (await save(img.bytes, img.mime, img.ext, amazonQrImageOriginalName(order.orderNumber, img.ext), qrKey, qrSha)).id;
        saved = true;
      }
    }
    if (!saved) return { status: 200, json: { ok: true, saved: false, reason: 'exists' } };
  } else {
    if (labelSkipReason(await existing(sourceKey), sourceKey)) return { status: 200, json: { ok: true, saved: false, reason: 'exists' } };
    let pdf: Buffer;
    try {
      pdf = await bundleReturnLabelPdf(parts);
    } catch (e) {
      // The bundler's own refusals (no label, not an image); validation already caught those, so this is a bad image.
      return { status: 400, json: { error: String(e instanceof Error ? e.message : e).slice(0, 120) } };
    }
    const contentSha256 = sha256(pdf);
    if (labelSkipReason(await existing(sourceKey), sourceKey, contentSha256)) return { status: 200, json: { ok: true, saved: false, reason: 'exists' } };
    attachmentId = (await save(pdf, 'application/pdf', 'pdf', amazonLabelOriginalName(order.orderNumber), sourceKey, contentSha256)).id;
    saved = true;
  }

  // Never overwrite: only the order's one return row that has no tracking yet.
  if (returnTracking) {
    const open = await prisma.orderReturn.findMany({ where: { orderId: order.id, returnTracking: null, status: { not: 'cancelled' } }, select: { id: true } });
    if (open.length === 1) {
      await prisma.orderReturn.updateMany({ where: { id: open[0].id, returnTracking: null }, data: { returnTracking } });
    }
  }
  return { status: 200, json: {
    ok: true, saved, ...(attachmentId != null ? { attachmentId } : {}), ...(qrAttachmentId != null ? { qrAttachmentId } : {}),
    ...(pageSkipped ? { reason: 'page exists' } : {}),
  } };
}
