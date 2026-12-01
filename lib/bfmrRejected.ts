export type RejectedItem = { name: string; reason: string };

/**
 * Collect rejected items from BFMR shipment statuses for a set of tracking numbers.
 * `failed` is true when any lookup threw: the result is then incomplete and must NOT be stored as
 * "checked, no rejections" -- leave the field null so a later sync retries.
 */
export async function collectRejectedItems(
  trackings: string[],
  fetchStatus: (tracking: string) => Promise<Array<Record<string, unknown>>>,
): Promise<{ rejected: RejectedItem[]; failed: boolean }> {
  let failed = false;
  const results = await Promise.all(trackings.map(async t => {
    try { return await fetchStatus(t); } catch { failed = true; return []; }
  }));
  const rejected: RejectedItem[] = [];
  for (const shipData of results) {
    for (const shipment of shipData) {
      const rejItems = shipment.rejected_items as Array<Record<string, unknown>> | undefined;
      if (rejItems?.length) {
        for (const item of rejItems) {
          const reasons = Array.isArray(item.issue_with_reason) ? item.issue_with_reason.join(', ') : String(item.issue_with_reason ?? '');
          rejected.push({ name: String(item.name ?? ''), reason: reasons });
        }
      }
    }
  }
  return { rejected, failed };
}
