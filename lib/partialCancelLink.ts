import type { Prisma } from '@/app/generated/prisma/client';
import type { PartialLine } from '@/lib/cancelReducePlan';

type Db = Prisma.TransactionClient;

/**
 * Cuts `units` off the link a partial cancel names, inside the caller's transaction. Returns how many
 * rows changed (1 when the link was still as read). A BigSky link that is lowered is no longer an
 * automatic one; a BigSky link the tracking auto-linker made and that goes away entirely marks its
 * commitment dismissed, as unlinking it by hand does, so the next run does not link it again.
 */
export async function cutPartialLink(tx: Db, line: PartialLine, units: number, bigSkyAutoLinked: boolean): Promise<number> {
  const left = line.quantity - units;
  const where = { id: line.linkId, quantity: line.quantity };
  if (line.group === 'BuyingGroup') {
    return (left > 0 ? await tx.orderCommitmentLink.updateMany({ where, data: { quantity: left } }) : await tx.orderCommitmentLink.deleteMany({ where })).count;
  }
  if (line.group === 'BFMR') {
    return (left > 0 ? await tx.orderBfmrLink.updateMany({ where, data: { quantity: left } }) : await tx.orderBfmrLink.deleteMany({ where })).count;
  }
  const n = left > 0
    ? await tx.orderBigSkyLink.updateMany({ where, data: { quantity: left, autoLinked: false } })
    : await tx.orderBigSkyLink.deleteMany({ where });
  if (left <= 0 && n.count === 1 && bigSkyAutoLinked) {
    await tx.bigSkyCommitment.update({ where: { id: line.targetId }, data: { autoLinkDismissedAt: new Date() } });
  }
  return n.count;
}
