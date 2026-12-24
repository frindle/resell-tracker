// Sends a card's linked photos to CardCenter so they can sort out card errors
// (wrong code / balance), and its receipts as proof of purchase, in full. One
// file per upload, then ONE comment per reservation that references them all.
// Card codes appear ONLY as their last 4 digits ("…1234") in comments, file
// names and logs; never log a PIN or bytes.
import { createHash } from 'node:crypto';
import { uploadCommentFile, postReservationComment, type CcAuth } from './cardcenter.ts';

export type ImagePhoto = { id: number; orderId: number; filename: string; originalName: string; mimeType: string; rotation: number; contentHash?: string | null };
export type ImageCard = {
  id: number;
  cardNumber: string;
  ccReservationId?: number | null;
  ccImagesSentAt: Date | null;
  ccSubmittedAt?: Date | null;
  photos: ImagePhoto[];
  /** Never in `photos`: a receipt is not a picture of the card. */
  receipts?: ImagePhoto[];
};

export interface ImageDeps {
  getSetting(userId: number | null, key: string): Promise<{ value: string } | null>;
  /** Cards of this user (scoped through the order), with their linked photos. */
  loadCards(userId: number | null, cardIds: number[]): Promise<ImageCard[]>;
  readPhoto(photo: ImagePhoto): Promise<Buffer>;
  toJpeg(bytes: Buffer, mimeType: string, rotation: number): Promise<Buffer>;
  markSent(cardIds: number[], at: Date): Promise<void>;
  /** Photos already sent to this reservation (CcPhotoSend). */
  loadSent(reservationId: number): Promise<SentPhoto[]>;
  recordSent(rows: SentPhoto[]): Promise<void>;
  /** Remembers a photo's sha256 on the attachment. Best effort. */
  saveHash(attachmentId: number, hash: string): Promise<void>;
  /** Counts a failed send, so the backfill can stop retrying (BACKFILL_MAX_FAILS). */
  markFailed(cardIds: number[]): Promise<void>;
}

export type SentPhoto = {
  attachmentId: number;
  reservationId: number;
  ccFileId: string;
  filename: string;
  contentHash: string;
  /** "…1234,…5678": last 4 only. */
  cards: string;
};

export type ImagesResult = {
  sent: number[];
  skippedNoPhoto: number[];
  alreadySent: number[];
  failed: number[];
  /** Photos uploaded this call (one per distinct picture), with the cards each covers (last 4). */
  photos?: { attachmentId: number; filename: string; cards: string[] }[];
  photosUploaded?: number;
  /** Same picture saved as several attachments: sent once. */
  photosSkippedDup?: number;
  /** Already on this reservation from an earlier send. */
  photosAlreadySent?: number;
  receiptsSent?: number;
  /** Receipts that did not go out. They never fail a card. */
  receiptsSkipped?: { attachmentId: number; reason: string }[];
  error?: string;
};

export const last4 = (code: string): string => (code.replace(/[^A-Za-z0-9]/g, '').slice(-4) || '????');
const tag = (code: string) => `…${last4(code)}`;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);

async function countFailed(d: ImageDeps, ids: number[]): Promise<void> {
  if (!ids.length) return;
  try { await d.markFailed(ids); } catch (e) { console.warn(`[cardcenter-images] could not record failure: ${errText(e)}`); }
}

async function defaultDeps(): Promise<ImageDeps> {
  return (await import('./cardcenterImagesDeps.ts')).imageDeps;
}

type PhotoGroup = {
  members: ImagePhoto[];      // attachments with identical bytes
  rep: ImagePhoto;
  bytes: Buffer;
  hash: string;
  cards: ImageCard[];         // cards in this reservation group the picture covers
};

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/**
 * Sends one reservation's cards. Deduped by PHOTO, not card: a picture showing
 * several cards is uploaded once, the same bytes saved twice go once, and a photo
 * already sent to this reservation is not sent again (later cards in it just get
 * a text line pointing at the earlier file). One comment per call.
 *
 * Receipts travel in the same comment, for every card given: also one whose
 * photos went earlier, or that has none (it still counts as skippedNoPhoto).
 */
export async function sendCardImages(
  auth: CcAuth,
  reservationId: number,
  cards: ImageCard[],
  opts: { force?: boolean } = {},
  deps?: ImageDeps,
): Promise<ImagesResult> {
  const d = deps ?? await defaultDeps();
  const result: ImagesResult = { sent: [], skippedNoPhoto: [], alreadySent: [], failed: [], photos: [], photosUploaded: 0, photosSkippedDup: 0, photosAlreadySent: 0, receiptsSent: 0, receiptsSkipped: [] };

  const todo: ImageCard[] = [];
  for (const c of cards) {
    if (!c.photos.length) result.skippedNoPhoto.push(c.id);
    else if (c.ccImagesSentAt && !opts.force) result.alreadySent.push(c.id);
    else todo.push(c);
  }
  if (!todo.length && !cards.some(c => c.receipts?.length)) return result;

  const failedIds = new Set<number>();
  const fail = (cs: ImageCard[], e: unknown, what: string) => {
    for (const c of cs) failedIds.add(c.id);
    result.error = errText(e);
    console.warn(`[cardcenter-images] ${what} for ${cs.map(c => tag(c.cardNumber)).join(', ')}: ${errText(e)}`);
  };

  // photo -> cards it covers (within this group)
  const byAttachment = (from: ImageCard[], pick: (c: ImageCard) => ImagePhoto[]) => {
    const out = new Map<number, { photo: ImagePhoto; cards: ImageCard[] }>();
    for (const c of from) for (const p of pick(c)) {
      const e = out.get(p.id) ?? { photo: p, cards: [] };
      if (!e.cards.includes(c)) e.cards.push(c);
      out.set(p.id, e);
    }
    return out.values();
  };
  const read = async (photo: ImagePhoto) => {
    const bytes = await d.readPhoto(photo);
    let hash = photo.contentHash;
    if (!hash) {
      hash = sha256(bytes);
      try { await d.saveHash(photo.id, hash); } catch { /* best effort */ }
    }
    return { bytes, hash };
  };

  const receipts = new Map<string, PhotoGroup>();
  const skipReceipt = (ms: ImagePhoto[], reason: string, e?: unknown) => {
    result.receiptsSkipped!.push(...ms.map(m => ({ attachmentId: m.id, reason })));
    if (e) console.warn(`[cardcenter-images] receipt ${ms.map(m => m.id).join(', ')} not sent, ${reason}: ${errText(e)}`);
  };
  for (const { photo, cards: cs } of byAttachment(cards, c => c.receipts ?? [])) {
    try {
      const { bytes, hash } = await read(photo);
      const g = receipts.get(hash);
      if (!g) { receipts.set(hash, { members: [photo], rep: photo, bytes, hash, cards: [...cs] }); continue; }
      g.members.push(photo);
      for (const c of cs) if (!g.cards.includes(c)) g.cards.push(c);
    } catch (e) {
      skipReceipt([photo], 'could not be read', e);
    }
  }

  // read + hash each photo, merge identical bytes
  const byHash = new Map<string, PhotoGroup>();
  for (const { photo, cards: cs } of byAttachment(todo, c => c.photos)) {
    try {
      const { bytes, hash } = await read(photo);
      const g = byHash.get(hash);
      if (g) {
        g.members.push(photo);
        for (const c of cs) if (!g.cards.includes(c)) g.cards.push(c);
        result.photosSkippedDup!++;
      } else {
        byHash.set(hash, { members: [photo], rep: photo, bytes, hash, cards: [...cs] });
      }
    } catch (e) {
      fail(cs, e, 'could not read photo');
    }
  }

  const sentRows = opts.force ? [] : await d.loadSent(reservationId);
  const earlier: { group: PhotoGroup; filename: string }[] = [];
  const fresh: PhotoGroup[] = [];
  const sentBefore = (g: PhotoGroup) => sentRows.find(r => r.contentHash === g.hash || g.members.some(m => m.id === r.attachmentId));
  for (const g of byHash.values()) {
    const prev = sentBefore(g);
    if (prev) { earlier.push({ group: g, filename: prev.filename }); result.photosAlreadySent!++; }
    else fresh.push(g);
  }

  // upload each new picture once
  const used = new Set<string>();
  type Uploaded = { group: PhotoGroup; fileId: string; filename: string };
  const upload = async (g: PhotoGroup, prefix = ''): Promise<Uploaded> => {
    const base = prefix + [...new Set(g.cards.map(c => last4(c.cardNumber)))].sort().join('-');
    let filename = `${base}.jpg`;
    for (let n = 2; used.has(filename); n++) filename = `${base}-${n}.jpg`;
    used.add(filename);
    const jpeg = await d.toJpeg(g.bytes, g.rep.mimeType, g.rep.rotation);
    const { id } = await uploadCommentFile(auth, { bytes: jpeg, filename, mimeType: 'image/jpeg' });
    return { group: g, fileId: id, filename };
  };
  const uploaded: Uploaded[] = [];
  for (const g of fresh) {
    try { uploaded.push(await upload(g)); } catch (e) { fail(g.cards, e, 'upload failed'); }
  }
  const uploadedReceipts: Uploaded[] = [];
  for (const g of receipts.values()) {
    if (sentBefore(g)) continue;
    try { uploadedReceipts.push(await upload(g, 'receipt-')); }
    catch (e) { skipReceipt(g.members, 'upload failed', e); }
  }

  const newCards: ImageCard[] = [];
  for (const u of uploaded) for (const c of u.group.cards) if (!newCards.includes(c)) newCards.push(c);
  const lines: string[] = [];
  const earlierOnly: ImageCard[] = [];
  for (const e of earlier) for (const c of e.group.cards) {
    if (newCards.includes(c) || earlierOnly.includes(c)) continue;
    earlierOnly.push(c);
    lines.push(`${tag(c.cardNumber)} is in ${e.filename} (sent earlier)`);
  }

  const sentFiles = [...uploaded, ...uploadedReceipts];
  if (sentFiles.length || lines.length) {
    const text = [
      ...(newCards.length ? [`Card images: ${newCards.map(c => tag(c.cardNumber)).join(', ')}`] : []),
      ...lines,
      ...(uploadedReceipts.length ? [`Receipt: ${[...new Set(uploadedReceipts.flatMap(u => u.group.cards.map(c => tag(c.cardNumber))))].join(', ')}`] : []),
    ].join('\n');
    try {
      await postReservationComment(auth, reservationId, text, sentFiles.map(u => u.fileId));
    } catch (e) {
      fail([...newCards, ...earlierOnly], e, `comment failed on reservation ${reservationId}`);
      for (const u of uploadedReceipts) skipReceipt(u.group.members, 'the comment failed');
      await countFailed(d, [...failedIds]);
      result.failed.push(...failedIds);
      return result;
    }
  }

  // the comment succeeded: record what went where
  if (sentFiles.length) {
    try {
      await d.recordSent(sentFiles.flatMap(u => u.group.members.map(m => ({
        attachmentId: m.id,
        reservationId,
        ccFileId: u.fileId,
        filename: u.filename,
        contentHash: u.group.hash,
        cards: [...new Set(u.group.cards.map(c => tag(c.cardNumber)))].sort().join(','),
      }))));
    } catch (e) { result.error = `sent but not recorded: ${errText(e)}`; }
    result.receiptsSent = uploadedReceipts.length;
    result.photosUploaded = uploaded.length;
    result.photos = uploaded.map(u => ({ attachmentId: u.group.rep.id, filename: u.filename, cards: [...new Set(u.group.cards.map(c => tag(c.cardNumber)))].sort() }));
  }
  await countFailed(d, [...failedIds]);
  result.failed.push(...failedIds);
  const sentIds = [...newCards, ...earlierOnly].map(c => c.id).filter(id => !failedIds.has(id));
  result.sent.push(...sentIds);
  if (sentIds.length) {
    try { await d.markSent(sentIds, new Date()); } catch (e) { result.error = `sent but not recorded: ${errText(e)}`; }
  }
  return result;
}

/** Loads the given cards, groups them by ccReservationId and sends each group. Never throws. */
export async function sendImagesForCards(
  userId: number | null,
  auth: CcAuth,
  cardIds: number[],
  opts: { force?: boolean } = {},
  deps?: ImageDeps,
): Promise<ImagesResult> {
  const total: ImagesResult = { sent: [], skippedNoPhoto: [], alreadySent: [], failed: [] };
  try {
    const d = deps ?? await defaultDeps();
    const cards = await d.loadCards(userId, cardIds);
    const byReservation = new Map<number, ImageCard[]>();
    for (const c of cards) {
      if (!c.ccReservationId) continue;
      const list = byReservation.get(c.ccReservationId) ?? [];
      list.push(c);
      byReservation.set(c.ccReservationId, list);
    }
    for (const [reservationId, group] of byReservation) {
      const r = await sendCardImages(auth, reservationId, group, opts, d);
      total.sent.push(...r.sent);
      total.skippedNoPhoto.push(...r.skippedNoPhoto);
      total.alreadySent.push(...r.alreadySent);
      total.failed.push(...r.failed);
      total.photos = [...(total.photos ?? []), ...(r.photos ?? [])];
      total.photosUploaded = (total.photosUploaded ?? 0) + (r.photosUploaded ?? 0);
      total.photosSkippedDup = (total.photosSkippedDup ?? 0) + (r.photosSkippedDup ?? 0);
      total.photosAlreadySent = (total.photosAlreadySent ?? 0) + (r.photosAlreadySent ?? 0);
      total.receiptsSent = (total.receiptsSent ?? 0) + (r.receiptsSent ?? 0);
      total.receiptsSkipped = [...(total.receiptsSkipped ?? []), ...(r.receiptsSkipped ?? [])];
      if (r.error) total.error = r.error;
    }
  } catch (e) {
    total.error = errText(e);
    console.warn(`[cardcenter-images] send failed: ${errText(e)}`);
  }
  return total;
}

/**
 * Post-submit hook for every submit path. Gated on the per-user `cc_send_images`
 * setting: OFF unless explicitly 'true', so nothing is sent until the owner has
 * checked the backfill preview and turned it on. A failure here must never fail or roll
 * back the submit, so this never throws: errors come back in the result.
 */
export async function autoSendImages(
  userId: number | null,
  auth: CcAuth,
  cardIds: number[],
  deps?: ImageDeps,
): Promise<ImagesResult | { disabled: true }> {
  try {
    const d = deps ?? await defaultDeps();
    const setting = await d.getSetting(userId, 'cc_send_images');
    if (setting?.value !== 'true') return { disabled: true };
    if (!cardIds.length) return { sent: [], skippedNoPhoto: [], alreadySent: [], failed: [] };
    return await sendImagesForCards(userId, auth, cardIds, {}, d);
  } catch (e) {
    console.warn(`[cardcenter-images] auto-send failed: ${errText(e)}`);
    return { sent: [], skippedNoPhoto: [], alreadySent: [], failed: [], error: errText(e) };
  }
}
