// Best Buy e-gift cards sold by CashStar (bestbuygiftcards@cashstar.com). Two emails arrive about seconds apart:
//   receipt:  "Here is your Best Buy e-gift card receipt": the order number, face value, amount paid, payment last 4, no link;
//   delivery: "Here is your e-gift cards from Best Buy": the view link (a bearer secret) and the same amounts, no order number.
// Any other CashStar mail (the self-service login mail also holds a secret link) is kind 'other' and acted on by nobody.
// Pure, no I/O. The link passes through memory and the encrypted link table only; nothing here logs it.

/** The stored form of a view link. One rule everywhere: https, this host, a token, exactly one trailing slash. */
export const CASHSTAR_LINK_RE = /^https:\/\/bestbuy\.cashstar\.com\/gift-card\/view\/[A-Za-z0-9_-]+\/$/;
const VIEW_RE = /https?:\/\/bestbuy\.cashstar\.com\/gift-card\/view\/([A-Za-z0-9_-]+)\/?/gi;
/** For lib/emailMessage.ts: cuts any CashStar secret link (view or self-service login) out of the snippet the browser sees. */
export const CASHSTAR_URL_RE = /https?:\/\/[a-z0-9.-]*cashstar\.com\/(?:gift-card\/view|self_service\/login)\/[^\s)>"'\]]*/gi;

export type CashstarGiftMail =
  | { kind: 'receipt'; orderNumber: string; face: number; paid: number; at: string; last4?: string }
  /** `to`: the address the card was sent to, which the gift card page asks for (personal data, never logged). */
  | { kind: 'delivery'; link: string; face: number; paid: number; at: string; to?: string }
  | { kind: 'other'; at: string };

const money = (s: string) => Math.round(parseFloat(s.replace(/,/g, '')) * 100) / 100;
/** A mail from a cashstar.com address (the envelope domain does not matter). Only the address counts: the one in <>, else the whole text; never the display name. */
export const isCashstarSender = (from: string) =>
  /^[^@\s<>]+@(?:[a-z0-9-]+\.)*cashstar\.com$/i.test((/<([^<>]*)>\s*$/.exec(from.trim())?.[1] ?? from).trim());

export function parseCashstarGiftMail(a: { from: string; html: string; text: string; at: string; to?: string | null }): CashstarGiftMail | null {
  if (!isCashstarSender(a.from)) return null;
  const all = `${a.html}\n${a.text}`.replace(/&amp;/g, '&');
  const text = a.text.replace(/\s+/g, ' ');
  const face = /\bAmount:\s*\$([\d,]+\.\d{2})/i.exec(text)?.[1];
  const paid = /\bYou Paid:\s*\$([\d,]+\.\d{2})/i.exec(text)?.[1];
  if (!face || !paid) return { kind: 'other', at: a.at };
  const tokens = new Set([...all.matchAll(VIEW_RE)].map(m => m[1]));
  // shortcut: a delivery with several different links (a multi-card order) is left alone, it needs a person.
  if (tokens.size === 1) return { kind: 'delivery', link: `https://bestbuy.cashstar.com/gift-card/view/${[...tokens][0]}/`, face: money(face), paid: money(paid), at: a.at, ...(a.to ? { to: a.to } : {}) };
  const orderNumber = /\border\s+number:\s*([A-Za-z0-9-]{6,40})\b/i.exec(text)?.[1];
  if (!tokens.size && orderNumber) {
    const last4 = /(?:X{4}[- ]?){3}(\d{4})\b/i.exec(all)?.[1];
    return { kind: 'receipt', orderNumber, face: money(face), paid: money(paid), at: a.at, ...(last4 ? { last4 } : {}) };
  }
  return { kind: 'other', at: a.at };
}
