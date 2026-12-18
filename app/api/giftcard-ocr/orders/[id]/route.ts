/**
 * OCR every photo on an order and report what it means for that order's cards.
 *
 * This one endpoint feeds both flows, because they are the same read with two
 * different questions asked of it:
 *   A. cards that already have a code  -> `verification` (confirm / flag)
 *   B. codes read that no card has yet -> `suggestions` (assisted entry)
 *
 * DORMANT: 404s unless GIFTCARD_OCR_ENABLED === 'true'. Read-only — this route
 * cannot write, and the write path (apply/) only ever stores values a human
 * submitted.
 */

import { NextRequest } from 'next/server';
import { readFile } from 'fs/promises';
import { join } from 'path';
import { prisma } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import {
  giftCardOcrGate,
  readGiftCardImage,
  rotateRegion,
  type GiftCardOcrResult,
} from '@/lib/giftCardOcr';
import {
  normalizeCode,
  receiptMarkers,
  verifyOrderCards,
  type ExpectedCard,
} from '@/lib/giftCardOcrVerify';
import { codeShapeFit, codeShapes, suggestionStanding, worthShowing } from '@/lib/giftCardOcrApply';
import { orderCardDefaults, suggestionValue } from '@/lib/giftCardDefaults';
import { cardBrand } from '@/lib/cardBrand';

const FILES_DIR = '/data/files';

// Each image costs seconds of CPU across the variant ensemble, and orders with
// a bulk photo dump exist. Cap it and say so rather than letting one request
// occupy the service for minutes.
const MAX_IMAGES = 12;
// Matches the OCR service's most reads at once (OCR_POOL_SIZE 6 / 2 passes). shortcut: a photo waiting
// behind two slow reads can pass its 420 s deadline on a very busy host; give queued reads their own deadline if that bites.
const IN_FLIGHT = 3;

type ImageRead = {
  attachmentId: number;
  originalName: string;
  mimeType: string;
  rotation: number;
  ocr: GiftCardOcrResult;
  receiptMarkers: string[];
  /** Codes read on a photo that looks like a receipt: kept out of the read, offered on request. */
  receiptDropped: GiftCardOcrResult['candidates'];
  error?: string;
};

// One photo's read, used by the full read and the single-photo re-read alike.
// A failed read is an entry with an error, not a thrown error, so one bad
// photo does not lose the others.
async function readImage(
  orderId: number,
  att: { id: number; filename: string; originalName: string; mimeType: string; rotation: number },
): Promise<ImageRead> {
  try {
    const buf = await readFile(join(FILES_DIR, String(orderId), att.filename));
    const ocr = await readGiftCardImage(new Uint8Array(buf), {
      filename: att.originalName,
      contentType: att.mimeType,
    });
    const markers = receiptMarkers(ocr.texts ?? []);
    // Regions come back relative to the OCR-orientation image; the UI shows
    // the photo at the user's chosen rotation, so move them with it.
    const candidates = ocr.candidates.map(c => ({
      ...c,
      region: c.region ? rotateRegion(c.region, att.rotation) : c.region,
    }));
    // A receipt's item, member and payment lines join into code-shaped strings
    // (item number + name, "APPROVED PURCHASE"); none is a code to enter. A card in the
    // same shot is dropped with them, so they are kept aside for "Show them".
    const receipt = markers.length >= 2;
    const rotated: GiftCardOcrResult = { ...ocr, candidates: receipt ? [] : candidates };
    return {
      attachmentId: att.id,
      originalName: att.originalName,
      mimeType: att.mimeType,
      rotation: att.rotation,
      ocr: rotated,
      receiptMarkers: markers,
      receiptDropped: receipt ? candidates : [],
    };
  } catch (e) {
    return {
      attachmentId: att.id,
      originalName: att.originalName,
      mimeType: att.mimeType,
      rotation: att.rotation,
      ocr: {
        ok: true, model_set: 'unknown', long_edge: 0, elapsed_s: 0,
        variants: [], candidates: [], texts: [], consensus: [],
      },
      receiptMarkers: [],
      receiptDropped: [],
      error: String(e),
    };
  }
}

type Attachment = Parameters<typeof readImage>[1];
type Ctx = {
  orderId: number;
  userId: number;
  order: { id: number; orderNumber: string | null; platform: string; itemDescription: string | null };
  cards: Awaited<ReturnType<typeof prisma.giftCard.findMany>>;
  attachments: Attachment[];
  selected: Attachment[];
  single: boolean;
};

// The read itself, shared by the plain JSON response and the streamed one.
async function analyseOrder(
  { orderId, userId, order, cards, attachments, selected, single }: Ctx,
  onProgress?: (p: { done: number; total: number; name: string }) => void,
) {
  // Codes belonging to OTHER orders, so a read can be identified as "this
  // photo is on the wrong record" rather than reported as a typo.
  const otherCards = await prisma.giftCard.findMany({
    where: { orderId: { not: orderId }, order: { userId } },
    select: { id: true, orderId: true, merchant: true, cardNumber: true, pin: true },
  });
  const knownCodes = new Map<string, string>();
  for (const c of otherCards) {
    const owner = `order #${c.orderId} (${c.merchant})`;
    for (const code of [c.cardNumber, c.pin]) {
      const n = normalizeCode(code);
      if (n) knownCodes.set(n, owner);
    }
  }

  // Up to IN_FLIGHT photos at once: the OCR service starts the 2nd and 3rd only while it has idle cores,
  // and holds the rest in its queue. Results stay in photo order.
  const images: ImageRead[] = new Array(selected.length);
  let next = 0, done = 0;
  onProgress?.({ done: 0, total: selected.length, name: selected[0]?.originalName ?? '' });
  await Promise.all(Array.from({ length: Math.min(IN_FLIGHT, selected.length) }, async () => {
    while (next < selected.length) {
      const k = next++;
      images[k] = await readImage(orderId, selected[k]);
      onProgress?.({ done: ++done, total: selected.length, name: selected[k].originalName });
    }
  }));

  // Shapes of the codes saved under each brand, to tell a code from a card
  // serial or barcode number read off the same photo.
  const shapes = codeShapes([...otherCards, ...cards]);
  // With no brand on a read, it must still look like one of this order's own codes
  // (a card's 19-digit serial is not one when every saved code is 16 characters).
  const orderBrands = [...new Set(cards.map(c => c.merchant).filter((m): m is string => !!m))];

  // ---- flow A: cross-check the codes already entered --------------------
  const expected: ExpectedCard[] = cards.map(c => ({
    id: c.id,
    cardNumber: c.cardNumber,
    pin: c.pin,
    label: `${c.merchant} $${c.value}`,
  }));
  const verification = verifyOrderCards(
    expected,
    // Only reads that could be codes: receipt lines and barcode digits are no mismatch.
    images.map(i => ({ id: i.attachmentId, name: i.originalName, error: i.error, ocr: { ...i.ocr,
      candidates: i.ocr.candidates.filter(c => worthShowing(c.pin, codeShapeFit(c.pin, orderBrands, shapes))) } })),
    knownCodes,
    selected.length < attachments.length, // a one-photo re-read, or past MAX_IMAGES
  );

  // ---- flow B: codes read that this order does not already have ---------
  const entered = new Set(
    cards.flatMap(c => [normalizeCode(c.cardNumber), normalizeCode(c.pin)]).filter(Boolean),
  );
  // Brand and face value to start each row with (a person checks them before saving).
  // Brands already on this person's other cards, also read off a photo by name.
  const knownBrands = [...new Set(otherCards.map(c => c.merchant).filter((m): m is string => !!m))];
  const defaults = orderCardDefaults(order.itemDescription, cards, knownBrands);
  // A pin read on two photos is suggested once, from the first.
  const seen = new Set<string>();
  const all = images.flatMap(img => {
    // This image's own lines (with boxes when the read has them), so a brand
    // is never taken from another photo or the order.
    const brandLines = img.ocr.boxes?.length
      ? img.ocr.boxes.map(b => ({ text: b.text, box: b.box }))
      : (img.ocr.texts ?? []).map(text => ({ text }));
    // Every code read on this image, so a brand is not given to all of them.
    const imageCodes = img.ocr.candidates.map(c => c.pin);
    return [...img.ocr.candidates, ...img.receiptDropped]
      .filter(c => !entered.has(c.pin))
      .filter(c => (seen.has(c.pin) ? false : (seen.add(c.pin), true)))
      .flatMap(c => {
        const brand = cardBrand(c.pin, brandLines, knownBrands, imageCodes, (code, b) => codeShapeFit(code, [b], shapes));
        const fit = codeShapeFit(c.pin, brand.brand ? [brand.brand]
          : brand.others.length ? brand.others
          : defaults.merchant ? [defaults.merchant] : orderBrands, shapes);
        // Left out of the list (a person can still show them): a receipt photo's reads, and reads unlike a code.
        const leftOut = img.receiptDropped.includes(c) ? 'receipt' as const : !worthShowing(c.pin, fit) ? 'shape' as const : null;
        return [{
          // Value fields first: they must never overwrite the per-photo brand below.
          ...suggestionValue(img.ocr.texts ?? [], defaults),
          pin: c.pin,
          agreement: c.agreement,
          variants: c.variants,
          region: c.region ?? null,
          attachmentId: img.attachmentId,
          // Both variants read it identically — the strong signal, and the
          // only case the UI pre-selects. Disagreement means the user chooses.
          // A code already saved on another order is flagged and never pre-selected.
          ...suggestionStanding(c.pin, c.agreement, img.ocr.variants.length, knownCodes, fit),
          ...(leftOut ? { strong: false } : {}),  // never pre-ticked
          leftOut,
          merchant: brand.brand,
          merchantFrom: brand.from,
          otherBrands: brand.others,
        }];
      });
  });
  const suggestions = all.filter(s => !s.leftOut);
  const leftOut = all.filter(s => s.leftOut);

  return {
    order: {
      id: order.id,
      orderNumber: order.orderNumber,
      platform: order.platform,
      // Only a hint now: each suggestion carries the brand read off its own photo.
      // The gift-card BRAND, which is not the order's platform (an Amazon
      // order carries DoorDash cards): a brand already on this order's cards,
      // else the one brand a gift card item description names ("$50
      // DoorDash GC"), else blank rather than a plausible-looking guess.
      defaultMerchant: defaults.merchant,
      merchantFrom: defaults.merchantFrom,
    },
    cards: cards.map(c => ({
      id: c.id, merchant: c.merchant, value: c.value,
      cardNumber: c.cardNumber, pin: c.pin,
    })),
    images: images.map(i => ({
      attachmentId: i.attachmentId,
      originalName: i.originalName,
      mimeType: i.mimeType,
      rotation: i.rotation,
      candidates: i.ocr.candidates,
      variants: i.ocr.variants.map(v => ({
        variant: v.variant, candidates: v.candidates, n_boxes: v.n_boxes, elapsed_s: v.elapsed_s,
      })),
      receiptMarkers: i.receiptMarkers,
      // Two independent markers, matching looksLikeReceipt() — one is too
      // easy to hit on a real card.
      looksLikeReceipt: i.receiptMarkers.length >= 2,
      error: i.error,
    })),
    verification,
    suggestions,
    // Reads left out of the list (receipt photos, shapes unlike a code), shown on request.
    leftOut,
    truncated: !single && attachments.length > selected.length
      ? { total: attachments.length, analysed: selected.length }
      : null,
  };
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const gate = giftCardOcrGate();
  if (gate) return gate;

  try {
    const userId = await getSessionUserId();
    if (userId == null) return Response.json({ error: 'not authenticated' }, { status: 401 });

    const { id } = await params;
    const orderId = parseInt(id);
    const order = await prisma.order.findFirst({
      where: { id: orderId, userId },
      select: { id: true, orderNumber: true, platform: true, itemDescription: true },
    });
    if (!order) return Response.json({ error: 'Not found' }, { status: 404 });

    const cards = await prisma.giftCard.findMany({
      where: { orderId },
      orderBy: { createdAt: 'asc' },
    });

    const attachments = (await prisma.orderAttachment.findMany({
      where: { orderId },
      orderBy: { createdAt: 'asc' },
    })).filter(a => a.mimeType.startsWith('image/'));

    // ?attachment=<id> reads that one photo only (a re-read of a single photo).
    const only = req.nextUrl.searchParams.get('attachment');
    const one = only == null ? null : attachments.find(a => String(a.id) === only);
    if (only != null && !one) return Response.json({ error: 'Not found' }, { status: 404 });
    const selected = one ? [one] : attachments.slice(0, MAX_IMAGES);

    const ctx = { orderId, userId, order, cards, attachments, selected, single: !!one };
    if (req.nextUrl.searchParams.get('stream') !== '1') {
      return Response.json(await analyseOrder(ctx));
    }

    // Streamed so bytes flow before Cloudflare's 100 s cut-off, and so the page
    // can show which photo is being read.
    const enc = new TextEncoder();
    let ping: ReturnType<typeof setInterval> | undefined;
    let gone = false;
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        // After the page goes away the stream is closed: writing to it would throw (inside a timer, uncaught).
        const send = (text: string) => { if (!gone) try { controller.enqueue(enc.encode(text)); } catch { gone = true; } };
        ping = setInterval(() => send(': ping\n\n'), 15_000);
        try {
          const result = await analyseOrder(ctx, p => send(`data: ${JSON.stringify({ progress: p })}\n\n`));
          send(`data: ${JSON.stringify({ result })}\n\n`);
        } catch (e) {
          send(`data: ${JSON.stringify({ error: String(e), status: 502 })}\n\n`);
        } finally {
          clearInterval(ping);
          if (!gone) try { controller.close(); } catch { /* already closed */ }
        }
      },
      cancel() { gone = true; clearInterval(ping); },
    });
    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
      },
    });
  } catch (e) {
    return Response.json({ error: String(e) }, { status: 502 });
  }
}
