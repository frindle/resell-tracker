// Helpers for the Costco receipt routes (kept free of Prisma/Next imports so they can be unit tested).

/**
 * Where-clause for the linked receipts the current user owns. CostcoReceipt has no userId column, so
 * ownership comes from the order it is linked to (same rule the other routes use: the resell_uid user,
 * or the unowned `userId: null` orders when nobody is signed in).
 */
export function linkedReceiptWhere(userId: number | null) {
  return { orderId: { not: null }, order: { is: userId ? { userId } : { userId: null } } };
}

/** UTC start/end of a receipt's YYYY-MM-DD day, or null when the date is empty or not a real date. */
export function receiptDayRange(transactionDate: string | null | undefined): { start: Date; end: Date } | null {
  if (!transactionDate || !/^\d{4}-\d{2}-\d{2}$/.test(transactionDate)) return null;
  const start = new Date(`${transactionDate}T00:00:00.000Z`);
  const end = new Date(`${transactionDate}T23:59:59.999Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null;
  return { start, end };
}
