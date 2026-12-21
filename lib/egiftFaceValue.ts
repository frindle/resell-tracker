// A card's face value from the text OCR read off its captured page: "$100.00" or "$100". Only when every amount
// on the page agrees (a page that shows two different amounts is not trusted); otherwise null and the value stays unset.
export function faceValueFromTexts(texts: readonly string[]): number | null {
  const seen = new Set<number>();
  for (const t of texts) {
    for (const m of t.matchAll(/\$\s?(\d{1,4}(?:,\d{3})*)(?:\.(\d{2}))?(?!\d)/g)) {
      const v = Number(m[1].replace(/,/g, '')) + (m[2] ? Number(m[2]) / 100 : 0);
      if (v > 0) seen.add(v);
    }
  }
  return seen.size === 1 ? [...seen][0] : null;
}

/**
 * The value a held, captured card is released with, or null to keep it held. The read must confirm the code and show one
 * amount; a card rebuilt with its order's shared face value (ensureLinkCard) must show that same amount.
 */
export function releaseValue(cardValue: number, verdict: string, read: number | null): number | null {
  if (verdict !== 'CONFIRMED' || read == null) return null;
  return cardValue === 0 || read === cardValue ? read : null;
}
