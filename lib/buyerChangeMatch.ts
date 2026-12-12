// One place for "an order's buyer changed -> match it to commitments now" (import does the same for new orders; the hourly sweep is the backstop).

/** The buyer was set to a real value that differs from the one before (null, undefined and no change never match). */
export const buyerChangedTo = (before: number | null | undefined, after: number | null | undefined): boolean => after != null && after !== (before ?? null);

/** Runs the commitment match for each order whose buyer just changed to a value; errors are logged, never thrown. */
export async function matchAfterBuyerChange(userId: number | null, changes: readonly { id: number; before: number | null | undefined; after: number | null | undefined }[]): Promise<void> {
  const ids = changes.filter(c => buyerChangedTo(c.before, c.after)).map(c => c.id);
  if (!ids.length) return;
  // Loaded here so the pure check above can be tested without the database.
  const [{ matchOrdersToCommitments }, { alertCouldNotLink }] = await Promise.all([import('@/lib/commitmentMatchRun'), import('@/lib/fillFailureRun')]);
  const matched = await matchOrdersToCommitments(userId, ids).catch(e => { console.warn('[buyer-change] commitment match failed:', String(e).slice(0, 160)); return null; });
  if (matched) await alertCouldNotLink(userId, matched);
}
