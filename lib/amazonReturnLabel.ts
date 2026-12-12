import { LABEL_PART_ROLES, labelImageType, type LabelPart, type LabelPartRole } from './returnLabelBundle.ts';

// The pure side of POST /api/extension/return-label: what the extension may send, checked without a database.

export const MAX_LABEL_PART_BYTES = 5 * 1024 * 1024;
export const MAX_LABEL_PARTS = 6;

/** The QR drop-off format: a page PDF (a print of the return page) and the QR code image. */
export const MAX_PAGE_PDF_BYTES = 15 * 1024 * 1024;

/**
 * kind 'label': a printable label, bundled from `parts` into one PDF.
 * kind 'qr': a store drop-off, with the QR image (`qr`) and, when the browser could print it, the page PDF (`page`).
 */
export type ReturnLabelRequest = {
  orderId: number; rmaId: string; returnTracking: string | null; parts: LabelPart[];
  kind: 'label' | 'qr'; qr: Buffer | null; page: Buffer | null;
};
export type ReturnLabelCheck = { ok: true; value: ReturnLabelRequest } | { ok: false; error: string };

/** Amazon's two return-label tracking shapes: UPS 1Z, or a 12-22 digit number (USPS / FedEx). */
export const isReturnTracking = (s: string): boolean => /^1Z[0-9A-Z]{16}$/.test(s) || /^\d{12,22}$/.test(s);

export const amazonLabelSourceKey = (rmaId: string): string => `return-label:amazon:${rmaId}`;

/** The QR image's key: the page's key plus a suffix, so the two attachments dedupe on their own. */
export const amazonQrSourceKey = (rmaId: string): string => `${amazonLabelSourceKey(rmaId)}:qr`;

const orderDigits = (orderNumber: string | null | undefined): string => String(orderNumber ?? '').replace(/[^\d-]/g, '') || 'order';
export const amazonQrPdfOriginalName = (orderNumber: string | null | undefined): string => `Amazon return ${orderDigits(orderNumber)} - QR drop-off.pdf`;
export const amazonQrImageOriginalName = (orderNumber: string | null | undefined, ext = 'png'): string => `Amazon return ${orderDigits(orderNumber)} - QR code.${ext}`;

const hasPdfMagic = (b: Buffer): boolean => b.length >= 5 && b.subarray(0, 5).toString('latin1') === '%PDF-';

export const amazonLabelOriginalName = (orderNumber: string | null | undefined): string =>
  `amazon-return-label-${String(orderNumber ?? '').replace(/[^\d-]/g, '') || 'order'}.pdf`;

export function validateReturnLabelBody(body: unknown): ReturnLabelCheck {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const fail = (error: string): ReturnLabelCheck => ({ ok: false, error });
  if (typeof b.orderId !== 'number' || !Number.isInteger(b.orderId) || b.orderId < 1) return fail('orderId must be a positive integer');
  if (b.store !== 'amazon') return fail('store must be amazon');
  if (typeof b.rmaId !== 'string' || !/^[A-Za-z0-9]{6,40}$/.test(b.rmaId)) return fail('rmaId is not valid');
  if (!Array.isArray(b.parts) || b.parts.length < 1 || b.parts.length > MAX_LABEL_PARTS) return fail(`parts must be 1-${MAX_LABEL_PARTS}`);
  const t = typeof b.returnTracking === 'string' ? b.returnTracking.replace(/\s+/g, '').toUpperCase() : '';
  const returnTracking = isReturnTracking(t) ? t : null;
  const isQr = (b.parts as unknown[]).some(r => { const role = (r as { role?: unknown } | null)?.role; return role === 'qr' || role === 'page'; });
  if (isQr) return validateQrParts(b.orderId, b.rmaId, returnTracking, b.parts as unknown[]);
  const parts: LabelPart[] = [];
  for (const raw of b.parts as unknown[]) {
    const p = (raw && typeof raw === 'object' ? raw : {}) as { role?: unknown; data?: unknown };
    if (typeof p.role !== 'string' || !(LABEL_PART_ROLES as readonly string[]).includes(p.role)) return fail('part role must be label, slip, hazmat, qr or page');
    const bytes = decodePart(p.data, MAX_LABEL_PART_BYTES);
    if (typeof bytes === 'string') return fail(bytes);
    if (!labelImageType(bytes)) return fail('part is not a GIF, PNG or JPEG');
    parts.push({ role: p.role as LabelPartRole, bytes });
  }
  if (!parts.some(p => p.role === 'label')) return fail('at least one label part is required');
  return { ok: true, value: { orderId: b.orderId, rmaId: b.rmaId, returnTracking, parts, kind: 'label', qr: null, page: null } };
}

/** Base64 text to bytes, or the 400 message. The length is checked before decoding. */
function decodePart(data: unknown, maxBytes: number): Buffer | string {
  if (typeof data !== 'string') return 'part data must be base64 text';
  if (data.length > Math.ceil(maxBytes / 3) * 4 + 4) return 'part is too large';
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length === 0) return 'part is empty';
  if (bytes.length > maxBytes) return 'part is too large';
  return bytes;
}

function validateQrParts(orderId: number, rmaId: string, returnTracking: string | null, raw: unknown[]): ReturnLabelCheck {
  const fail = (error: string): ReturnLabelCheck => ({ ok: false, error });
  let qr: Buffer | null = null;
  let page: Buffer | null = null;
  for (const r of raw) {
    const p = (r && typeof r === 'object' ? r : {}) as { role?: unknown; data?: unknown };
    if (p.role !== 'qr' && p.role !== 'page') return fail('qr parts cannot be mixed with label parts');
    if (p.role === 'qr') {
      if (qr) return fail('only one qr part is allowed');
      const bytes = decodePart(p.data, MAX_LABEL_PART_BYTES);
      if (typeof bytes === 'string') return fail(bytes);
      if (!labelImageType(bytes)) return fail('qr part is not a GIF, PNG or JPEG');
      qr = bytes;
    } else {
      if (page) return fail('only one page part is allowed');
      const bytes = decodePart(p.data, MAX_PAGE_PDF_BYTES);
      if (typeof bytes === 'string') return fail(bytes);
      if (!hasPdfMagic(bytes)) return fail('page part is not a PDF');
      page = bytes;
    }
  }
  if (!qr && !page) return fail('a qr or page part is required');
  return { ok: true, value: { orderId, rmaId, returnTracking, parts: [], kind: 'qr', qr, page } };
}
