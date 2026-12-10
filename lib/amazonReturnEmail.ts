// Amazon's "Return request confirmed" email. It has no attachment: the label sits on a logged-in Amazon page,
// so this only reads what the extension needs to fetch it (the contract and RMA ids) plus the facts shown on the
// return. Pure; queueing and saving are lib/amazonReturnLabelDb.ts.

import { htmlToText } from './emailParse.ts';

export type AmazonReturn = {
  orderNumber: string | null;
  contractId: string;
  rmaId: string;
  labelUrl: string;
  dropOffBy: string | null; // YYYY-MM-DD
  carrier: 'UPS' | 'USPS' | 'FedEx' | null;
  reason: string | null;
  refundSubtotal: number | null;
  qrImageUrl: string | null; // https QR image from the email's HTML part, when it carries one
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RMA = /^[A-Za-z0-9]+$/;
const ORDER_NO = /\b\d{3}-\d{7}-\d{7}\b/;
const PREP_LINK = /https?:\/\/[^\s"'<>)]*amazon\.com\/spr\/returns\/prep\?[^\s"'<>)]+/gi;
const WRAPPED_LINK = /https?:\/\/[^\s"'<>)]*amazon\.com\/gp\/r\.html\?[^\s"'<>)]+/gi;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

type Ids = { contractId: string; rmaId: string; orderId: string | null };

function idsFromPrepLink(link: string): Ids | null {
  try {
    const q = new URL(link.replace(/&amp;/g, '&')).searchParams;
    const contractId = q.get('contractId') ?? '';
    const rmaId = q.get('rmaId') ?? '';
    if (!UUID.test(contractId) || !RMA.test(rmaId)) return null;
    const orderId = q.get('orderId') ?? '';
    return { contractId: contractId.toLowerCase(), rmaId, orderId: ORDER_NO.test(orderId) ? orderId : null };
  } catch {
    return null;
  }
}

// The text part holds the prep link as written; the HTML part wraps it in a redirect whose U= is the real link.
function findIds(s: string): Ids | null {
  for (const m of s.match(PREP_LINK) ?? []) {
    const ids = idsFromPrepLink(m);
    if (ids) return ids;
  }
  for (const m of s.match(WRAPPED_LINK) ?? []) {
    try {
      const inner = new URL(m.replace(/&amp;/g, '&')).searchParams.get('U');
      const ids = inner && /\/spr\/returns\/prep\?/i.test(inner) ? idsFromPrepLink(inner) : null;
      if (ids) return ids;
    } catch { /* not a URL: try the next */ }
  }
  return null;
}

const htmlToPlain = (html: string): string => htmlToText(html).replace(/\s+/g, ' ');

/** "Drop off by Mon, Feb 1" names no year: the first such day on or after the day the email came. */
function dropOffDate(text: string, receivedAt: Date): string | null {
  const m = /Drop\s*off by\s+(?:[A-Za-z]{3,9},?\s+)?([A-Za-z]{3,9})\.?\s+(\d{1,2})\b/i.exec(text);
  if (!m) return null;
  const month = MONTHS.indexOf(m[1].slice(0, 3).toLowerCase());
  const day = Number(m[2]);
  if (month < 0 || day < 1 || day > 31 || Number.isNaN(receivedAt.getTime())) return null;
  const from = Date.UTC(receivedAt.getUTCFullYear(), receivedAt.getUTCMonth(), receivedAt.getUTCDate());
  // Up to 4 years on, so Feb 29 finds a leap year.
  for (let year = receivedAt.getUTCFullYear(); year <= receivedAt.getUTCFullYear() + 4; year++) {
    const t = Date.UTC(year, month, day);
    if (new Date(t).getUTCMonth() !== month) continue; // Feb 30 and the like
    if (t >= from) return new Date(t).toISOString().slice(0, 10);
  }
  return null;
}

function carrierOf(text: string): AmazonReturn['carrier'] {
  const m = /Drop\s*off location\s+(.{0,80}?)(?=\s*Item\(s\)|$)/i.exec(text);
  const where = m?.[1] ?? '';
  if (/\bUSPS\b/i.test(where)) return 'USPS';
  if (/\bUPS\b/i.test(where)) return 'UPS';
  if (/\bFed\s?Ex\b/i.test(where)) return 'FedEx';
  return null;
}

const decodeEntities = (s: string): string => s
  .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

// Tolerant: any attribute order, single/double/no quotes, line wraps inside the tag. The real markup is unknown.
export function qrImageUrlFromHtml(html: string): string | null {
  for (const tag of html.match(/<img\b[^>]*>/gi) ?? []) {
    const attr = (name: string): string => {
      const m = new RegExp(`[\\s/"']${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(tag);
      return decodeEntities(m?.[1] ?? m?.[2] ?? m?.[3] ?? '').trim();
    };
    const src = attr('src');
    let u: URL;
    try { u = new URL(src); } catch { continue; }
    if (u.protocol !== 'https:') continue;
    const host = u.hostname.toLowerCase();
    const byAlt = /qr code/i.test(attr('alt'));
    const byHost = host.endsWith('.amazonaws.com') && /qr/i.test(u.hostname + u.pathname + u.search);
    if (byAlt || byHost) return u.href;
  }
  return null;
}

export function parseAmazonReturnEmail(
  e: { subject: string; body: string; html?: string; receivedAt: Date },
): AmazonReturn | null {
  if (!/^\s*return request confirmed/i.test(e.subject)) return null;
  const ids = findIds(e.body) ?? (e.html ? findIds(e.html) : null);
  if (!ids) return null;
  const text = e.body.trim() ? e.body : htmlToPlain(e.html ?? '');
  const reason = /Reason for return:\s*(.+?)(?=\s+(?:Cancel return|Return label|Print label|Return summary)\b|$)/im.exec(text)?.[1].trim();
  const refund = /Refund subtotal\s*\$?\s*([\d,]+(?:\.\d{1,2})?)/i.exec(text)?.[1];
  return {
    orderNumber: ids.orderId ?? ORDER_NO.exec(text)?.[0] ?? null,
    contractId: ids.contractId,
    rmaId: ids.rmaId,
    labelUrl: `https://www.amazon.com/spr/returns/label/${ids.contractId}?rmaId=${ids.rmaId}`,
    dropOffBy: dropOffDate(text, e.receivedAt),
    carrier: carrierOf(text),
    reason: reason || null,
    refundSubtotal: refund ? Number(refund.replace(/,/g, '')) : null,
    qrImageUrl: e.html ? qrImageUrlFromHtml(e.html) : null,
  };
}
