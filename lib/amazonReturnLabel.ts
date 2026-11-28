import { LABEL_PART_ROLES, labelImageType, type LabelPart, type LabelPartRole } from './returnLabelBundle.ts';

// The pure side of POST /api/extension/return-label: what the extension may send, checked without a database.

export const MAX_LABEL_PART_BYTES = 5 * 1024 * 1024;
export const MAX_LABEL_PARTS = 6;

export type ReturnLabelRequest = { orderId: number; rmaId: string; returnTracking: string | null; parts: LabelPart[] };
export type ReturnLabelCheck = { ok: true; value: ReturnLabelRequest } | { ok: false; error: string };

/** Amazon's two return-label tracking shapes: UPS 1Z, or a 12-22 digit number (USPS / FedEx). */
export const isReturnTracking = (s: string): boolean => /^1Z[0-9A-Z]{16}$/.test(s) || /^\d{12,22}$/.test(s);

export const amazonLabelSourceKey = (rmaId: string): string => `return-label:amazon:${rmaId}`;

export const amazonLabelOriginalName = (orderNumber: string | null | undefined): string =>
  `amazon-return-label-${String(orderNumber ?? '').replace(/[^\d-]/g, '') || 'order'}.pdf`;

export function validateReturnLabelBody(body: unknown): ReturnLabelCheck {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const fail = (error: string): ReturnLabelCheck => ({ ok: false, error });
  if (typeof b.orderId !== 'number' || !Number.isInteger(b.orderId) || b.orderId < 1) return fail('orderId must be a positive integer');
  if (b.store !== 'amazon') return fail('store must be amazon');
  if (typeof b.rmaId !== 'string' || !/^[A-Za-z0-9]{6,40}$/.test(b.rmaId)) return fail('rmaId is not valid');
  if (!Array.isArray(b.parts) || b.parts.length < 1 || b.parts.length > MAX_LABEL_PARTS) return fail(`parts must be 1-${MAX_LABEL_PARTS}`);
  const parts: LabelPart[] = [];
  for (const raw of b.parts as unknown[]) {
    const p = (raw && typeof raw === 'object' ? raw : {}) as { role?: unknown; data?: unknown };
    if (typeof p.role !== 'string' || !(LABEL_PART_ROLES as readonly string[]).includes(p.role)) return fail('part role must be label, slip or hazmat');
    if (typeof p.data !== 'string') return fail('part data must be base64 text');
    // Check the text length first so an oversize part is never decoded.
    if (p.data.length > Math.ceil(MAX_LABEL_PART_BYTES / 3) * 4 + 4) return fail('part is too large');
    const bytes = Buffer.from(p.data, 'base64');
    if (bytes.length === 0) return fail('part is empty');
    if (bytes.length > MAX_LABEL_PART_BYTES) return fail('part is too large');
    if (!labelImageType(bytes)) return fail('part is not a GIF, PNG or JPEG');
    parts.push({ role: p.role as LabelPartRole, bytes });
  }
  if (!parts.some(p => p.role === 'label')) return fail('at least one label part is required');
  const t = typeof b.returnTracking === 'string' ? b.returnTracking.replace(/\s+/g, '').toUpperCase() : '';
  return { ok: true, value: { orderId: b.orderId, rmaId: b.rmaId, returnTracking: isReturnTracking(t) ? t : null, parts } };
}
