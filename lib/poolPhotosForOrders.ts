import { prisma } from '@/lib/db';
import { movePhotosToPool } from '@/lib/unassignedMove';
import { FILES_DIR, UNASSIGNED_DIR } from '@/lib/unassignedPhotos';

/**
 * Same as the single-order delete does before removing an order: its photos
 * rejoin the unassigned pool, whose files live in UNASSIGNED_DIR. Without the
 * move the rows lose their order but the files stay in the old order folder,
 * so the pool serves 404s.
 */
export async function poolPhotosForOrders(orderIds: number[], userId: number | null): Promise<void> {
  for (const orderId of orderIds) {
    if (userId != null) await prisma.orderAttachment.updateMany({ where: { orderId, userId: null }, data: { userId } });
    const photos = await prisma.orderAttachment.findMany({ where: { orderId }, select: { filename: true } });
    await movePhotosToPool(photos.map(p => p.filename), orderId, { filesDir: FILES_DIR, unassignedDir: UNASSIGNED_DIR });
  }
}
