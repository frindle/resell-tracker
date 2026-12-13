import { prisma } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { requireOrderUnlocked } from '@/lib/orderLock';
import { NextRequest } from 'next/server';
import { writeFile, mkdir, unlink } from 'fs/promises';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { sniffUpload, uploadProblem } from '@/lib/uploadSniff';
import { sha256Hex } from '@/lib/unassignedPhotos';
import { enqueuePhotoOcr, photoOcrEnabled } from '@/lib/photoOcrRun';
import { orderCardDefaults } from '@/lib/giftCardDefaults';
import { normalizeCode } from '@/lib/giftCardOcrVerify';
import { storedSuggestion } from '@/lib/photoReadState';
import { codeShapeFit, codeShapes } from '@/lib/giftCardOcrApply';

const FILES_DIR = '/data/files';

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const userId = await getSessionUserId();
  const { id } = await params;
  const orderId = parseInt(id);
  // Photos can be added to a locked order (removing them still needs it unlocked).

  const order = await prisma.order.findFirst({
    where: { id: orderId, ...(userId ? { userId } : { userId: null }) },
    select: { id: true },
  });
  if (!order) return new Response('Not found', { status: 404 });

  const formData = await req.formData();
  const file = formData.get('file') as File | null;
  if (!file) return new Response('No file', { status: 400 });

  const buffer = Buffer.from(await file.arrayBuffer());
  const bad = uploadProblem(buffer);
  if (bad) return new Response(bad, { status: 400 });
  const type = sniffUpload(buffer)!;
  // The same photo dropped on this order twice is kept once.
  const contentSha256 = sha256Hex(buffer);
  const same = await prisma.orderAttachment.findFirst({ where: { orderId, contentSha256 } });
  if (same) return Response.json({ ...same, duplicate: true });

  const filename = `${randomUUID()}${type.ext}`;
  const orderDir = join(FILES_DIR, String(orderId));
  await mkdir(orderDir, { recursive: true });
  await writeFile(join(orderDir, filename), buffer);

  const attachment = await prisma.orderAttachment.create({
    data: { orderId, userId: userId ?? null, contentSha256, filename, originalName: file.name, mimeType: type.mime },
  });
  // Read it and link it to the order's gift cards whose codes it shows.
  // With photo reading off nothing is queued, so the photo doesn't sit at "reading…".
  if (type.mime.startsWith('image/') && photoOcrEnabled()) await enqueuePhotoOcr(attachment.id);

  return Response.json(attachment);
}

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const userId = await getSessionUserId();
  const { id } = await params;
  const orderId = parseInt(id);

  const order = await prisma.order.findFirst({
    where: { id: orderId, ...(userId ? { userId } : { userId: null }) },
    select: { id: true, itemDescription: true },
  });
  if (!order) return new Response('Not found', { status: 404 });

  const cards = await prisma.giftCard.findMany({ where: { orderId }, select: { merchant: true, value: true, cardNumber: true, pin: true } });
  const otherCards = userId
    ? await prisma.giftCard.findMany({ where: { orderId: { not: orderId }, order: { userId } }, select: { merchant: true, cardNumber: true } })
    : [];
  const knownBrands = [...new Set(otherCards.map(c => c.merchant).filter((m): m is string => !!m))];
  const shapes = codeShapes([...otherCards, ...cards]);
  const fits = (code: string, brand: string) => codeShapeFit(code, [brand], shapes);
  const defaults = orderCardDefaults(order.itemDescription, cards, knownBrands);
  const entered = new Set(cards.flatMap(c => [normalizeCode(c.cardNumber), normalizeCode(c.pin)]).filter(Boolean));
  const parse = (j: string | null): string[] => { try { const v = JSON.parse(j ?? '[]'); return Array.isArray(v) ? v.map(String) : []; } catch { return []; } };

  const attachments = await prisma.orderAttachment.findMany({
    where: { orderId },
    orderBy: { createdAt: 'asc' },
    include: {
      cardLinks: { select: { giftCardId: true } },
      ccSends: { select: { reservationId: true, filename: true, cards: true, sentAt: true } },
      photoOcr: { select: { status: true, kind: true, strength: true, error: true, texts: true, candidates: true } },
    },
  });
  // Everything here comes from the stored read; no OCR runs on a poll.
  return Response.json(attachments.map(({ photoOcr, ...a }) => ({
    ...a,
    ocrStatus: photoOcr?.status ?? null,
    ocrKind: photoOcr?.kind ?? null,
    ocrStrength: photoOcr?.strength ?? null,
    ocrError: photoOcr?.status === 'error' ? photoOcr.error : null,
    fillSuggestion: photoOcr?.status === 'done'
      ? storedSuggestion(a.id, { texts: parse(photoOcr.texts), candidates: parse(photoOcr.candidates) }, entered, defaults, knownBrands, fits)
      : null,
  })));
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const userId = await getSessionUserId();
  const { id } = await params;
  const orderId = parseInt(id);
  const lockErr = await requireOrderUnlocked(orderId, userId ?? null);
  if (lockErr) return lockErr;
  const { attachmentId } = await req.json() as { attachmentId: number };

  const order = await prisma.order.findFirst({
    where: { id: orderId, ...(userId ? { userId } : { userId: null }) },
    select: { id: true },
  });
  if (!order) return new Response('Not found', { status: 404 });

  const attachment = await prisma.orderAttachment.findFirst({ where: { id: attachmentId, orderId } });
  if (!attachment) return new Response('Not found', { status: 404 });

  try { await unlink(join(FILES_DIR, String(orderId), attachment.filename)); } catch { /* already gone */ }
  await prisma.orderAttachment.delete({ where: { id: attachmentId } });
  return Response.json({ ok: true });
}
