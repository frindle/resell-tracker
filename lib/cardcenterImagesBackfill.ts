// Backfill: sends photos for cards that were submitted to CardCenter BEFORE
// photo sending existed. Step 1 links past photo-OCR'd gift-card photos to their
// card (only PhotoOcr.kind === 'gift_card': receipts are linked by
// lib/receiptCards.ts, unknown photos never). Step 2 sends them, one
// reservation at a time. Idempotent through GiftCard.ccImagesSentAt.
// Also sends, on its own, a receipt that was added or read after its card's
// photos went (CcPhotoSend keeps it to once).
// Card codes appear only as last 4 in logs.
import { normalizeCode } from './giftCardOcrVerify.ts';
import { createHash } from 'node:crypto';
import { sendCardImages, type ImageCard, type ImageDeps, type ImagePhoto } from './cardcenterImages.ts';
import { gated } from './primaryFlag.ts';

export const BACKFILL_MAX_RESERVATIONS = 25;
export const BACKFILL_GAP_MS = 2000;
/** A card whose photos failed this many times is left out of the backfill (a manual send still works). */
export const BACKFILL_MAX_FAILS = 3;
/** Receipts go for cards submitted from this day on: the older ones are not to be sent in one mass. */
export const RECEIPTS_FROM = new Date('2026-12-25T00:00:00-08:00');

export type UnlinkedPhoto = {
  attachmentId: number;
  orderId: number;
  kind: string | null;
  ocrGiftCardId: number | null;
  candidates: string[];
  texts: string[];
  /** Cards this photo is already linked to (legacy link or GiftCardPhoto). */
  linkedCardIds?: number[];
  /** OrderAttachment.receipt: false = a card photo by hand (matched whatever it was read as), true = a receipt (never). */
  receipt?: boolean | null;
};
export type OrderCard = { id: number; orderId: number; cardNumber: string };

export interface BackfillDeps extends ImageDeps {
  /** Photos with no giftCardId yet that have a PhotoOcr row, on this user's orders. */
  listUnlinkedPhotos(userId: number | null): Promise<UnlinkedPhoto[]>;
  listOrderCards(orderIds: number[]): Promise<OrderCard[]>;
  linkPhoto(attachmentId: number, giftCardId: number): Promise<void>;
  /** Submitted cards with a reservation and no ccImagesSentAt, or with a receipt that may still have to go (RECEIPTS_FROM). */
  listBackfillCards(userId: number | null): Promise<ImageCard[]>;
  sleep(ms: number): Promise<void>;
}

export type LinkPlan = { links: { attachmentId: number; cardId: number }[]; ambiguous: number };

export function planLinks(photos: UnlinkedPhoto[], cards: OrderCard[]): LinkPlan {
  const plan: LinkPlan = { links: [], ambiguous: 0 };
  for (const p of photos) {
    // Receipts / unknown: never, unless marked a card photo by hand.
    if (!(p.receipt === false || (p.receipt == null && p.kind === 'gift_card'))) continue;
    const have = new Set(p.linkedCardIds ?? []);
    const onOrder = cards.filter(c => c.orderId === p.orderId);
    const hits = new Set<number>();
    const direct = p.ocrGiftCardId != null ? onOrder.find(c => c.id === p.ocrGiftCardId) : undefined;
    if (direct) hits.add(direct.id);

    // Exact matches only, 8+ chars: several cards in one photo are all valid.
    const norm = onOrder.map(c => ({ c, n: normalizeCode(c.cardNumber) })).filter(x => x.n.length >= 8);
    const candSet = new Set(p.candidates.map(normalizeCode));
    const joined = normalizeCode(p.texts.join(''));
    for (const x of norm) if (candSet.has(x.n) || joined.includes(x.n)) hits.add(x.c.id);

    if (!hits.size) { if (!have.size) plan.ambiguous++; continue; } // nothing matched
    for (const id of hits) if (!have.has(id)) plan.links.push({ attachmentId: p.attachmentId, cardId: id });
  }
  return plan;
}

export type BackfillResult = {
  dryRun: boolean;
  reservations: number;
  cards: number;
  /** Distinct photos to send (same picture counted once per reservation). */
  photos: number;
  photosUploaded?: number;
  photosSkippedDup?: number;
  photosAlreadySent?: number;
  /** Receipts to send (dry run) or due this run. */
  receipts: number;
  receiptsSent?: number;
  ambiguous: number;
  noPhoto: number;
  linked: number;
  sentCards?: number;
  failedCards?: number;
  remainingReservations?: number;
  error?: string;
};

// On globalThis: Next can load this module once for instrumentation and again
// for a route, and a plain module variable would give each copy its own lock.
const lock = globalThis as unknown as { __ccImageBackfillRunning?: boolean };

// "reservation:attachment" -> sends tried, so a receipt that keeps failing is given up on.
// shortcut: forgotten on a restart, store it when receipts are seen failing for days.
const receiptTries = new Map<string, number>();

export async function backfillCardImages(
  userId: number | null,
  opts: { dryRun?: boolean },
  deps: BackfillDeps,
): Promise<BackfillResult> {
  const dryRun = opts.dryRun === true;
  const out: BackfillResult = { dryRun, reservations: 0, cards: 0, photos: 0, receipts: 0, ambiguous: 0, noPhoto: 0, linked: 0 };

  const unlinked = await deps.listUnlinkedPhotos(userId);
  const orderIds = [...new Set(unlinked.filter(p => p.kind === 'gift_card').map(p => p.orderId))];
  const plan = planLinks(unlinked, orderIds.length ? await deps.listOrderCards(orderIds) : []);
  out.ambiguous = plan.ambiguous;
  out.linked = plan.links.length;
  if (!dryRun) for (const l of plan.links) await deps.linkPhoto(l.attachmentId, l.cardId);

  const listed = await deps.listBackfillCards(userId);
  const receiptKey = (c: ImageCard, r: ImagePhoto) => `${c.ccReservationId}:${r.id}`;
  const mayGo = new Set(listed.filter(c => c.ccSubmittedAt && c.ccSubmittedAt >= RECEIPTS_FROM)
    .flatMap(c => (c.receipts ?? []).map(r => receiptKey(c, r))).filter(k => (receiptTries.get(k) ?? 0) < BACKFILL_MAX_FAILS));
  const cards = listed.map(c => ({ ...c, receipts: c.receipts?.filter(r => mayGo.has(receiptKey(c, r))) }));
  const extra = new Map<number, number>(); // dry-run only: photos that would be linked
  if (dryRun) for (const l of plan.links) extra.set(l.cardId, (extra.get(l.cardId) ?? 0) + 1);

  const groups = new Map<number, ImageCard[]>();
  const extraPhotos = new Map<number, number[]>(); // dry-run only: photos that would be linked
  if (dryRun) for (const l of plan.links) extraPhotos.set(l.cardId, [...(extraPhotos.get(l.cardId) ?? []), l.attachmentId]);
  const perReservation = new Map<number, Set<string>>();
  const receiptsPer = new Map<number, Set<string>>();
  // Dry run only: hash photos that have no stored hash yet, so the preview counts
  // the same picture saved twice once. Read-only: the hash is not saved here.
  const hashCache = new Map<number, string | null>();
  const hashForCount = async (p: ImagePhoto): Promise<string | null> => {
    if (!hashCache.has(p.id)) {
      try { hashCache.set(p.id, createHash('sha256').update(await deps.readPhoto(p)).digest('hex')); }
      catch { hashCache.set(p.id, null); }
    }
    return hashCache.get(p.id) ?? null;
  };
  const sentCache = new Map<number, Awaited<ReturnType<ImageDeps['loadSent']>>>();
  for (const c of cards) {
    const photos = c.ccImagesSentAt ? [] : c.photos; // sent already: here for its receipt only
    const receipts = c.receipts ?? [];
    const ids = new Set([...photos.map(p => p.id), ...(c.ccImagesSentAt ? [] : extraPhotos.get(c.id) ?? [])]);
    if (!ids.size && !c.ccImagesSentAt) out.noPhoto++;
    if (!(ids.size || receipts.length) || !c.ccReservationId) continue;
    if (ids.size) out.cards++;
    const g = groups.get(c.ccReservationId) ?? [];
    g.push(c);
    groups.set(c.ccReservationId, g);
    const keys = perReservation.get(c.ccReservationId) ?? new Set<string>();
    const hashOf = new Map<number, string | null | undefined>();
    for (const p of [...photos, ...receipts]) hashOf.set(p.id, p.contentHash || (dryRun ? await hashForCount(p) : null));
    const keyOf = (id: number) => (hashOf.get(id) ? `h:${hashOf.get(id)}` : `a:${id}`);
    for (const id of ids) keys.add(keyOf(id));
    perReservation.set(c.ccReservationId, keys);
    receiptsPer.set(c.ccReservationId, new Set([...(receiptsPer.get(c.ccReservationId) ?? []), ...receipts.map(r => keyOf(r.id))]));
  }
  // photos still to send: distinct pictures per reservation minus what CcPhotoSend already has
  for (const [rid, keys] of perReservation) {
    if (!sentCache.has(rid)) sentCache.set(rid, await deps.loadSent(rid));
    const sent = sentCache.get(rid)!;
    const done = new Set(sent.flatMap(r => [`h:${r.contentHash}`, `a:${r.attachmentId}`]));
    for (const k of keys) if (!done.has(k)) out.photos++;
    const due = [...receiptsPer.get(rid)!].filter(k => !done.has(k)).length;
    out.receipts += due;
    if (!keys.size && !due) groups.delete(rid); // its receipt went before
  }
  out.reservations = groups.size;
  if (dryRun) return out;

  const email = (await deps.getSetting(userId, 'cc_email'))?.value;
  const password = (await deps.getSetting(userId, 'cc_password'))?.value;
  if (!email || !password) { out.error = 'CardCenter credentials not configured'; return out; }
  const auth = { userId, email, password };

  const ids = [...groups.keys()].sort((a, b) => a - b);
  const batch = ids.slice(0, BACKFILL_MAX_RESERVATIONS);
  out.remainingReservations = ids.length - batch.length;
  out.sentCards = 0;
  out.failedCards = 0;
  for (let i = 0; i < batch.length; i++) {
    if (i) await deps.sleep(BACKFILL_GAP_MS);
    const tried = new Set(groups.get(batch[i])!.flatMap(c => (c.receipts ?? []).map(r => receiptKey(c, r))));
    for (const k of tried) receiptTries.set(k, (receiptTries.get(k) ?? 0) + 1);
    try {
      const r = await sendCardImages(auth, batch[i], groups.get(batch[i])!, {}, deps);
      out.sentCards += r.sent.length;
      out.failedCards += r.failed.length;
      out.photosUploaded = (out.photosUploaded ?? 0) + (r.photosUploaded ?? 0);
      out.photosSkippedDup = (out.photosSkippedDup ?? 0) + (r.photosSkippedDup ?? 0);
      out.photosAlreadySent = (out.photosAlreadySent ?? 0) + (r.photosAlreadySent ?? 0);
      out.receiptsSent = (out.receiptsSent ?? 0) + (r.receiptsSent ?? 0);
    } catch (e) {
      out.failedCards += groups.get(batch[i])!.length;
      console.warn(`[cardcenter-images] backfill reservation ${batch[i]} failed: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
    }
  }
  return out;
}

/** Guarded so a manual run and the scheduled tick never overlap. */
export async function runBackfillGuarded(userId: number | null, opts: { dryRun?: boolean }, deps?: BackfillDeps): Promise<BackfillResult | { busy: true }> {
  if (lock.__ccImageBackfillRunning && !opts.dryRun) return { busy: true };
  if (!opts.dryRun) lock.__ccImageBackfillRunning = true;
  try {
    const d = deps ?? (await import('./cardcenterImagesDeps.ts')).backfillDeps;
    return await backfillCardImages(userId, opts, d);
  } finally { if (!opts.dryRun) lock.__ccImageBackfillRunning = false; }
}

const RUN_MS = 60 * 60 * 1000;
const BOOT_DELAY_MS = 20 * 60 * 1000;

/** Hourly, for users with CardCenter credentials and cc_send_images = 'true' (off until turned on). */
export async function backfillAllUsers(): Promise<void> {
  const d = (await import('./cardcenterImagesDeps.ts'));
  let users: number[];
  try { users = await d.usersWithCardCenter(); } catch { return; }
  for (const uid of users) {
    try {
      const setting = await d.backfillDeps.getSetting(uid, 'cc_send_images');
      if (setting?.value !== 'true') continue;
      await runBackfillGuarded(uid, {}, d.backfillDeps);
    } catch (e) {
      console.error(`[cardcenter-images] backfill user ${uid} failed:`, e instanceof Error ? e.message : e);
    }
  }
}

export function startImageBackfill(): void {
  const run = gated('cc-image-backfill', backfillAllUsers);
  const tick = () => { void run(); };
  setTimeout(() => { tick(); setInterval(tick, RUN_MS); }, BOOT_DELAY_MS);
}
