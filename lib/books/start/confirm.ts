// Whether the owner confirmed the live opening entry as real. The confirmation names the entry: saving other opening figures posts
// a new entry, so an old confirmation never covers it.
import { prisma, getSetting } from '../../db';

export const CONFIRM_KEY = 'accounting.openingConfirmed';
export const TIEOUT_KEY = 'accounting.openingTieOut';

export type Confirmation = { entryId: number; at: string; date: string; reason: string | null };

export async function confirmedOpening(userId: number): Promise<Confirmation | null> {
  const raw = (await getSetting(userId, CONFIRM_KEY))?.value;
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Confirmation;
    const live = await prisma.journalEntry.findFirst({ where: { id: v.entryId, userId, source: 'opening', reversedAt: null }, select: { id: true, date: true } });
    return live ? { entryId: live.id, at: v.at, date: live.date, reason: v.reason ?? null } : null;
  } catch { return null; }
}
