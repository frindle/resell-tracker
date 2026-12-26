// A warehouse receipt the extension read off Costco's Orders & Purchases page: stored once, then the bank rows are matched again.
import { prisma } from './db';
import { parseCostcoReceiptText } from './costcoReceiptPage.ts';
import { runMatching } from './books/bank/service.ts';

/** stored: a new receipt. known: already here (never overwritten: it may be linked by hand). unreadable: no whole receipt in the text. */
export async function recordCostcoReceipt(userId: number, text: string): Promise<'stored' | 'known' | 'unreadable'> {
  const r = parseCostcoReceiptText(text);
  if (!r) return 'unreadable';
  const { transactionBarcode, transactionDate, warehouseName, total } = r;
  try {
    await prisma.costcoReceipt.create({ data: { transactionBarcode, transactionDate, warehouseName, total, receiptData: JSON.stringify(r) } });
  } catch (e) {
    if ((e as { code?: string }).code === 'P2002') return 'known';
    throw e;
  }
  await runMatching(userId).catch(e => console.error('[costco-receipt] matching failed:', String(e).slice(0, 160)));
  return 'stored';
}
