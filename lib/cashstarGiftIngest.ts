// CashStar Best Buy e-gift mail (lib/cashstarGift.ts) into orders and pending cards. Pure: every effect is a dep.
//   receipt  -> one order (platform "Best Buy", the CashStar order number), created here and never by the generic importer,
//               which keys orders by digits only and would merge two letter-heavy CashStar numbers;
//   delivery -> pairs with the unique order placed seconds before (the delivery names no order), then stores the link and
//               a pending card. Gift mail stays in the inbox for 30 days, so every step is safe to run again.
// Counts only; nothing here returns, logs or throws a link.

import type { CashstarGiftMail } from './cashstarGift.ts';

export const BEST_BUY = 'Best Buy';
/** Delivery pairs with an order placed up to 15 minutes before it, or 5 after (clock skew). */
export const PAIR_BEFORE_MS = 15 * 60_000;
export const PAIR_AFTER_MS = 5 * 60_000;
/** The order's item text; the delivery pairs on its face value. */
export const cashstarItem = (face: number) => `Best Buy eGift Card $${face.toFixed(2)}`;

/** `loadRaw` re-reads the mail's raw message (for the receipt PDF); without it no receipt is saved. */
export type CashstarItem = { mail: CashstarGiftMail; owner: number | null; loadRaw?: () => Promise<Buffer | null> };
export type CashstarOrder = { id: number; orderedAt: Date };
export type CashstarGiftDeps = {
  orderExists: (userId: number, orderNumber: string) => Promise<boolean>;
  createOrder: (userId: number, o: { orderNumber: string; face: number; paid: number; at: Date; last4?: string }) => Promise<void>;
  /** Any stored link with this exact link, for any order. */
  linkStored: (link: string) => Promise<boolean>;
  /** The user's Best Buy orders with this cost and face text, ordered within the window, that have no link yet. */
  candidates: (userId: number, q: { face: number; paid: number; from: Date; to: Date }) => Promise<CashstarOrder[]>;
  storeCard: (orderId: number, face: number, link: string) => Promise<void>;
  /** Keeps the address the card was sent to on the link's order, unless that order has one. The capture fills it in on the card's page. */
  saveEmail: (userId: number, link: string, email: string) => Promise<void>;
  /** Saves the receipt PDF on the user's existing order, once. True when one was saved; false when there is no such order or it has one already. */
  saveReceipt: (userId: number, orderNumber: string, loadRaw: () => Promise<Buffer | null>) => Promise<boolean>;
};
export type CashstarCounts = { receipts: number; created: number; deliveries: number; stored: number; alreadyStored: number; noMatch: number; notMine: number; failed: number; receiptsSaved: number; receiptFailed: number };

/** The one candidate nearest the delivery, or null when there is none or two are equally near. */
export function nearestOrder(cands: readonly CashstarOrder[], at: Date): CashstarOrder | null {
  const d = (o: CashstarOrder) => Math.abs(o.orderedAt.getTime() - at.getTime());
  const sorted = [...cands].sort((a, b) => d(a) - d(b));
  return sorted.length && (sorted.length === 1 || d(sorted[0]) !== d(sorted[1])) ? sorted[0] : null;
}

export async function ingestCashstarGifts(
  items: readonly CashstarItem[],
  deps: CashstarGiftDeps,
  opts: { userId?: number | null } = {},
): Promise<CashstarCounts> {
  const c: CashstarCounts = { receipts: 0, created: 0, deliveries: 0, stored: 0, alreadyStored: 0, noMatch: 0, notMine: 0, failed: 0, receiptsSaved: 0, receiptFailed: 0 };
  const mine = (it: CashstarItem): it is CashstarItem & { owner: number } => {
    if (it.owner != null && (opts.userId == null || it.owner === opts.userId)) return true;
    c.notMine++;
    return false;
  };
  // Receipts first, so a delivery in the same batch finds its order.
  for (const it of items) {
    const m = it.mail;
    if (m.kind !== 'receipt') continue;
    c.receipts++;
    if (!mine(it)) continue;
    try {
      if (!(await deps.orderExists(it.owner, m.orderNumber))) {
        await deps.createOrder(it.owner, { orderNumber: m.orderNumber, face: m.face, paid: m.paid, at: new Date(m.at), ...(m.last4 ? { last4: m.last4 } : {}) });
        c.created++;
      }
    } catch { c.failed++; continue; } // the error text is not needed: count only
    // Own count: a receipt that cannot be saved never stops the orders or deliveries.
    if (it.loadRaw) {
      try { if (await deps.saveReceipt(it.owner, m.orderNumber, it.loadRaw)) c.receiptsSaved++; } catch { c.receiptFailed++; }
    }
  }
  for (const it of items) {
    const m = it.mail;
    if (m.kind !== 'delivery') continue;
    c.deliveries++;
    if (!mine(it)) continue;
    try {
      // Before pairing: a stored link must never pair to a second identical order.
      if (await deps.linkStored(m.link)) { c.alreadyStored++; if (m.to) await deps.saveEmail(it.owner, m.link, m.to); continue; }
      const at = new Date(m.at);
      // shortcut: one card per delivery; a multi-card order has no sample, so it finds no unique order and waits as noMatch (a mail with several links is kind 'other' and never reaches here).
      const order = nearestOrder(await deps.candidates(it.owner, { face: m.face, paid: m.paid, from: new Date(at.getTime() - PAIR_BEFORE_MS), to: new Date(at.getTime() + PAIR_AFTER_MS) }), at);
      if (!order) { c.noMatch++; continue; }
      await deps.storeCard(order.id, m.face, m.link);
      c.stored++;
      if (m.to) await deps.saveEmail(it.owner, m.link, m.to);
    } catch { c.failed++; }
  }
  return c;
}
