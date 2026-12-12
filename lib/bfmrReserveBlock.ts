// Server-side twin of the deals page's C5 "waiting on confirmation" block (relative imports only).
import { UNCONFIRMED_RESERVE_KEY_PREFIX, pendingUnconfirmedItemIds } from './bfmrReservationHealth.ts';

export interface ReserveBlockDb {
  setting: { findMany(args: { where: { userId: number | null; key: { startsWith: string } } }): Promise<Array<{ key: string; value: string }>> };
  bfmrReservation: { aggregate(args: { where: { userId: number | null; lastSyncedAt: { gt: Date } }; _max: { lastSyncedAt: true } }): Promise<{ _max: { lastSyncedAt: Date | null } }> };
}

/** Item ids whose reserve was sent but never confirmed and no sync has completed since. */
export async function pendingItemIds(db: ReserveBlockDb, uid: number | null): Promise<number[]> {
  const rows = await db.setting.findMany({ where: { userId: uid, key: { startsWith: UNCONFIRMED_RESERVE_KEY_PREFIX } } });
  const last = await db.bfmrReservation.aggregate({ where: { userId: uid, lastSyncedAt: { gt: new Date(1) } }, _max: { lastSyncedAt: true } });
  const entries = rows
    .map(r => ({ itemId: Number(r.key.slice(UNCONFIRMED_RESERVE_KEY_PREFIX.length)), at: new Date(r.value) }))
    .filter(e => Number.isInteger(e.itemId) && !Number.isNaN(e.at.getTime()));
  return pendingUnconfirmedItemIds(entries, last._max.lastSyncedAt ?? null);
}

export async function itemWaitingOnConfirmation(db: ReserveBlockDb, uid: number | null, itemId: number): Promise<boolean> {
  return (await pendingItemIds(db, uid)).includes(Number(itemId));
}

export const WAITING_ON_CONFIRMATION_MESSAGE = 'A reserve for this item was sent but BFMR has not confirmed it — sync or check BFMR before reserving again';
