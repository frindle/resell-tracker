// Small decisions of the photo OCR pipeline (lib/photoOcrRun.ts and the
// sort-assign route). Pure, so they are tested without a database.

/**
 * True when the user rejected an order since the read began. Rejecting queued a
 * new read without that order, so this one is dropped. A photo set aside or a
 * draft turned down meanwhile is not a reason to drop it: the reading is written
 * under the row as it is now, so the row never stays "reading".
 */
export function rejectedDuringRead(start: string | null | undefined, now: string | null | undefined): boolean {
  return (start ?? null) !== (now ?? null);
}

/**
 * True when the photo is waiting its turn. One being read right now is not
 * waiting: its read started before whatever asked for another one.
 */
export function waitingInQueue(inQueue: boolean, reading: boolean): boolean {
  return inQueue && !reading;
}

/** After the user assigns a photo to an order: link now, read it on the order, or leave it to the queue. */
export function assignFollowUp(
  ocrStatus: string | null | undefined, waiting: boolean, ocrEnabled: boolean,
): 'link' | 'enqueue' | 'none' {
  if (ocrStatus === 'done') return 'link';
  if (!ocrEnabled || waiting) return 'none';
  return 'enqueue';
}

type Reading = { strength: string; orderId: number | null; giftCardId: number | null; reason: string; alternatives: number[] };
type Previous = { strength: string | null; suggestedOrderId: number | null; giftCardId: number | null; reason: string | null; alternatives: string | null };

/**
 * What to do with a photo that matched nothing or only ambiguously, now it is
 * matched again. A none result is written over an ambiguous row (its old
 * alternatives may be orders that are gone or changed). Only exact or likely
 * results count as pointing at an order.
 */
export function rematchOutcome(prev: Previous, m: Reading): { write: boolean; found: boolean } {
  const found = m.strength === 'exact' || m.strength === 'likely';
  if (prev.strength === 'ambiguous') {
    // Rewritten only when the answer changed.
    const same = m.strength === prev.strength && m.orderId === prev.suggestedOrderId && m.giftCardId === prev.giftCardId
      && m.reason === prev.reason && JSON.stringify(m.alternatives) === (prev.alternatives ?? '[]');
    return { write: !same, found };
  }
  return { write: m.strength !== 'none', found };
}
