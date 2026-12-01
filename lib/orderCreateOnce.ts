// Overlapping imports/syncs each read "does this order exist?" and then create
// it, so two of them at once both see "no" and double-insert. Everything that
// creates orders from an external order number goes through this one lock so
// the check and the insert cannot interleave with another import or sync.
import { withKeyedLock } from './keyedLock.ts';

export const ORDER_IMPORT_LOCK = 'order-import';

/** Runs a whole import/sync pass with no other pass running at the same time. */
export function serializeOrderImports<T>(work: () => Promise<T>): Promise<T> {
  return withKeyedLock(ORDER_IMPORT_LOCK, work);
}

/** Creates the order unless `find` already returns one, atomically with respect to other callers. */
export function createOrderOnce<T, E = T>(
  find: () => Promise<E | null>,
  create: () => Promise<T>,
): Promise<{ order: T | E; created: boolean }> {
  return withKeyedLock(ORDER_IMPORT_LOCK, async () => {
    const existing = await find();
    if (existing) return { order: existing, created: false };
    return { order: await create(), created: true };
  });
}
