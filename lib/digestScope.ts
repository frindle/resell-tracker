// Scopes the daily digest's "Resell" section to the tracker owner (see
// lib/digestRunner.ts, lib/owner.ts). "Mine" is the owner's rows plus any
// untagged (userId null — a sync/import that ran before it knew whose it was,
// so it belongs to everyone; same rule as lib/apiErrorScope.ts), never another
// household member's. A null ownerId (no users yet) adds no filter, so the
// digest degrades to the old all-user behaviour rather than going empty. Kept
// free of prisma so it is unit-testable on its own.
import { errorsVisibleTo } from './apiErrorScope.ts';

/** The owner's slice of a table that carries a nullable `userId` (Order, SyncEvent, ApiError). */
export function mineUserWhere(ownerId: number | null): { OR: { userId: number | null }[] } | Record<string, never> {
  return ownerId == null ? {} : errorsVisibleTo(ownerId);
}

/**
 * Combine the owner slice with a base `where` that already has its own `OR`
 * (a plain spread would clobber it). A null ownerId returns the base unchanged.
 */
export function mineAnd<T extends object>(ownerId: number | null, base: T): T | { AND: (T | ReturnType<typeof mineUserWhere>)[] } {
  return ownerId == null ? base : { AND: [mineUserWhere(ownerId), base] };
}
