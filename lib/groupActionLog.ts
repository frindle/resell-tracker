import { prisma } from '@/lib/db';
import type { GroupName, GroupActionName, GroupActionSource, GroupActionResult } from '@/lib/groupActionLabels';

export type GroupActionInput = {
  userId: number | null;
  group: GroupName;
  action: GroupActionName;
  orderId?: number | null;
  reservationId?: number | null;
  commitmentId?: string | null;
  source: GroupActionSource;
  result: GroupActionResult;
  status?: number | null;
  /** Short fixed text built by our code, e.g. "2 tracking numbers". Never a response body. */
  summary: string;
  /** The values we sent (tracking numbers, order numbers, quantities, amounts). Never credentials. */
  detail?: Record<string, unknown> | null;
};

// Record one outbound WRITE to a buying group, shown on the order page. Never throws and never blocks the
// caller's flow beyond one insert: a logging failure must not change what the call did.
export async function recordGroupAction(input: GroupActionInput): Promise<void> {
  try {
    await prisma.groupAction.create({
      data: {
        userId: input.userId ?? null,
        group: input.group,
        action: input.action,
        orderId: input.orderId ?? null,
        reservationId: input.reservationId ?? null,
        commitmentId: input.commitmentId ?? null,
        source: input.source,
        result: input.result,
        status: input.status ?? null,
        summary: input.summary.slice(0, 300),
        detail: input.detail ? JSON.stringify(input.detail).slice(0, 4000) : null,
      },
    });
  } catch (e) {
    console.warn('[groupActionLog] failed to persist:', String(e).slice(0, 200));
  }
}
