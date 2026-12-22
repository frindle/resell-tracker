// Page BG's commitment list. `complete` is true only when BG signalled the end (an empty page, or the reported
// total reached). A non-empty page that adds nothing new (BG repeating a page) or the page cap is NOT the end:
// the list may be partial, so callers must not judge rows "missing" from it. Pure, unit tested.
export async function fetchAllCommitments<C extends { commitment_id: string }>(
  fetchPage: (page: number) => Promise<{ commitments: C[]; count: number | null }>,
  maxPages = 50,
): Promise<{ commitments: C[]; complete: boolean; stalledAt: number | null }> {
  const byId = new Map<string, C>();
  for (let page = 1; page <= maxPages; page++) {
    const { commitments: batch, count } = await fetchPage(page);
    if (batch.length === 0) return { commitments: [...byId.values()], complete: true, stalledAt: null };
    const before = byId.size;
    for (const c of batch) if (!byId.has(c.commitment_id)) byId.set(c.commitment_id, c);
    if (count != null && byId.size >= count) return { commitments: [...byId.values()], complete: true, stalledAt: null };
    if (byId.size === before) return { commitments: [...byId.values()], complete: false, stalledAt: page };
  }
  return { commitments: [...byId.values()], complete: false, stalledAt: maxPages };
}
