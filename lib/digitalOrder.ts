/** An Amazon digital order (D01-…: Kindle books, apps, video) that is not a gift card: nothing ships, nothing to resell. */
// shortcut: gift cards are told apart by their description only; widen the test if a digital gift card is ever skipped.
export function isSkippedDigitalOrder(orderNumber: string | null | undefined, description: string | null | undefined): boolean {
  return /^D01-/i.test(String(orderNumber ?? '').trim()) && !/gift\s*card|e-?gift/i.test(String(description ?? ''));
}
