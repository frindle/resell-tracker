// Per-id outcomes for the Orders page bulk actions. The server reports each id;
// the UI only updates rows that succeeded and tells the user about the rest.

export type BulkItemResult = { id: number; ok: boolean; reason?: string };

export type BulkSummary = {
  okIds: number[];
  failedIds: number[];
  message: string;
};

export function summarizeBulk(verb: string, results: BulkItemResult[]): BulkSummary {
  const okIds = results.filter(r => r.ok).map(r => r.id);
  const failed = results.filter(r => !r.ok);
  const failedIds = failed.map(r => r.id);
  let message: string;
  if (failed.length === 0) {
    message = `${verb}: ${okIds.length} done`;
  } else if (okIds.length === 0) {
    message = `${verb}: all ${failed.length} failed`;
  } else {
    message = `${verb}: ${okIds.length} done, ${failed.length} failed`;
  }
  const reasons = [...new Set(failed.map(r => r.reason).filter(Boolean) as string[])];
  if (reasons.length > 0) message += ` (${reasons.join('; ')})`;
  return { okIds, failedIds, message };
}

/** Splits requested delete ids into deletable and skipped (locked or not found). */
export function planBatchDelete(
  requested: number[],
  found: { id: number; locked: boolean }[],
): { deletable: number[]; results: BulkItemResult[] } {
  const byId = new Map(found.map(o => [o.id, o]));
  const deletable: number[] = [];
  const results: BulkItemResult[] = [];
  for (const id of [...new Set(requested)]) {
    const o = byId.get(id);
    if (!o) results.push({ id, ok: false, reason: 'not found' });
    else if (o.locked) results.push({ id, ok: false, reason: 'locked' });
    else { deletable.push(id); results.push({ id, ok: true }); }
  }
  return { deletable, results };
}
