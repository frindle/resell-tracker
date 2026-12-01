import { prisma } from '@/lib/db';
import { receiptDayRange } from '@/lib/costcoReceiptScope';
import { getSessionUserId } from '@/lib/auth';
import { resolveExtensionUserId } from '@/lib/extensionAuth';
import { NextRequest } from 'next/server';
import type { ReceiptData } from '@/lib/costcoReceipt';
import { writeFile, mkdir } from 'fs/promises';
import { join } from 'path';
import { generateReceiptPdf } from '@/lib/costcoReceipt';
import { pickReceiptOrder, normalizeReceiptNumber, isSafeReceiptBarcode } from '@/lib/costcoReceiptMatch';

const FILES_DIR = '/data/files';

async function linkReceiptToOrder(
  receipt: { id: number; transactionBarcode: string; transactionDate?: string | null; receiptData: string },
  orderId: number,
) {
  const data = JSON.parse(receipt.receiptData) as ReceiptData;
  const orderDir = join(FILES_DIR, String(orderId));
  await mkdir(orderDir, { recursive: true });

  const filename = `costco-receipt-${receipt.transactionBarcode}.pdf`;
  const originalName = `Costco Receipt ${data.transactionDate ?? receipt.transactionBarcode}.pdf`;
  const mimeType = 'application/pdf';

  const pdfBuffer = await generateReceiptPdf(data);
  await writeFile(join(orderDir, filename), pdfBuffer);

  const existingAtt = await prisma.orderAttachment.findFirst({ where: { orderId, filename } });
  await prisma.costcoReceipt.update({ where: { id: receipt.id }, data: { orderId } });
  if (!existingAtt) {
    await prisma.orderAttachment.create({
      data: { orderId, filename, originalName, mimeType },
    });
  }
}

// POST /api/costco/receipts — import receipts from extension
export async function POST(req: NextRequest) {
  const sessionUid = await getSessionUserId();
  const userId = resolveExtensionUserId(req, sessionUid);
  const body = await req.json() as { receipts?: ReceiptData[] } | ReceiptData[];

  // Accept both old (bare array) and new ({ receipts }) shapes
  let receipts: ReceiptData[];
  if (Array.isArray(body)) {
    receipts = body;
  } else {
    receipts = body.receipts ?? [];
  }

  if (!Array.isArray(receipts)) return new Response('Expected receipts array', { status: 400 });

  let linked = 0;
  let unlinked = 0;
  let skipped = 0;

  for (const receipt of receipts) {
    // The barcode is used in a file name: refuse anything that is not plain characters.
    if (!isSafeReceiptBarcode(receipt?.transactionBarcode)) { skipped++; continue; }
    const existing = await prisma.costcoReceipt.findUnique({ where: { transactionBarcode: receipt.transactionBarcode } });
    if (existing?.orderId) { skipped++; continue; }

    const upserted = await prisma.costcoReceipt.upsert({
      where: { transactionBarcode: receipt.transactionBarcode },
      update: { receiptData: JSON.stringify(receipt), warehouseName: receipt.warehouseName, total: receipt.total },
      create: {
        transactionBarcode: receipt.transactionBarcode,
        transactionDate: receipt.transactionDate ?? receipt.transactionDateTime?.split('T')[0] ?? '',
        warehouseName: receipt.warehouseName,
        total: receipt.total,
        receiptData: JSON.stringify(receipt),
      },
    });

    // Fetch candidate orders by orderNumber matching barcode or normalized barcode
    const candidates = await prisma.order.findMany({
      where: {
        ...(userId ? { userId } : { userId: null }),
        OR: [
          { orderNumber: upserted.transactionBarcode },
          { orderNumber: normalizeReceiptNumber(upserted.transactionBarcode) },
        ],
      },
      select: { id: true, orderNumber: true },
    });

    const pickResult = pickReceiptOrder(receipt.transactionBarcode, candidates);

    if (pickResult.kind === 'match') {
      try {
        await linkReceiptToOrder(upserted as typeof upserted & { transactionDate?: string | null; receiptData: string }, pickResult.orderId);
        linked++;
      } catch (e) {
        console.error('[receipts] auto-link failed', e);
        unlinked++;
      }
    } else {
      unlinked++;
    }
  }

  return Response.json({ linked, unlinked, skipped });
}

// GET /api/costco/receipts — list unlinked receipts
export async function GET() {
  const userId = await getSessionUserId();
  const receipts = await prisma.costcoReceipt.findMany({
    where: { orderId: null },
    orderBy: { transactionDate: 'desc' },
    select: { id: true, transactionBarcode: true, transactionDate: true, warehouseName: true, total: true },
  });

  // For each unlinked receipt, find candidate orders by date
  const withCandidates = await Promise.all(receipts.map(async r => {
    const range = receiptDayRange(r.transactionDate);
    const candidates = await prisma.order.findMany({
      where: {
        ...(userId ? { userId } : { userId: null }),
        OR: [
          { orderNumber: r.transactionBarcode },
          // A receipt with no usable date can still match by barcode.
          ...(range ? [{ orderDate: { gte: range.start, lte: range.end } }] : []),
        ],
      },
      select: { id: true, platform: true, orderNumber: true, itemDescription: true },
    });
    return { ...r, candidates };
  }));

  return Response.json(withCandidates);
}
