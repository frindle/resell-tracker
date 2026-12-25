// What an order's photo row says about its read, and how long to keep asking.
// Pure so it can be tested without a browser.
import { ocrStillRunning } from './fileDrop.ts';
import { normalizeCode } from './giftCardOcrVerify.ts';
import { suggestionValue, type CardDefaults } from './giftCardDefaults.ts';
import { cardBrand } from './cardBrand.ts';
import { nearSavedCode, worthShowing } from './giftCardOcrApply.ts';

export type FillSuggestion = {
  attachmentId: number; cardNumber: string; merchant: string; value: number;
};

export type ReadInfo = {
  ocrStatus?: string | null; ocrKind?: string | null; ocrStrength?: string | null; ocrError?: string | null;
  fillSuggestion?: FillSuggestion | null;
};

export type ReadLabel = { text: string; tone: 'info' | 'warn' | 'error' | 'muted' } | null;

/** The line under a photo. `gaveUp` is true once polling has stopped with reads still pending. */
export function readLabel(a: ReadInfo, gaveUp = false): ReadLabel {
  if (ocrStillRunning(a.ocrStatus)) {
    return gaveUp ? { text: 'still reading, refresh later', tone: 'warn' } : { text: 'reading…', tone: 'info' };
  }
  if (a.ocrStatus === 'error') return { text: a.ocrError?.trim() || 'Reading failed', tone: 'error' };
  if (a.ocrStatus === 'done' && a.ocrKind === 'unknown' && a.ocrStrength === 'none' && !a.fillSuggestion) {
    return { text: 'read, nothing found', tone: 'muted' };
  }
  return null;
}

export const POLL_FAST_MS = 4000;
export const POLL_SLOW_MS = 15000;
export const POLL_CAP_MS = 10 * 60 * 1000;

/** Wait before poll number `attempt` (0 first): 4 s, backing off to 15 s. */
export function pollDelay(attempt: number): number {
  return Math.min(POLL_SLOW_MS, POLL_FAST_MS * 2 ** Math.max(0, attempt));
}

/** Poll again only while something is pending and the cap has not passed. */
export function keepPolling(list: { ocrStatus?: string | null }[], elapsedMs: number): boolean {
  return elapsedMs < POLL_CAP_MS && list.some(a => ocrStillRunning(a.ocrStatus));
}

export type PollDecision = 'poll' | 'stop' | 'giveup';

/**
 * What to do after a poll. A failed load (null) counts as still pending.
 * Nothing pending: stop quietly. Pending under the cap: poll again.
 * Pending at or past the cap: give up, so the label can say so.
 */
export function pollDecision(list: { ocrStatus?: string | null }[] | null, elapsedMs: number): PollDecision {
  const pending = list == null || list.some(a => ocrStillRunning(a.ocrStatus));
  if (!pending) return 'stop';
  return elapsedMs < POLL_CAP_MS ? 'poll' : 'giveup';
}

/** True when a response or timer belongs to the newest generation. */
export function isCurrentGen(captured: number, latest: number): boolean {
  return captured === latest;
}

export type PollStep = { set: boolean; decision: PollDecision };

/**
 * One poll result, decided. A stale generation changes nothing and stops.
 * A failed load (null) leaves the list alone and counts as still pending.
 * A list replaces the shown one, then polls or stops by pollDecision.
 */
export function nextPollStep(a: {
  gen: number; currentGen: number; result: { ocrStatus?: string | null }[] | null; elapsedMs: number;
}): PollStep {
  if (!isCurrentGen(a.gen, a.currentGen)) return { set: false, decision: 'stop' };
  return { set: a.result != null, decision: pollDecision(a.result, a.elapsedMs) };
}

/** Request body for the existing apply route. */
export function fillBody(s: FillSuggestion) {
  return {
    codes: [{
      cardNumber: s.cardNumber, merchant: s.merchant, value: s.value,
      suggested: s.cardNumber, attachmentId: s.attachmentId,
    }],
  };
}

/**
 * From a stored read (no OCR run): the first code on the photo that no card on
 * the order has yet (not even a misread of one) and that has a brand, with the value the read supports.
 * Null unless both a brand and a positive value are known. `fits` (does a code
 * have the shape of a brand's saved codes; null: nothing saved) lets a second
 * card of one brand take the brand, and skips card serials and barcode digits.
 */
export function storedSuggestion(
  attachmentId: number,
  read: { texts: string[]; candidates: string[] },
  entered: Set<string>,
  defaults: CardDefaults,
  knownBrands: string[],
  fits?: (code: string, brand: string) => boolean | null,
): FillSuggestion | null {
  const value = suggestionValue(read.texts, defaults).value;
  if (!(Number(value) > 0)) return null;
  const lines = read.texts.map(text => ({ text }));
  for (const pin of read.candidates) {
    if (entered.has(normalizeCode(pin))) continue;
    // A misread of a card already on the order. Letter codes only: digit-only cards bought together differ by 2 or 3 digits.
    if (/[a-z]/i.test(pin) && nearSavedCode(pin, [...entered])) continue;
    const merchant = cardBrand(pin, lines, knownBrands, read.candidates, fits).brand;
    if (merchant && worthShowing(pin, fits?.(pin, merchant) ?? null)) return { attachmentId, cardNumber: pin, merchant, value: Number(value) };
  }
  return null;
}
