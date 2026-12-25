// Write path of the photo-OCR accept flow, extracted from the apply route so it
// can be tested without a database. OCR never writes a code on its own: this
// only persists what the user submitted from the review screen.
import { canonicalGiftBrand } from './giftBrand.ts';
import { editDistance, normalizeCode } from './giftCardOcrVerify.ts';

// Matches the whitespace stripping the ordinary gift-card route applies, so a
// code entered here and the same code entered on the form land identically.
function stripWs(s: string) {
  return s.replace(/\s+/g, '');
}

/**
 * What the review screen needs to know about one suggested code: whether it is
 * already saved on another order (knownCodes) and whether to pre-select it. A
 * code saved elsewhere is never strong, however well it was read; nor is one
 * whose shape fits none of its brands' saved codes (shapeFit false: a card
 * serial or barcode number read off the same photo).
 */
export function suggestionStanding(
  pin: string, agreement: number, variantCount: number, knownCodes: Map<string, string>,
  shapeFit: boolean | null = null,
): { savedOn: string | null; strong: boolean } {
  const savedOn = knownCodes.get(normalizeCode(pin)) ?? null;
  return { savedOn, strong: savedOn == null && agreement >= (variantCount || 2) && shapeFit !== false };
}

/** The saved code a read is a near miss of (the same card read a few characters wrong), if any.
 *  Allows one wrong character per five, so two different random codes never qualify. */
export function nearSavedCode(pin: string, saved: readonly (string | null | undefined)[]): string | null {
  const n = normalizeCode(pin);
  for (const s of saved) {
    const c = normalizeCode(s);
    if (c && n && editDistance(c, n) <= Math.floor(Math.min(c.length, n.length) / 5)) return c;
  }
  return null;
}

/** A code's length and character mix (a: letters and digits, l: letters only,
 *  d: digits only): every saved code of a brand shares one. Letters-only is its own
 *  shape because card wording joins into it ("DOORDASH GIFT CARD" is 16 letters). */
export function codeShape(code: string): string {
  const n = normalizeCode(code);
  return `${n.length}${!/[A-Z]/i.test(n) ? 'd' : /[0-9]/.test(n) ? 'a' : 'l'}`;
}

/**
 * Whether a read is worth showing at all. Card wording joined into one string
 * (no digits, or one run of digits next to one run of letters), zero-padded activation-receipt numbers, and reads shaped unlike
 * every saved code of their brand (barcode digits, serials) are never codes.
 */
export function worthShowing(pin: string, shapeFit: boolean | null): boolean {
  const n = normalizeCode(pin);
  return (/[0-9]/.test(n) || (shapeFit === true && codeLikeLetters(n))) && !/^0{4}/.test(n) && !/^(\d{3,}[A-Z]{3,}|[A-Z]{3,}\d{3,})$/.test(n) && shapeFit !== false;
}

/**
 * Letters only with at most one vowel in four: a letter-and-digit code that came out with no
 * digits (it happens), not joined card wording, which runs about two vowels in five.
 * shortcut: misses the one in five letter-only codes with more vowels; add a word list if that bites.
 */
export function codeLikeLetters(code: string): boolean {
  const n = normalizeCode(code);
  return /^[A-Z]+$/.test(n) && (n.match(/[AEIOU]/g)?.length ?? 0) * 4 <= n.length;
}

/** The shapes of the codes saved under each brand, keyed by lower-case brand. */
export function codeShapes(cards: readonly { merchant: string | null; cardNumber: string | null }[]): Map<string, Set<string>> {
  const shapes = new Map<string, Set<string>>();
  for (const c of cards) {
    const key = c.merchant?.trim().toLowerCase();
    if (!key || !normalizeCode(c.cardNumber)) continue;
    if (!shapes.has(key)) shapes.set(key, new Set());
    shapes.get(key)!.add(codeShape(c.cardNumber!));
  }
  return shapes;
}

/**
 * Whether a read has the shape of a saved code of any of `brands` (shapes keyed
 * by lower-case brand). null when none of them has a saved code to compare with.
 */
export function codeShapeFit(
  pin: string, brands: readonly string[], shapes: ReadonlyMap<string, ReadonlySet<string>>,
): boolean | null {
  const known = brands.map(b => shapes.get(b.toLowerCase())).filter((x): x is ReadonlySet<string> => !!x);
  const shape = codeShape(pin);
  // A code-like letters-only read fits a letter-and-digit shape of its length.
  const alt = codeLikeLetters(pin) ? shape.replace(/l$/, 'a') : shape;
  return known.length ? known.some(x => x.has(shape) || x.has(alt)) : null;
}

export type AcceptedCode = {
  /** What the user is actually saving. Authoritative. */
  cardNumber: string;
  pin?: string | null;
  merchant: string;
  value: number;
  /** What OCR proposed, if anything: used only to derive provenance. */
  suggested?: string | null;
  /** Variants that agreed on the suggestion at the time it was shown. */
  agreement?: number | null;
  /** The photo this code was read from. Linked to the new card when it belongs to the order. */
  attachmentId?: number | null;
};

export interface ApplyDeps<T extends { id: number } = { id: number }> {
  /** Every card the user has, so a code saved on another order is not saved twice. otherOrder is that order's number; absent for this order. */
  existingCards(): Promise<{ cardNumber: string; otherOrder?: string }[]>;
  /** Looks the attachment up scoped to THIS order; null when it is not on it. */
  findAttachment(attachmentId: number): Promise<{ id: number; giftCardId: number | null } | null>;
  createCard(data: {
    merchant: string; value: number; cardNumber: string; pin: string | null;
    codeSource: string; codeOcrAgreement: number | null;
  }): Promise<T>;
  linkAttachment(attachmentId: number, giftCardId: number): Promise<void>;
}

export async function applyAcceptedCodes<T extends { id: number }>(
  deps: ApplyDeps<T>,
  codes: AcceptedCode[],
): Promise<{ created: T[]; skipped: { cardNumber: string; reason: string }[] }> {
  // code -> the other order's number, or null when it is on this order.
  const already = new Map<string, string | null>();
  for (const e of await deps.existingCards()) {
    const n = normalizeCode(e.cardNumber);
    if (e.otherOrder == null) already.set(n, null);
    else if (!already.has(n)) already.set(n, e.otherOrder);
  }
  const created: T[] = [];
  const skipped: { cardNumber: string; reason: string }[] = [];

  for (const c of codes) {
    const cardNumber = stripWs(String(c.cardNumber ?? ''));
    if (!cardNumber) {
      skipped.push({ cardNumber: c.cardNumber, reason: 'empty' });
      continue;
    }
    const have = already.get(normalizeCode(cardNumber));
    if (have !== undefined) {
      skipped.push({ cardNumber, reason: have === null ? 'already on this order' : `already on order #${have}` });
      continue;
    }
    if (!c.merchant?.trim() || !(Number(c.value) > 0)) {
      skipped.push({ cardNumber, reason: 'merchant and a positive value are required' });
      continue;
    }

    // A source photo from another order (or a made-up id) is rejected outright
    // rather than silently saved unlinked: the client always sends the id of an
    // image it just analysed on this order, so a mismatch means a bad request.
    let attachment: { id: number; giftCardId: number | null } | null = null;
    if (c.attachmentId != null) {
      attachment = Number.isInteger(c.attachmentId) ? await deps.findAttachment(c.attachmentId) : null;
      if (!attachment) {
        skipped.push({ cardNumber, reason: 'photo does not belong to this order' });
        continue;
      }
    }

    // ocr_confirmed vs ocr_corrected is decided here, from what the user
    // submitted against what was suggested: the only real-world accuracy
    // signal this feature can produce. No suggestion at all means manual.
    const suggested = c.suggested ? normalizeCode(c.suggested) : '';
    const codeSource = !suggested
      ? 'manual'
      : suggested === normalizeCode(cardNumber) ? 'ocr_confirmed' : 'ocr_corrected';

    const card = await deps.createCard({
      merchant: canonicalGiftBrand(c.merchant),
      value: Number(c.value),
      cardNumber,
      pin: c.pin ? stripWs(String(c.pin)) || null : null,
      codeSource,
      codeOcrAgreement: suggested ? (c.agreement ?? null) : null,
    });
    created.push(card);
    already.set(normalizeCode(cardNumber), null);
    // A photo showing several cards links to every card it produced (the first
    // also fills the legacy single link; the dep handles that).
    if (attachment) await deps.linkAttachment(attachment.id, card.id);
  }
  return { created, skipped };
}
