// Gift codes / PINs printed on the back of a card pack, read from OCR lines.
//
// Costco multi-packs print each card's code as four groups of four
// ("GIFT CODE: XXXX XXXX XXXX XXXX", "PIN: XXXX XXXX XXXX XXXX"). OCR splits,
// joins and decorates these: groups run together ("ABCDEFGH IJKL MNOP"),
// commas or dots appear between groups, and the printed label bleeds into the
// tail ("... MNOPIN"). Each OCR line is read on its own: joining
// neighbouring lines made a word plus a number look like a code. This only proposes codes; a person confirms each one
// before it is saved (see app/api/giftcard-ocr/orders/[id]/apply).
//
// Pure, no I/O.

import { canonicalGiftBrand } from './giftBrand.ts';
import { cardBrand, MERCHANTS } from './cardBrand.ts';

export type ReadGiftCode = {
  code: string;
  /** Brand read for this code from its own photo (see lib/cardBrand.ts), or null when the photo does not settle it. */
  merchant: string | null;
  /** Where the brand was read: on the code's own card, or the one brand on the photo. */
  merchantFrom?: 'card' | 'photo' | null;
  /** Other brands the photo names, so a person can see it shows more than one. */
  otherBrands?: string[];
  /** 'pin' when the line was labelled PIN, 'code' otherwise. */
  label: 'pin' | 'code';
};

/** The merchant whose name appears most on the photo, or null. Not used for a code's brand: a code's brand comes from cardBrand. */
export function photoMerchant(texts: string[]): string | null {
  const counts = new Map<string, number>();
  for (const t of texts) {
    for (const [re, name] of MERCHANTS) if (re.test(t)) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  let best: string | null = null;
  let n = 0;
  for (const [name, c] of counts) if (c > n) { best = name; n = c; }
  // Same brand names as the saved cards, whatever the table above says.
  return best === null ? null : canonicalGiftBrand(best);
}

const LABEL = /\b(?:gift\s*code|claim\s*code|redemption\s*code|pin|code)\b\s*[:#.]?/gi;
const SEP = '[\\s,.:;\\-]*';
const G = '([A-Z0-9]{4})';
const FOUR = new RegExp(`(?:^|[^A-Z0-9])${G}${SEP}${G}${SEP}${G}${SEP}${G}`, 'g');

// Printed words that can sit in front of a code's groups ("GIFT CARD 7K2M ...").
// A real code starting with one of these is a 1-in-36^4 chance; a code starting
// with any all-letter group is about 1 in 4, so only these words shift.
const LEAD_WORDS = new Set(['GIFT', 'CARD', 'CODE', 'CASH', 'VISA', 'SCAN', 'HERE', 'YOUR', 'THIS', 'FROM', 'WITH', 'GOOD']);
const leadNoise = (g: string) => /^\d{4}$/.test(g) || LEAD_WORDS.has(g);

// A fifth group right after a match (it needs a separator, so a label's tail is not one).
const NEXT = new RegExp(`^[\\s,.:;\\-]+${G}(?![A-Z0-9])`);

export function readGiftCodes(
  texts: string[],
  opts: { boxes?: { t: string; b: [number, number, number, number] }[]; known?: readonly string[] } = {},
): ReadGiftCode[] {
  // Boxes let a brand be tied to the card it is printed beside; without them only the lines are known.
  const brandLines = opts.boxes?.length ? opts.boxes.map(x => ({ text: x.t, box: x.b })) : texts.map(text => ({ text }));
  const known = opts.known ?? [];
  const found: { code: string; label: 'pin' | 'code' }[] = [];
  const seen = new Set<string>();
  for (const line of texts) {
    const label = /\bpin\b/i.test(line) ? 'pin' : 'code';
    // Codes are printed in capitals; matching case-sensitively keeps
    // lowercase prose ("the QR code or visit") from forming groups.
    const cleaned = line.replace(LABEL, ' ');
    let consumed = 0;
    for (const m of cleaned.matchAll(FOUR)) {
      if ((m.index ?? 0) < consumed) continue;
      // The first four groups may start with a word or a serial ("GIFT CARD
      // 7K2M QWRT PLXV 9NBH"). While the first group is a known printed word or
      // a number and another group follows, the code is the window one group
      // later. Only when that leaves no group behind: two codes side by side
      // keep the first.
      let groups = m.slice(1, 5);
      let end = (m.index ?? 0) + m[0].length;
      let sg = groups;
      let se = end;
      for (;;) {
        if (!leadNoise(sg[0])) break;
        const next = cleaned.slice(se).match(NEXT);
        if (!next) break;
        const shifted = [...sg.slice(1), next[1]];
        if (!plausibleCode(shifted.join(''))) break;
        sg = shifted;
        se += next[0].length;
      }
      if (se > end && !NEXT.test(cleaned.slice(se))) { groups = sg; end = se; }
      consumed = end;
      const code = groups.join('');
      if (!plausibleCode(code) || seen.has(code)) continue;
      seen.add(code);
      found.push({ code, label });
    }
  }
  // Every code on the photo is passed on, so a brand is not given to all of them.
  const all = found.map(f => f.code);
  return found.map(({ code, label }): ReadGiftCode => {
    const b = cardBrand(code, brandLines, known, all);
    return { code, merchant: b.brand, merchantFrom: b.from, otherBrands: b.others, label };
  });
}

/**
 * Codes mix letters and digits through the string. A run of only digits, or
 * digits with a stray letter or three, is a barcode or card number; letters then digits (or the reverse) in one block
 * each is a word beside a number ("UBER EATS 7999").
 */
export function plausibleCode(code: string): boolean {
  // A masked card number off a receipt ("XXXXXXXXXXXX3069", often OCR'd as
  // 0s or Os), or any string where one character makes up half of it.
  if ([...code.slice(0, 12)].filter(c => 'X0O*'.includes(c)).length >= 11) return false;
  const counts = new Map<string, number>();
  for (const c of code) counts.set(c, (counts.get(c) ?? 0) + 1);
  if (Math.max(...counts.values()) >= 8) return false;
  if (!/[A-Z]/.test(code) || !/\d/.test(code)) return false;
  // A long number with a stray letter or three is a barcode or serial OCR
  // misread a digit in ("312420588A826047"). Every real code saved so far
  // with letters in it has at least six.
  const letters = code.replace(/[^A-Z]/g, '').length;
  if (letters <= 3) return false;
  if (/^[A-Z]+\d+$/.test(code) || /^\d+[A-Z]+$/.test(code)) return false;
  return true;
}

/** "ABCD1234EFGH5678" -> "ABCD 1234 EFGH 5678", as printed. */
export function formatGiftCode(code: string): string {
  return code.replace(/(.{4})(?=.)/g, '$1 ');
}
