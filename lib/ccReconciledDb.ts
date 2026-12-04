import { prisma } from '@/lib/db';
import { RECONCILED_KEY } from '@/lib/ccReconciled';

/**
 * A card was added, edited or deleted: the Completed payments the sync skips may now match differently (a cleared or
 * re-added card), so forget them all. The next sync fetches every payment once and refills the list. Never throws.
 */
export async function dropReconciled(userId: number | null | undefined): Promise<void> {
  if (userId == null) return;
  await prisma.setting.deleteMany({ where: { userId, key: RECONCILED_KEY } }).catch(e => console.warn('[cc-reconciled] not cleared:', String(e).slice(0, 120)));
}
