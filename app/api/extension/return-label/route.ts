import { reportRouteFailure } from '@/lib/escalationFailures';
import { NextRequest } from 'next/server';
import { writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { resolveExtensionUserId } from '@/lib/extensionAuth';
import { bundleReturnLabelPdf, qrForStorage } from '@/lib/returnLabelBundle';
import {
  validateReturnLabelBody, amazonLabelSourceKey, amazonLabelOriginalName, amazonQrSourceKey, amazonQrPdfOriginalName, amazonQrImageOriginalName,
} from '@/lib/amazonReturnLabel';
import { labelSkipReason, sha256 } from '@/lib/walmartLabelPdf';

export const dynamic = 'force-dynamic';

const FILES_DIR = '/data/files';

// The extension posts the images of an Amazon return label it opened. A printed label becomes ONE PDF on the order; a QR drop-off becomes the page PDF plus the QR image.
// Neither the images nor the ids are logged.
export async function POST(req: NextRequest) {
  try {
    const userId = resolveExtensionUserId(req, await getSessionUserId());
    if (userId == null) return Response.json({ error: 'unauthorized' }, { status: 401 });
    const check = validateReturnLabelBody(await req.json().catch(() => null));
    if (!check.ok) return Response.json({ error: check.error }, { status: 400 });
    const { orderId, rmaId, returnTracking, parts, kind, qr, page } = check.value;

    const order = await prisma.order.findFirst({
      where: { id: orderId, userId },
      select: { id: true, userId: true, orderNumber: true },
    });
    if (!order) return Response.json({ error: 'order not found' }, { status: 404 });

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

    if (kind === 'qr' && qr) {
      // A store drop-off: the printed page (when the browser could make one) and the QR image, each deduped on its own key.
      const qrKey = amazonQrSourceKey(rmaId);
      if (page) {
        if (labelSkipReason(await existing(sourceKey), sourceKey)) pageSkipped = true;
        else {
          const sha = sha256(page);
          if (labelSkipReason(await existing(sourceKey), sourceKey, sha)) pageSkipped = true;
          else { attachmentId = (await save(page, 'application/pdf', 'pdf', amazonQrPdfOriginalName(order.orderNumber), sourceKey, sha)).id; saved = true; }
        }
      }
      let img: Awaited<ReturnType<typeof qrForStorage>>;
      try {
        img = await qrForStorage(qr);
      } catch (e) {
        return Response.json({ error: String(e instanceof Error ? e.message : e).slice(0, 120) }, { status: 400 });
      }
      const qrSha = sha256(img.bytes);
      if (!labelSkipReason(await existing(qrKey), qrKey, qrSha)) {
        qrAttachmentId = (await save(img.bytes, img.mime, img.ext, amazonQrImageOriginalName(order.orderNumber, img.ext), qrKey, qrSha)).id;
        saved = true;
      }
      if (!saved) return Response.json({ ok: true, saved: false, reason: 'exists' });
    } else {
      if (labelSkipReason(await existing(sourceKey), sourceKey)) return Response.json({ ok: true, saved: false, reason: 'exists' });
      let pdf: Buffer;
      try {
        pdf = await bundleReturnLabelPdf(parts);
      } catch (e) {
        // The bundler's own refusals (no label, not an image); validation already caught those, so this is a bad image.
        return Response.json({ error: String(e instanceof Error ? e.message : e).slice(0, 120) }, { status: 400 });
      }
      const contentSha256 = sha256(pdf);
      if (labelSkipReason(await existing(sourceKey), sourceKey, contentSha256)) return Response.json({ ok: true, saved: false, reason: 'exists' });
      attachmentId = (await save(pdf, 'application/pdf', 'pdf', amazonLabelOriginalName(order.orderNumber), sourceKey, contentSha256)).id;
      saved = true;
    }

    // Never overwrite: only the order's one return row that has no tracking yet.
    if (returnTracking) {
      const open = await prisma.orderReturn.findMany({ where: { orderId: order.id, returnTracking: null }, select: { id: true } });
      if (open.length === 1) {
        await prisma.orderReturn.updateMany({ where: { id: open[0].id, returnTracking: null }, data: { returnTracking } });
      }
    }
    return Response.json({
      ok: true, saved, ...(attachmentId != null ? { attachmentId } : {}), ...(qrAttachmentId != null ? { qrAttachmentId } : {}),
      ...(pageSkipped ? { reason: 'page exists' } : {}),
    });
  } catch (e) {
    reportRouteFailure('app/api/extension/return-label/route.ts', e);
    console.error('[return-label] failed:', String(e).slice(0, 200));
    return Response.json({ error: 'failed' }, { status: 500 });
  }
}
