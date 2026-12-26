// A Costco warehouse receipt as Orders & Purchases shows it (the receipt window's visible text) -> the stored receipt shape.
// Pure. The member number and the card line are never kept.
import { brandMentions } from './cardBrand.ts';
import { costcoReceiptNumber } from './books/match.ts';
import type { ReceiptData, ReceiptItem } from './costcoReceipt.ts';

export const COSTCO_RECEIPT_MAX_TEXT = 40_000;

/** Gift card packs start at $25; a smaller line is something else with the brand's name on it. */
const GIFT_MIN_CENTS = 2000;
const MONEY = String.raw`(-?)\$?(\d[\d,]*\.\d{2})(-?)`;
const ITEM = new RegExp(String.raw`^(?:E )?(\d+) (.+?) ${MONEY}(?: ([A-Z]))?$`);
const QTY = /^(\d+) @ \$?(\d[\d,]*\.\d{2})$/;

const amount = (minus: string, digits: string, after: string) => (minus || after ? -1 : 1) * Number(digits.replace(/,/g, ''));

/** The receipt, or null when the text has no whole receipt (no receipt number or no TOTAL). */
export function parseCostcoReceiptText(text: string): (ReceiptData & { transactionDate: string }) | null {
  const lines = text.split(/\r?\n/).map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const barcode = lines.map(l => l.replace(/\s/g, '').match(/(?<!\d)21\d{21}(?!\d)/)?.[0]).find(n => costcoReceiptNumber(n) != null);
  const rc = costcoReceiptNumber(barcode);
  if (!barcode || !rc) return null;
  const labelled = (re: RegExp) => {
    for (const l of lines) { const m = l.match(re); if (m) return amount(m[1], m[2], m[3]); }
    return null;
  };
  const total = labelled(new RegExp(String.raw`^\W*TOTAL:? ${MONEY}$`, 'i'));
  if (total == null || total === 0) return null;
  const itemArray: ReceiptItem[] = [];
  let qty: { unit: number; price: number } | null = null;
  for (const l of lines) {
    if (/^\W*SUBTOTAL\b/i.test(l)) break; // the items end here
    const q = l.match(QTY);
    if (q) { qty = { unit: Number(q[1]), price: Number(q[2].replace(/,/g, '')) }; continue; }
    const m = l.match(ITEM);
    if (!m) continue;
    itemArray.push({ itemNumber: m[1], itemDescription01: m[2], amount: amount(m[3], m[4], m[5]), unit: qty?.unit ?? 1, itemUnitPriceAmount: qty?.price ?? null, taxFlag: m[6] ?? null });
    qty = null;
  }
  return {
    warehouseName: `#${rc.warehouse}`, transactionDate: rc.day, transactionBarcode: barcode, total,
    subTotal: labelled(new RegExp(String.raw`^\W*SUBTOTAL:? ${MONEY}$`, 'i')), taxes: labelled(new RegExp(String.raw`^\W*TAX:? ${MONEY}$`, 'i')), itemArray,
  };
}

export type ReceiptGift = { name: string; cents: number };

/** The lines of a stored receipt that look like gift cards: a card brand's name, "GC" or "gift". `known`: brands already in the tracker. */
export function receiptGifts(receipt: Pick<ReceiptData, 'itemArray'> | null, known: readonly string[]): ReceiptGift[] {
  const out: ReceiptGift[] = [];
  for (const i of Array.isArray(receipt?.itemArray) ? receipt.itemArray : []) {
    const name = [i?.itemDescription01, i?.itemDescription02].filter(Boolean).join(' ').trim(), c = Math.round((Number(i?.amount) || 0) * 100);
    if (c < GIFT_MIN_CENTS || name.startsWith('/')) continue; // "/123456" is a discount on that item
    if (/\bGC\b|\bGIFT/i.test(name) || brandMentions([{ text: name }], known).length) out.push({ name, cents: c });
  }
  return out;
}
