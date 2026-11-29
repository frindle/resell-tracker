// Receipts for bloom-ledger cost entries. Pure: what file the ledger accepts, which stored attachment of an order is its
// receipt, and the text of the receipt generated from the order when it has none. The PDF itself is lib/darkbloomReceiptPdf.ts.
import { chargeCents, lineText, type ItemLine, type PurchaseOrder } from './darkbloomPurchase.ts';
import { sniffUpload } from './uploadSniff.ts';

/** The ledger's limit for one receipt file (bloom_accounting_receipts.MAX_BYTES). */
export const LEDGER_RECEIPT_MAX_BYTES = 10 * 1024 * 1024;
/** The types the ledger takes: PDF, JPEG, PNG, HEIC, WebP. */
export const LEDGER_RECEIPT_TYPES = ['application/pdf', 'image/jpeg', 'image/png', 'image/heic', 'image/webp'] as const;
export const RECEIPT_ACCEPT = '.pdf,.jpg,.jpeg,.png,.heic,.webp,application/pdf,image/jpeg,image/png,image/heic,image/webp';

export type ReceiptCheck = { ok: true; mime: string; ext: string } | { ok: false; error: string };

/** Whether these bytes are a receipt the ledger takes. The type comes from the bytes, never from the file name. */
export function checkReceiptBytes(buf: Uint8Array): ReceiptCheck {
  if (buf.length === 0) return { ok: false, error: 'the receipt file is empty' };
  if (buf.length > LEDGER_RECEIPT_MAX_BYTES) return { ok: false, error: 'the receipt file is over 10 MB' };
  const t = sniffUpload(buf);
  if (!t || !(LEDGER_RECEIPT_TYPES as readonly string[]).includes(t.mime)) return { ok: false, error: 'the receipt must be a PDF, JPEG, PNG, HEIC or WebP file' };
  return { ok: true, mime: t.mime, ext: t.ext };
}

export type AttachmentInfo = { id: number; mimeType: string; filename: string; receipt: boolean | null; ocrKind: string | null };

/**
 * The stored attachments of an order that are receipts, best first: the ones marked as a receipt (or that OCR took for one),
 * never one marked "not a receipt", and only a type the ledger takes. Lowest id first.
 */
export function receiptAttachments<T extends AttachmentInfo>(atts: readonly T[]): T[] {
  return atts
    .filter(a => a.receipt !== false && (a.receipt === true || a.ocrKind === 'receipt') && (LEDGER_RECEIPT_TYPES as readonly string[]).includes(a.mimeType.toLowerCase()))
    .sort((x, y) => x.id - y.id);
}

export type ReceiptDoc = { title: string; head: string[]; items: string[]; totals: { label: string; cents: number }[]; footer: string };

/** The receipt generated from an order that has no receipt of its own: what the tracker knows, nothing it does not. */
export function orderReceiptDoc(o: PurchaseOrder, lines: readonly ItemLine[]): ReceiptDoc {
  const head = [
    `Merchant: ${o.platform}`,
    `Order: ${o.orderNumber ?? `#${o.id}`}`,
    `Order date: ${o.orderDate}`,
    ...(o.cardLast4 && /^\d{4}$/.test(o.cardLast4) ? [`Paid with card ending ${o.cardLast4}`] : []),
  ];
  const totals: { label: string; cents: number }[] = [];
  const c = (d: number | null) => Math.round((d ?? 0) * 100);
  if (o.subtotalAmount != null && o.taxAmount != null) {
    totals.push({ label: 'Subtotal', cents: c(o.subtotalAmount) }, { label: 'Tax', cents: c(o.taxAmount) });
  } else {
    totals.push({ label: 'Items', cents: c(o.cost) });
    if (o.shippingCost) totals.push({ label: 'Shipping', cents: c(o.shippingCost) });
    if (o.taxAmount) totals.push({ label: 'Tax', cents: c(o.taxAmount) });
  }
  totals.push({ label: 'Total charged', cents: chargeCents(o) });
  return {
    title: 'Order record', head, items: lines.map(lineText), totals,
    footer: 'Generated from the order record in the tracker; the merchant sent no receipt file.',
  };
}

export const centsText = (c: number) => `${c < 0 ? '-' : ''}$${(Math.abs(c) / 100).toFixed(2)}`;
