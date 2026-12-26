// Who cancelled an order, as far as a cancel email's own words say. Pure, unit tested.
//
// Only a plain statement counts; most cancel emails do not say, and then the answer is null ("not recorded"), never a guess.
export type CancelledBy = 'store' | 'self' | 'carrier' | 'unknown';

const SELF_RE = [
  /\b(?:as|per|at|by) (?:you|your) (?:requested|request|asked)\b/,
  /\b(?:you|you've|you have) (?:recently )?(?:asked us to cancel|requested (?:a |the |this |that )?(?:cancel|we cancel|your order be cancel)|cancel+ed (?:your|this|the|an|\d+)\b)/,
  /\byour (?:cancel+ation request|request to cancel)\b[^.!?]{0,60}\b(?:complete|completed|processed|successful|approved|confirmed|received)\b/,
  /\bcancel+ed (?:at|per) your request\b/,
];
const STORE_RE = [
  /\bwe(?:'ve| have)? (?:had to|needed to) cancel\b/,
  /\bwe(?:'ve| have| were)? cancel+ed\b/,
  /\b(?:exceed(?:s|ed)?|over|reached|because of|due to)\b[^.!?]{0,60}\b(?:purchase|quantity|order|item)?\s?limits?\b/,
  /\bcancel+ed (?:by (?:us|walmart|amazon|costco|target|best buy|the seller)|due to|because)\b/,
  /\b(?:out of stock|no longer available|unable to (?:fulfill?|complete|process) (?:your|this) order)\b/,
];

/** `text` is the subject and body, lower case, with straight apostrophes. Both kinds at once is not an answer. */
export function cancelledBy(text: string): 'store' | 'self' | null {
  const t = text.toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, ' ');
  // "If you didn't request this cancellation" is a courtesy line, not a statement.
  const plain = t.replace(/\bif you (?:did not|didn't|have not|haven't)[^.!?]*[.!?]?/g, ' ');
  const self = SELF_RE.some(r => r.test(plain));
  const store = STORE_RE.some(r => r.test(plain));
  return self === store ? null : self ? 'self' : 'store';
}
