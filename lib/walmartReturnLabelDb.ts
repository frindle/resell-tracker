import { prisma } from '@/lib/db';
import { writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { orderDigits, pickReturnRowForLabel } from '@/lib/walmartReturnLabel';
import { labelSourceKey, labelOriginalName, labelSkipReason, sha256 } from '@/lib/walmartLabelPdf';
import { sniffUpload, MAX_UPLOAD_BYTES } from '@/lib/uploadSniff';
import type { ParsedEmailOrder } from '@/lib/emailMessage';

const FILES_DIR = '/data/files';

/** Re-reads the email's raw message and returns one attachment's bytes (null: gone). */
export type LoadPdf = (email: ParsedEmailOrder, filename: string) => Promise<Buffer | null>;

// Saves the email's label PDFs on the order, once each (by source key, then by bytes). The email stays in
// the inbox, so every poll comes here; the key check comes before any download.
async function saveLabelPdfs(
  email: ParsedEmailOrder, order: { id: number; userId: number | null; orderNumber: string | null }, loadPdf: LoadPdf,
): Promise<number> {
  const pdfs = email.returnLabel?.labelPdfs ?? [];
  let saved = 0;
  for (const [i, pdf] of pdfs.entries()) {
    const sourceKey = labelSourceKey(email.uid ?? email.messageId, pdf.filename);
    const existing = () => prisma.orderAttachment.findMany({
      where: { orderId: order.id, OR: [{ sourceKey }, { contentSha256: { not: null } }] },
      select: { sourceKey: true, contentSha256: true },
    });
    if (labelSkipReason(await existing(), sourceKey)) continue;
    const buf = await loadPdf(email, pdf.filename);
    if (!buf || buf.length === 0 || buf.length > MAX_UPLOAD_BYTES || sniffUpload(buf)?.mime !== 'application/pdf') continue;
    const contentSha256 = sha256(buf);
    if (labelSkipReason(await existing(), sourceKey, contentSha256)) continue;
    const filename = `${randomUUID()}.pdf`;
    const orderDir = join(FILES_DIR, String(order.id));
    await mkdir(orderDir, { recursive: true });
    await writeFile(join(orderDir, filename), buf);
    await prisma.orderAttachment.create({
      data: {
        orderId: order.id, userId: order.userId, filename, originalName: labelOriginalName(order.orderNumber, i),
        mimeType: 'application/pdf', contentSha256, sourceKey,
      },
    });
    saved++;
  }
  return saved;
}

// Fills OrderReturn.returnTracking from Walmart return-label emails (lib/walmartReturnLabel.ts) and saves the
// label PDF on the order. Safe on every poll: a number already stored, or an ambiguous label, changes
// nothing, and a PDF is saved once. One email failing never stops the rest. Logs counts only.
export async function applyWalmartReturnLabels(
  emails: readonly ParsedEmailOrder[], opts: { loadPdf?: LoadPdf } = {},
): Promise<{ seen: number; filled: number; labels: number }> {
  let seen = 0;
  let filled = 0;
  let labels = 0;
  let failed = 0;
  for (const e of emails) {
    const label = e.returnLabel;
    if (!label) continue;
    seen++;
    try {
      const digits = orderDigits(label.orderNumber);
      if (digits.length < 8) continue;
      const orders = await prisma.order.findMany({
        where: { platform: 'Walmart', orderNumber: { contains: digits } },
        select: { id: true, userId: true, orderNumber: true, returns: { select: { id: true, status: true, returnTracking: true } } },
      });
      const exact = orders.filter(o => orderDigits(o.orderNumber) === digits);
      if (exact.length !== 1) continue;
      if (opts.loadPdf && label.labelPdfs?.length) labels += await saveLabelPdfs(e, exact[0], opts.loadPdf).catch(() => { failed++; return 0; });
      const pick = pickReturnRowForLabel(exact[0].returns, label.trackingNumbers);
      if (!pick) continue;
      await prisma.orderReturn.update({ where: { id: pick.id }, data: { returnTracking: pick.tracking } });
      filled++;
    } catch {
      failed++;
    }
  }
  if (seen) console.log(`[walmart-return-label] seen=${seen} filled=${filled} labels=${labels}${failed ? ` failed=${failed}` : ''}`);
  return { seen, filled, labels };
}
