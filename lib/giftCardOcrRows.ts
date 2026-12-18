// One list of every distinct code read in the photos, each with a single status,
// so the review page never shows three overlapping lists. Pure: no React, no fetch.
import { codeLikeLetters, codeShape, nearSavedCode } from './giftCardOcrApply.ts';
import { editDistance, normalizeCode } from './giftCardOcrVerify.ts';

type Region = { x: number; y: number; w: number; h: number; variant: string };
type Card = { id: number; merchant: string; value: number; cardNumber: string; pin: string | null };
type Read = { pin: string; attachmentId: number; agreement: number; variants: string[]; region?: Region | null; leftOut?: 'receipt' | 'shape' | null };

export type CodeRow<S extends Read, L extends Read = S> = {
  /** 1-based; drawn on the code's box. */
  n: number;
  key: string;
  pin: string;
  attachmentId: number;
  agreement: number;
  variants: string[];
  region: Region | null;
  /** saved: on this order already; new: an editable suggestion; other: shown only on request. */
  status: 'saved' | 'new' | 'other';
  card: Card | null;
  /** Characters this read differs from its saved card by. */
  diff: number;
  suggestion: S | L | null;
  reason: 'receipt' | 'shape' | null;
};

export function buildCodeRows<S extends Read, L extends Read = S>(a: {
  cards: Card[];
  images: { attachmentId: number; candidates: Omit<Read, 'attachmentId'>[] }[];
  suggestions: S[];
  leftOut?: L[];
}): { rows: CodeRow<S, L>[]; unseen: Card[] } {
  const savedCodes = a.cards.flatMap(c => [c.cardNumber, c.pin]);
  const sug = new Map(a.suggestions.map(s => [normalizeCode(s.pin), s]));
  const out = new Map((a.leftOut ?? []).map(s => [normalizeCode(s.pin), s]));
  // Every read, photo by photo, then any suggestion that has no box (a receipt photo's reads).
  const reads: Read[] = [
    ...a.images.flatMap(i => i.candidates.map(c => ({ ...c, attachmentId: i.attachmentId }))),
    ...a.suggestions, ...(a.leftOut ?? []),
  ];
  const rows: CodeRow<S, L>[] = [];
  const byCard = new Map<number, CodeRow<S, L>>();
  const seen = new Set<string>();
  for (const r of reads) {
    const key = normalizeCode(r.pin);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const near = nearSavedCode(r.pin, savedCodes);
    const card = near == null ? null : a.cards.find(c => normalizeCode(c.cardNumber) === near || normalizeCode(c.pin) === near) ?? null;
    const suggestion = sug.get(key) ?? out.get(key) ?? null;
    const diff = card ? editDistance(key, near!) : 0;
    const read = { key, pin: r.pin, attachmentId: r.attachmentId, agreement: r.agreement, variants: r.variants, region: r.region ?? null, diff, suggestion, reason: suggestion?.leftOut ?? null };
    // Two reads of one saved card (the variants differ by a character) are one code: keep the closer read.
    const prev = card ? byCard.get(card.id) : undefined;
    if (prev) { if (diff < prev.diff) Object.assign(prev, read); continue; }
    const row: CodeRow<S, L> = { n: rows.length + 1, ...read, status: card ? 'saved' : sug.has(key) ? 'new' : 'other', card };
    rows.push(row);
    if (card) byCard.set(card.id, row);
  }
  const matched = new Set(rows.flatMap(r => (r.card ? [r.card.id] : [])));
  return { rows, unseen: a.cards.filter(c => !matched.has(c.id)) };
}

/**
 * The reads the page offers as editable rows: the suggestions, plus left-out reads on a photo that
 * also shows a saved card. That photo is a card photo, so a read there of the same kind (all digits,
 * or letters and digits) as a saved code and one character longer or shorter is a misread code; it is
 * offered unticked. The card's printed number (all digits beside letter-and-digit codes) is not.
 */
export function offeredReads<S extends Read>(a: {
  cards: Card[];
  images: { attachmentId: number; candidates: { pin: string }[] }[];
  suggestions: S[];
  leftOut?: S[];
}): S[] {
  const saved = a.cards.flatMap(c => [c.cardNumber, c.pin]);
  const shapes = new Set(saved.map(normalizeCode).filter(Boolean).map(codeShape));
  const cardPhotos = new Set(a.images.filter(i => i.candidates.some(c => nearSavedCode(c.pin, saved))).map(i => i.attachmentId));
  return [...a.suggestions, ...(a.leftOut ?? []).filter(s => {
    const len = normalizeCode(s.pin).length, kind = codeLikeLetters(s.pin) ? 'a' : codeShape(s.pin).slice(-1);
    return cardPhotos.has(s.attachmentId) && !nearSavedCode(s.pin, saved) && [len - 1, len, len + 1].some(l => shapes.has(`${l}${kind}`));
  })];
}
