import { reportRouteFailure } from '@/lib/escalationFailures';
import { NextRequest } from 'next/server';
import { writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { resolveExtensionUserId } from '@/lib/extensionAuth';
import { bundleReturnLabelPdf } from '@/lib/returnLabelBundle';
import { validateReturnLabelBody, amazonLabelSourceKey, amazonLabelOriginalName } from '@/lib/amazonReturnLabel';
import { labelSkipReason, sha256 } from '@/lib/walmartLabelPdf';

export const dynamic = 'force-dynamic';

const FILES_DIR = '/data/files';

// The extension posts the images of an Amazon return label it opened. They become ONE PDF on the order.
// Neither the images nor the ids are logged.
export async function POST(req: NextRequest) {
  try {
    const userId = resolveExtensionUserId(req, await getSessionUserId());
    if (userId == null) return Response.json({ error: 'unauthorized' }, { status: 401 });
    const check = validateReturnLabelBody(await req.json().catch(() => null));
    if (!check.ok) return Response.json({ error: check.error }, { status: 400 });
    const { orderId, rmaId, returnTracking, parts } = check.value;

    const order = await prisma.order.findFirst({
      where: { id: orderId, userId },
      select: { id: true, userId: true, orderNumber: true },
    });
    if (!order) return Response.json({ error: 'order not found' }, { status: 404 });

    const sourceKey = amazonLabelSourceKey(rmaId);
    const existing = () => prisma.orderAttachment.findMany({
      where: { orderId: order.id, OR: [{ sourceKey }, { contentSha256: { not: null } }] },
      select: { sourceKey: true, contentSha256: true },
    });
    if (labelSkipReason(await existing(), sourceKey)) return Response.json({ ok: true, saved: false, reason: 'exists' });

    let pdf: Buffer;
    try {
      pdf = await bundleReturnLabelPdf(parts);
    } catch (e) {
      // The bundler's own refusals (no label, not an image); validation already caught those, so this is a bad image.
      return Response.json({ error: String(e instanceof Error ? e.message : e).slice(0, 120) }, { status: 400 });
    }
    const contentSha256 = sha256(pdf);
    if (labelSkipReason(await existing(), sourceKey, contentSha256)) return Response.json({ ok: true, saved: false, reason: 'exists' });

    const filename = `${randomUUID()}.pdf`;
    const orderDir = join(FILES_DIR, String(order.id));
    await mkdir(orderDir, { recursive: true });
    await writeFile(join(orderDir, filename), pdf);
    const attachment = await prisma.orderAttachment.create({
      data: {
        orderId: order.id, userId: order.userId, filename, originalName: amazonLabelOriginalName(order.orderNumber),
        mimeType: 'application/pdf', contentSha256, sourceKey,
      },
      select: { id: true },
    });

    // Never overwrite: only the order's one return row that has no tracking yet.
    if (returnTracking) {
      const open = await prisma.orderReturn.findMany({ where: { orderId: order.id, returnTracking: null }, select: { id: true } });
      if (open.length === 1) {
        await prisma.orderReturn.updateMany({ where: { id: open[0].id, returnTracking: null }, data: { returnTracking } });
      }
    }
    return Response.json({ ok: true, saved: true, attachmentId: attachment.id });
  } catch (e) {
    reportRouteFailure('app/api/extension/return-label/route.ts', e);
    console.error('[return-label] failed:', String(e).slice(0, 200));
    return Response.json({ error: 'failed' }, { status: 500 });
  }
}
