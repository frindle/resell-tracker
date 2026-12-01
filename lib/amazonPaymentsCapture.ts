// A captured "Your Payments" page: parse it, store the rows, and run the bank matching pass when something new arrived.
// A checkpoint / sign-in page stores nothing but a fixed reason (setting amazon_payments_status) and is not retried.
import { prisma, upsertSetting } from './db';
import { parseAmazonPayments, type PaymentsReason } from './amazonPayments.ts';
import { runMatching } from './books/bank/service.ts';

export const PAYMENTS_STATUS_SETTING = 'amazon_payments_status';
export const PAYMENTS_SOURCE = 'extension-page';

export type PaymentsResult = { rows: number; added: number; skipped: number; reason: PaymentsReason | null };

export async function recordPaymentsPage(userId: number, html: string, now = new Date()): Promise<PaymentsResult> {
  const p = parseAmazonPayments(html, now);
  const status = JSON.stringify({ at: now.toISOString(), reason: p.reason, rows: p.rows.length });
  await upsertSetting(userId, PAYMENTS_STATUS_SETTING, status);
  if (!p.rows.length) return { rows: 0, added: 0, skipped: p.skipped, reason: p.reason };
  const { count } = await prisma.amazonCharge.createMany({
    data: p.rows.map(r => ({ userId, ...r, source: PAYMENTS_SOURCE })), skipDuplicates: true,
  });
  if (count > 0) await runMatching(userId).catch(e => console.error('[amazon-payments] matching failed:', String(e).slice(0, 160)));
  return { rows: p.rows.length, added: count, skipped: p.skipped, reason: null };
}
