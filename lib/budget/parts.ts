// Pure: is a split of a counted amount over categories well formed. Returns the error text, or null.
export function checkParts(countedAbs: number, parts: { categoryId: number; amountCents: number | null }[]): string | null {
  if (parts.length < 2 || parts.length > 20) return 'a split needs 2 to 20 parts';
  if (new Set(parts.map(p => p.categoryId)).size !== parts.length) return 'each category can be used once';
  const nulls = parts.filter(p => p.amountCents == null).length;
  if (nulls > 1) return 'only one part can take the rest';
  const explicit = parts.filter(p => p.amountCents != null).map(p => p.amountCents as number);
  if (!explicit.every(c => Number.isInteger(c) && c > 0)) return 'each amount must be more than zero';
  const sum = explicit.reduce((t, c) => t + c, 0);
  if (nulls) return sum < countedAbs ? null : 'the parts leave nothing for the rest';
  return sum === countedAbs ? null : 'the parts must add up to the charge';
}
