// The record of a cancel (OrderCancel), written in the same transaction that cancels the order.
import type { Prisma } from '@/app/generated/prisma/client';
import type { CancelledBy } from '@/lib/cancelBy';

export type CancelSource = 'email' | 'page' | 'button';
/** Where the cancel came from, who did it when that is known, and when. */
export type CancelLog = { source: CancelSource; by?: CancelledBy; at?: Date };
export type LoggedRelease = { group: string; name: string; quantity: number; commitmentId?: number };

/** The email's date when it is a real one and not in the future; else now. */
export function cancelDate(date: string | null | undefined, now: Date = new Date()): Date {
  const d = new Date(date ?? '');
  return !date || Number.isNaN(d.getTime()) || d.getTime() > now.getTime() ? now : d;
}

export async function logCancel(
  tx: Prisma.TransactionClient,
  o: { id: number; userId: number | null; platform: string; itemDescription: string | null },
  released: readonly LoggedRelease[],
  log: CancelLog,
  part?: { item: string; units: number },
): Promise<void> {
  if (o.userId == null) return;
  const units = part?.units ?? released.reduce((n, r) => n + r.quantity, 0);
  await tx.orderCancel.create({
    data: {
      userId: o.userId, orderId: o.id, platform: o.platform, item: part?.item ?? o.itemDescription, units: units > 0 ? units : null,
      by: log.by ?? 'unknown', source: log.source, cancelledAt: log.at ?? new Date(), released: JSON.stringify(released),
    },
  });
}
