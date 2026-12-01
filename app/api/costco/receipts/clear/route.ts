import { reportRouteFailure } from '@/lib/escalationFailures';
import { isSafeReceiptBarcode } from '@/lib/costcoReceiptMatch';
import { prisma } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { linkedReceiptWhere } from '@/lib/costcoReceiptScope';
import { NextRequest } from 'next/server';
import { unlink } from 'fs/promises';
import { join } from 'path';

const FILES_DIR = '/data/files';

export async function POST(req: NextRequest) {
  try {
  const userId = await getSessionUserId();
  const body = await req.json().catch(() => ({})) as { all?: boolean };

  if (body.all) {
    // Unlink all receipts: delete their costco-receipt attachments and clear orderId
    const linked = await prisma.costcoReceipt.findMany({
      where: linkedReceiptWhere(userId),
      select: { id: true, transactionBarcode: true, orderId: true },
    });
    for (const r of linked) {
      if (!r.orderId || !isSafeReceiptBarcode(r.transactionBarcode)) continue;
      for (const ext of ['pdf', 'html', 'json']) {
        const filename = `costco-receipt-${r.transactionBarcode}.${ext}`;
        const att = await prisma.orderAttachment.findFirst({ where: { orderId: r.orderId, filename } });
        if (att) {
          await prisma.orderAttachment.delete({ where: { id: att.id } });
          await unlink(join(FILES_DIR, String(r.orderId), filename)).catch(() => {});
        }
      }
      await prisma.costcoReceipt.update({ where: { id: r.id }, data: { orderId: null } });
    }
    // Also delete unlinked ones
    const { count } = await prisma.costcoReceipt.deleteMany({ where: { orderId: null } });
    return Response.json({ unlinked: linked.length, deleted: count });
  }

  // Default: delete only unlinked receipts
  const { count } = await prisma.costcoReceipt.deleteMany({ where: { orderId: null } });
  return Response.json({ deleted: count });
  } catch (e) {
    reportRouteFailure('app/api/costco/receipts/clear/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
