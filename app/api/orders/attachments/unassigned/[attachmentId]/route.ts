import { safeServeHeaders, sniffUpload } from '@/lib/uploadSniff';
import { enqueuePhotoOcr, isQueued, photoOcrEnabled } from '@/lib/photoOcrRun';
import { assignFollowUp } from '@/lib/photoOcrPlan';
import { prisma } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { resolveExtensionUserId } from '@/lib/extensionAuth';
import { NextRequest } from 'next/server';
import { readFile, unlink } from 'fs/promises';
import { moveAttachmentToOrder } from '@/lib/unassignedPhotos';
import { linkOrderPhotos } from '@/lib/cardcenterImagesDeps';
import { join } from 'path';
import { makeSnippet, makeThumbnail, rotateThumbnail, unassignedThumbPath } from '@/lib/thumbnail';

const FILES_DIR = '/data/files';
const UNASSIGNED_DIR = join(FILES_DIR, 'unassigned');

// Grid thumbnails: the expensive part of the pipeline (HEIC decode + EXIF
// normalize + resize to 320x320) now runs once at import time and is cached
// as an unrotated thumbnail next to the original (see lib/thumbnail.ts).
// The user's saved rotation is applied fresh on top of that small cached
// JPEG at read time, so it always reflects the current DB value.

async function findUnassigned(attachmentId: number, uid: number) {
  return prisma.orderAttachment.findFirst({ where: { id: attachmentId, orderId: null, userId: uid } });
}

// Preview the photo while triaging it (same shape as the per-order
// attachment GET, just reading from the unassigned/ directory instead of
// an order-numbered one). ?thumb=1 returns a small resized JPEG for grid
// display instead of the full original -- see makeThumbnail() above.
export async function GET(req: NextRequest, { params }: { params: Promise<{ attachmentId: string }> }) {
  const sessionUid = await getSessionUserId();
  const uid = resolveExtensionUserId(req, sessionUid);
  if (uid == null) return Response.json({ error: 'not authenticated' }, { status: 401 });

  const { attachmentId } = await params;
  const attachment = await findUnassigned(parseInt(attachmentId), uid);
  if (!attachment) return new Response('Not found', { status: 404 });

  const wantsThumb = req.nextUrl.searchParams.get('thumb') === '1';

  try {
    const buffer = await readFile(join(UNASSIGNED_DIR, attachment.filename));

    // ?snip=x0,y0,x1,y1 (fractions of the upright photo): a crop around one
    // OCR line, turned the way the user has the photo turned.
    const snip = req.nextUrl.searchParams.get('snip');
    if (snip && attachment.mimeType.startsWith('image/')) {
      const box = snip.split(',').map(Number);
      if (box.length !== 4 || box.some(n => !Number.isFinite(n) || n < 0 || n > 1) || box[2] <= box[0] || box[3] <= box[1]) {
        return Response.json({ error: 'snip must be x0,y0,x1,y1 fractions' }, { status: 400 });
      }
      const img = await makeSnippet(buffer, attachment.mimeType, box as [number, number, number, number], attachment.rotation);
      return new Response(new Uint8Array(img), {
        headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400' },
      });
    }

    if (wantsThumb && attachment.mimeType.startsWith('image/')) {
      try {
        // Cache-first: the expensive decode+resize already ran at import
        // time and is cached as an unrotated thumbnail next to the original.
        // Apply the user's saved rotation on top of that small JPEG (cheap).
        let thumb: Buffer;
        try {
          const cached = await readFile(unassignedThumbPath(attachment.filename));
          thumb = await rotateThumbnail(cached, attachment.rotation);
        } catch {
          // No cached thumbnail (attachment predates the cache, or import-
          // time generation failed) -- regenerate fresh from the original.
          thumb = await makeThumbnail(buffer, attachment.mimeType, attachment.rotation);
        }
        return new Response(new Uint8Array(thumb), {
          headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400' },
        });
      } catch {
        // Fall through to the full image if thumbnailing fails for any
        // reason (e.g. an unusual format) -- a slow load beats a broken one.
      }
    }

    return new Response(buffer, {
      headers: { ...safeServeHeaders(sniffUpload(buffer), attachment.originalName), 'Cache-Control': 'private, max-age=86400' },
    });
  } catch {
    return new Response('File not found', { status: 404 });
  }
}

// Discard a photo without assigning it (blurry shot, duplicate, etc).
export async function DELETE(req: NextRequest, { params }: { params: Promise<{ attachmentId: string }> }) {
  const sessionUid = await getSessionUserId();
  const uid = resolveExtensionUserId(req, sessionUid);
  if (uid == null) return Response.json({ error: 'not authenticated' }, { status: 401 });

  const { attachmentId } = await params;
  const attachment = await findUnassigned(parseInt(attachmentId), uid);
  if (!attachment) return new Response('Not found', { status: 404 });

  try { await unlink(join(UNASSIGNED_DIR, attachment.filename)); } catch { /* already gone */ }
  try { await unlink(unassignedThumbPath(attachment.filename)); } catch { /* already gone */ }
  await prisma.orderAttachment.delete({ where: { id: attachment.id } });
  return Response.json({ ok: true });
}

// Sort this photo onto a real order: moves the file into that order's own
// attachment directory (so it reads identically to a direct per-order
// upload afterward -- GET/DELETE at /api/orders/[id]/attachments/[id]
// construct their path from orderId + filename, so the file has to
// actually live there, not just have its DB row repointed) and clears
// orderId to attach it.
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ attachmentId: string }> }) {
  const sessionUid = await getSessionUserId();
  const uid = resolveExtensionUserId(req, sessionUid);
  if (uid == null) return Response.json({ error: 'not authenticated' }, { status: 401 });

  const { attachmentId } = await params;
  const attachment = await findUnassigned(parseInt(attachmentId), uid);
  if (!attachment) return new Response('Not found', { status: 404 });

  let body: { orderId?: number; rotation?: number; rejectSuggestion?: boolean; manual?: boolean };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: 'invalid json' }, { status: 400 });
  }

  // Rotation-only update (the zoom view's rotate button) -- distinct from
  // the assign-to-order flow below, doesn't touch the file or orderId.
  if (body.rotation !== undefined && body.orderId === undefined) {
    if (![0, 90, 180, 270].includes(body.rotation)) {
      return Response.json({ error: 'rotation must be 0, 90, 180, or 270' }, { status: 400 });
    }
    const updated = await prisma.orderAttachment.update({
      where: { id: attachment.id },
      data: { rotation: body.rotation },
    });
    return Response.json(updated);
  }

  // Review queue: the user says OCR's suggestion is wrong.
  //  - a drafted new order: dropped, and this photo is never drafted again;
  //    it stays unmatched until assigned by hand or a new order matches it.
  //  - an existing order: remembered, and the photo is read and matched
  //    again without it. If nothing else fits it stays unmatched.
  if (body.rejectSuggestion === true && body.orderId === undefined) {
    const ocr = await prisma.photoOcr.findUnique({ where: { attachmentId: attachment.id } });
    if (!ocr) return Response.json({ error: 'no suggestion to reject' }, { status: 400 });
    if (ocr.draft) {
      const updated = await prisma.photoOcr.update({
        where: { attachmentId: attachment.id },
        data: {
          draft: null, draftRejected: true,
          // Quick review: set aside for sorting by hand, not read again.
          ...(body.manual === true ? { manual: true } : {}),
          reason: 'You turned down the new order drafted from this photo',
        },
      });
      return Response.json(updated);
    }
    if (ocr.suggestedOrderId == null) return Response.json({ error: 'no suggestion to reject' }, { status: 400 });
    // Quick review: a rejected photo is set aside for sorting by hand. It is
    // not read again, so it can't come back with another guess.
    if (body.manual === true) {
      const prior = (() => { try { return ocr.rejectedOrderIds ? (JSON.parse(ocr.rejectedOrderIds) as number[]) : []; } catch { return []; } })();
      const updated = await prisma.photoOcr.update({
        where: { attachmentId: attachment.id },
        data: {
          manual: true, rejectedOrderIds: JSON.stringify([...new Set([...prior, ocr.suggestedOrderId])]),
          strength: 'none', suggestedOrderId: null, giftCardId: null, alternatives: '[]',
          reason: 'You rejected the match in quick review; sort this one by hand',
        },
      });
      return Response.json(updated);
    }
    const prior = (() => { try { return ocr.rejectedOrderIds ? (JSON.parse(ocr.rejectedOrderIds) as number[]) : []; } catch { return []; } })();
    const rejectedOrderIds = JSON.stringify([...new Set([...prior, ocr.suggestedOrderId])]);
    const updated = await prisma.photoOcr.update({
      where: { attachmentId: attachment.id },
      data: { rejectedOrderIds, strength: 'none', suggestedOrderId: null, giftCardId: null, alternatives: '[]', reason: 'You said the suggested order was wrong; reading again' },
    });
    if (photoOcrEnabled()) {
      await enqueuePhotoOcr(attachment.id);
      return Response.json({ ...updated, status: 'pending' });
    }
    return Response.json(updated);
  }

  const orderId = body.orderId;
  if (!orderId || !Number.isInteger(orderId)) {
    return Response.json({ error: 'orderId required' }, { status: 400 });
  }

  // Locked orders still take photos: attaching writes only the photo's row,
  // never the order's own fields.
  const order = await prisma.order.findFirst({ where: { id: orderId, userId: uid }, select: { id: true } });
  if (!order) return Response.json({ error: 'order not found' }, { status: 404 });

  // Accepting the OCR suggestion also links the photo to the gift card it matched.
  const ocr = await prisma.photoOcr.findUnique({ where: { attachmentId: attachment.id }, select: { suggestedOrderId: true, giftCardId: true, status: true } });
  const giftCardId = ocr?.suggestedOrderId === orderId ? ocr.giftCardId : null;
  const updated = await moveAttachmentToOrder(attachment, orderId, giftCardId);
  // Link it to this order's cards whose codes it shows. A photo not read yet
  // is read now; one still waiting in the queue is read on the order when its
  // turn comes. One being read right now, or never queued (uploaded with OCR
  // off), is queued again so it is read on the order.
  if (attachment.mimeType.startsWith('image/')) {
    try {
      const next = assignFollowUp(ocr?.status, isQueued(attachment.id), photoOcrEnabled());
      if (next === 'link') await linkOrderPhotos(orderId);
      else if (next === 'enqueue') await enqueuePhotoOcr(attachment.id);
    } catch (e) { console.warn(`[photo-links] attachment ${attachment.id}: ${String(e).slice(0, 200)}`); }
  }
  return Response.json(updated);
}
