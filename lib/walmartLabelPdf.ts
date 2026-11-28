import { createHash } from 'node:crypto';
import { simpleParser } from 'mailparser';

// The prepaid label PDF of a Walmart return-label email. Pure pieces (which attachment is the label, the
// duplicate key, when to skip) live here; the disk and DB writes are lib/walmartReturnLabelDb.ts.

export type LabelPdfMeta = { filename: string; size: number };
type Att = { contentType?: string; filename?: string; size?: number; content?: Buffer };

/**
 * A PDF by type or by .pdf name, never an image. Walmart sends the label as `document/pdf`, which is not
 * a registered type, so the name and the odd types count too.
 */
export function isPdfAttachment(a: { contentType?: string; filename?: string }): boolean {
  const type = String(a.contentType ?? '').toLowerCase().split(';')[0].trim();
  if (type.startsWith('image/')) return false;
  if (type === 'application/pdf' || type === 'document/pdf' || type === 'application/x-pdf') return true;
  return /\.pdf$/i.test(String(a.filename ?? '').trim());
}

/** The PDF attachments of a parsed message, in order, with a name (an unnamed one is `label-<n>.pdf`). */
export function pickLabelPdfs<T extends Att>(attachments: readonly T[] | undefined): (T & { filename: string })[] {
  const out: (T & { filename: string })[] = [];
  for (const a of attachments ?? []) {
    if (!isPdfAttachment(a)) continue;
    out.push({ ...a, filename: a.filename?.trim() || `label-${out.length + 1}.pdf` });
  }
  return out;
}

export const labelPdfMeta = (picked: readonly { filename: string; size?: number; content?: Buffer }[]): LabelPdfMeta[] =>
  picked.map(p => ({ filename: p.filename, size: p.size ?? p.content?.length ?? 0 }));

/** Same email, same file: one key however many polls see it. */
export const labelSourceKey = (emailId: string | number, filename: string): string => `email-label:${emailId}:${filename}`;

export const labelOriginalName = (orderNumber: string | null | undefined, n = 0): string =>
  `walmart-return-label-${String(orderNumber ?? '').replace(/[^\w-]/g, '') || 'order'}${n ? `-${n + 1}` : ''}.pdf`;

export const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

/** Why a label is not saved again: this email's file is on the order already, or the same bytes are. Null = save it. */
export function labelSkipReason(
  existing: readonly { sourceKey: string | null; contentSha256: string | null }[],
  sourceKey: string,
  contentSha256?: string,
): 'source' | 'content' | null {
  if (existing.some(e => e.sourceKey === sourceKey)) return 'source';
  if (contentSha256 && existing.some(e => e.contentSha256 === contentSha256)) return 'content';
  return null;
}

/** One label's bytes out of a raw message, by file name; null when it is not there. */
export async function extractLabelPdf(raw: Buffer, filename: string): Promise<Buffer | null> {
  const parsed = await simpleParser(raw);
  const hit = pickLabelPdfs(parsed.attachments).find(a => a.filename === filename);
  return hit?.content ?? null;
}
