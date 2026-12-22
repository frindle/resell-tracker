// A captured "Your Payments" page: parse it, store the rows, and run the bank matching pass when something new arrived.
// A checkpoint / sign-in page stores nothing but a fixed reason (setting amazon_payments_status) and is not retried.
import { prisma, upsertSetting } from './db';
import { parseAmazonPayments, type PaymentsReason } from './amazonPayments.ts';
import { runMatching } from './books/bank/service.ts';

export const PAYMENTS_STATUS_SETTING = 'amazon_payments_status';
export const PAYMENTS_SOURCE = 'extension-page';
/** The last readable page that gave no rows (encrypted, lib/secrets.ts), so the parser can be fixed against the real layout. */
export const PAYMENTS_MISS_SETTING = 'amazon_payments_last_miss';

export type PaymentsResult = { rows: number; added: number; skipped: number; unsigned: number; unreadCard: number; reason: PaymentsReason | null };

export async function recordPaymentsPage(userId: number, html: string, now = new Date()): Promise<PaymentsResult> {
  const p = parseAmazonPayments(html, now);
  const status = JSON.stringify({ at: now.toISOString(), reason: p.reason, rows: p.rows.length, skipped: p.skipped, unsigned: p.unsigned, unreadCard: p.unreadCard });
  await upsertSetting(userId, PAYMENTS_STATUS_SETTING, status);
  if (!p.rows.length && (p.reason === 'no-rows' || p.reason === 'layout')) await upsertSetting(userId, PAYMENTS_MISS_SETTING, html);
  if (!p.rows.length) return { rows: 0, added: 0, skipped: p.skipped, unsigned: p.unsigned, unreadCard: p.unreadCard, reason: p.reason };
  // One by one: SQLite has no skipDuplicates; the unique key makes a repeated row a no-op.
  let count = 0;
  for (const r of p.rows) {
    try { await prisma.amazonCharge.create({ data: { userId, ...r, source: PAYMENTS_SOURCE } }); count++; }
    catch (e) { if ((e as { code?: string }).code !== 'P2002') throw e; }
  }
  if (count > 0) await runMatching(userId).catch(e => console.error('[amazon-payments] matching failed:', String(e).slice(0, 160)));
  return { rows: p.rows.length, added: count, skipped: p.skipped, unsigned: p.unsigned, unreadCard: p.unreadCard, reason: null };
}
