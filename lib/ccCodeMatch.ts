// Matching our gift cards to CardCenter's by the trailing digits of the code.
// CardCenter only shows the end of a code (with a leading ellipsis), so two
// cards can end the same way. A suffix that fits more than one card, or two
// CardCenter entries that fit one card, is ambiguous: it must stay unmatched,
// or several cards get the same CardCenter id and payments get mixed up.

export function codeSuffix(code: string | null | undefined): string {
  return (code ?? '').replace(/^…/, '').trim();
}

export type SuffixMatch<C, S> = { card: C; sub: S };
export type SuffixAmbiguity<C, S> = { sub: S; cards: C[] };

/** Pairs each CardCenter entry with the one card whose number ends with its code, when that pairing is unique both ways. */
export function matchBySuffix<C extends { cardNumber: string }, S>(
  cards: C[],
  subs: S[],
  codeOf: (s: S) => string,
): { matches: SuffixMatch<C, S>[]; ambiguous: SuffixAmbiguity<C, S>[] } {
  const candidatesBySub = subs.map(sub => {
    const suffix = codeSuffix(codeOf(sub));
    return suffix ? cards.filter(c => c.cardNumber.endsWith(suffix)) : [];
  });
  const subsPerCard = new Map<C, number>();
  for (const cands of candidatesBySub) for (const c of cands) subsPerCard.set(c, (subsPerCard.get(c) ?? 0) + 1);

  const matches: SuffixMatch<C, S>[] = [];
  const ambiguous: SuffixAmbiguity<C, S>[] = [];
  subs.forEach((sub, i) => {
    const cands = candidatesBySub[i];
    if (cands.length === 0) return;
    if (cands.length === 1 && subsPerCard.get(cands[0]) === 1) matches.push({ card: cands[0], sub });
    else ambiguous.push({ sub, cards: cands });
  });
  return { matches, ambiguous };
}

/** The single card whose number ends with `code`, or null when none or several do. */
export function uniqueSuffixCard<C extends { cardNumber: string | null }>(
  cards: C[],
  code: string | null | undefined,
): { card: C | null; candidates: number } {
  const suffix = codeSuffix(code);
  if (!suffix) return { card: null, candidates: 0 };
  const hits = cards.filter(c => c.cardNumber != null && c.cardNumber.endsWith(suffix));
  return { card: hits.length === 1 ? hits[0] : null, candidates: hits.length };
}
