// Merge BFMR tracker groups (one group per retailer order number) that share a
// tracking number, for orders that do not exist in the database yet.
//
// A group that was merged into another can itself be named by a second tracking
// number; the redirect map follows that chain so a later group lands in the
// surviving group instead of in an array that is about to be deleted, and a
// pair that shares several trackings is merged only once.

export interface GroupMergeResult {
  /** First group seen per tracking number, redirected to its surviving group. */
  trackingToGroupKey: Map<string, string>;
  /** Every surviving group carrying each tracking number. */
  trackingToGroupKeys: Map<string, string[]>;
  /** Keys whose items were moved into another group; the caller deletes them. */
  mergedGroupKeys: Set<string>;
}

export function mergeGroupsByTracking<T>(
  grouped: Map<string, T[]>,
  trackingOf: (item: T) => string,
  hasDirectMatch: (groupKey: string) => boolean,
): GroupMergeResult {
  const redirect = new Map<string, string>();
  const resolve = (k: string): string => {
    let cur = k;
    while (redirect.has(cur)) cur = redirect.get(cur)!;
    return cur;
  };
  const firstGroup = new Map<string, string>();
  const allGroups = new Map<string, string[]>();

  for (const [norm, group] of grouped) {
    for (const item of group) {
      const t = trackingOf(item);
      if (!t) continue;
      const keys = allGroups.get(t);
      if (!keys) allGroups.set(t, [norm]);
      else if (!keys.includes(norm)) keys.push(norm);
      const seen = firstGroup.get(t);
      if (seen && seen !== norm) {
        const into = resolve(seen);
        const from = resolve(norm);
        // Only merge when neither group has its own DB order: shared tracking
        // across two real orders must never be collapsed into one group.
        if (into !== from && !hasDirectMatch(into) && !hasDirectMatch(from)) {
          grouped.get(into)!.push(...grouped.get(from)!);
          redirect.set(from, into);
        }
      } else if (!seen) {
        firstGroup.set(t, norm);
      }
    }
  }

  const trackingToGroupKey = new Map<string, string>();
  for (const [t, k] of firstGroup) trackingToGroupKey.set(t, resolve(k));
  const trackingToGroupKeys = new Map<string, string[]>();
  for (const [t, keys] of allGroups) trackingToGroupKeys.set(t, [...new Set(keys.map(resolve))]);
  return { trackingToGroupKey, trackingToGroupKeys, mergedGroupKeys: new Set(redirect.keys()) };
}
