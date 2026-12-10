// Order-email parsing and routing for the shared order inbox. Pure, no I/O:
// lib/emailSync.ts fetches the messages and calls these.
//
// One inbox takes order mail for every tracker user, two ways:
//   - sent straight to it, or to an alias that forwards to it (To/Delivered-To
//     names the alias), or
//   - forwarded by hand from a user's own mailbox (the forwarder is the outer
//     From, and the retailer's message sits under a "Forwarded message" block).
// Each user lists their addresses in Import › Email Routing; routeEmail picks
// the user whose address the mail was sent to or forwarded from.

import { firstSafeOrderLink } from './amazonOrderLink.ts';
import { isFedExNumber } from './carrier.ts';
import { isPayPalSender, parsePayPalReceipt, type PayPalReceipt } from './paypalReceipt.ts';

export type EmailPlatform = 'Amazon' | 'Walmart' | 'BuyingGroup' | 'Costco' | 'Lenovo' | 'Unknown';
// 'payment' is a PayPal receipt: it says which card paid, not what was ordered.
// 'action-needed' is a store asking the owner a question ("keep or cancel your order"): it never changes the order.
export type EmailKind = 'ordered' | 'shipped' | 'delivered' | 'cancelled' | 'refund' | 'delayed' | 'payment' | 'action-needed' | 'other';

// BFMR mails from buyformeretail.com as well as bfmr.com (its payment emails come from the former).
export const GROUP_SENDER = /@(?:[a-z0-9-]+\.)*(?:bigskybuyers|buyinggroup|bfmr|buyformeretail)\.com$/i;

/** True when any address is a buying group's (or a subdomain's). */
export function isGroupSender(addresses: readonly string[]): boolean {
  return addresses.some(a => GROUP_SENDER.test(a.trim()));
}

// ---------------------------------------------------------------------------
// Addresses
// ---------------------------------------------------------------------------

const ADDRESS_RE = /[a-z0-9._%+'-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;

/** Every email address in `s`, lower case, each once, in order. */
export function emailAddresses(s: string | null | undefined): string[] {
  const out: string[] = [];
  for (const m of String(s ?? '').matchAll(ADDRESS_RE)) {
    const a = m[0].toLowerCase().replace(/^[.'-]+|[.'-]+$/g, '');
    if (a && !out.includes(a)) out.push(a);
  }
  return out;
}

// addy.io rewrites a sender as a reverse alias, alias+local=domain@alias-domain.
const REVERSE_ALIAS_RE = /\b[a-z0-9._%-]+\+([a-z0-9._%+-]+)=([a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,})@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\b/gi;

/** `s` with each addy.io reverse alias replaced by the real sender's address. */
export function unwrapReverseAlias(s: string): string {
  return String(s ?? '').replace(REVERSE_ALIAS_RE, '$1@$2');
}

// ---------------------------------------------------------------------------
// Forwarded messages
// ---------------------------------------------------------------------------

export type ForwardedPart = {
  from: string;
  to: string;
  subject: string;
  date: string;
  body: string;
};

const FWD_SUBJECT_RE = /^\s*(?:(?:fwd?|fw)\s*:\s*)+/i;

/** Subject without any leading Fwd:/Fw:/FW: prefixes. */
export function stripFwdPrefix(subject: string): string {
  return String(subject ?? '').replace(FWD_SUBJECT_RE, '').trim();
}

// Lines that start a forwarded block in the common mail clients.
const FWD_MARKERS = [
  /^-{2,}\s*Forwarded message\s*-{2,}\s*$/i, // Gmail
  /^Begin forwarded message:\s*$/i, // Apple Mail
  /^-{2,}\s*Original Message\s*-{2,}\s*$/i, // Outlook (older), Thunderbird
  /^={2,}\s*Forwarded message\s*={2,}\s*$/i,
  /^_{10,}\s*$/, // Outlook: a rule of underscores above the header block
];

const HEADER_LINE_RE = /^\s*[*>]*\s*(From|Date|Sent|Subject|To|Cc|Reply-To)\s*[*]*\s*:\s*[*]*\s*(.*)$/i;

function parseHeaderBlock(lines: string[], start: number): { headers: Record<string, string>; end: number } | null {
  let i = start;
  while (i < lines.length && lines[i].trim() === '') i++;
  const headers: Record<string, string> = {};
  let n = 0;
  for (; i < lines.length; i++) {
    const m = lines[i].match(HEADER_LINE_RE);
    if (!m) break;
    const key = m[1].toLowerCase() === 'sent' ? 'date' : m[1].toLowerCase();
    if (!(key in headers)) headers[key] = m[2].trim();
    n++;
  }
  // A real header block names who sent it and at least one other field.
  if (!headers.from || n < 2) return null;
  return { headers, end: i };
}

/**
 * The retailer's message inside a forward, or null when `text` is not a
 * forward. Looks for a client's forward marker first; failing that, a message
 * whose subject starts with Fwd:/Fw: and whose text has a From:/Subject:
 * header block.
 */
export function unwrapForwarded(text: string, subject: string): ForwardedPart | null {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const take = (start: number) => {
    const block = parseHeaderBlock(lines, start);
    if (!block) return null;
    const h = block.headers;
    return {
      from: h.from ?? '',
      to: [h.to, h.cc].filter(Boolean).join(', '),
      subject: stripFwdPrefix(h.subject ?? ''),
      date: h.date ?? '',
      body: lines.slice(block.end).join('\n').trim(),
    };
  };
  for (let i = 0; i < lines.length; i++) {
    if (FWD_MARKERS.some(re => re.test(lines[i].trim()))) {
      const part = take(i + 1);
      if (part) return part;
    }
  }
  if (FWD_SUBJECT_RE.test(subject ?? '')) {
    for (let i = 0; i < lines.length; i++) {
      if (/^\s*[*>]*\s*From\s*[*]*\s*:/i.test(lines[i])) {
        // Some clients (Tuta) put Date: above From:, with no marker line.
        let start = i;
        while (start > 0 && HEADER_LINE_RE.test(lines[start - 1])) start--;
        const part = take(start);
        if (part) return part;
      }
    }
  }
  return null;
}

/**
 * A forwarded header block's date: RFC 2822, "Nov 13, 2026, 22:30" (Tuta) or
 * "Sat, Nov 13, 2026 at 10:30 PM" (Gmail). With no zone it is read as the
 * server's local time. Null when it does not parse.
 */
export function parseHeaderDate(s: string): Date | null {
  const t = String(s ?? '')
    .replace(/\s+at\s+(?=\d)/i, ' ')
    .replace(/(\d)(?:st|nd|rd|th)\b/gi, '$1')
    .replace(/(\d{4}),\s*(?=\d{1,2}:\d{2})/, '$1 ')
    .trim();
  if (!t) return null;
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? null : d;
}

// addy.io's banner at the top of mail it forwards: "To: alias (Created ...)",
// "From: sender", "Actions: Deactivate | Block email | Block domain", and
// sometimes "Removed N tracking pixels".
const ADDY_ACTIONS_RE = /^\s*Actions:\s*Deactivate\b/i;
const ADDY_PIXELS_RE = /^\s*Removed \d+ tracking pixels?\b/i;

function stripAddyBanner(body: string): string {
  const lines = body.split('\n');
  const actions = lines.slice(0, 10).findIndex(l => ADDY_ACTIONS_RE.test(l));
  if (actions < 0) return body;
  let i = actions + 1;
  while (i < lines.length && (lines[i].trim() === '' || ADDY_PIXELS_RE.test(lines[i]))) i++;
  return lines.slice(i).join('\n').trim();
}

// ---------------------------------------------------------------------------
// What the email is about
// ---------------------------------------------------------------------------

export function detectPlatform(from: string, subject: string): EmailPlatform {
  const f = String(from ?? '').toLowerCase();
  const s = String(subject ?? '').toLowerCase();
  if (f.includes('amazon') || s.includes('amazon')) return 'Amazon';
  if (f.includes('walmart') || s.includes('walmart')) return 'Walmart';
  if (f.includes('buyinggroup') || f.includes('buying group') || s.includes('buying group')) return 'BuyingGroup';
  if (f.includes('costco') || s.includes('costco')) return 'Costco';
  if (f.includes('lenovo')) return 'Lenovo';
  return 'Unknown';
}

// A store asking the owner to answer: the order is not changed by the email, only by the answer.
// Tight on purpose: each shape is a question or a deadline, never a plain status.
// "Do you still want it?" asks about the order or item. "Do you still need help with your order?" and "let us know if you need
// anything else" are customer-service closers, not a keep-or-cancel question.
const STILL_WANT_SRC = String.raw`\bdo you still (?:want|need|wish)(?: to (?:keep|cancel|receive|get|proceed with))?\s+(?:it|them|this|that|these|those|the|your|an?|any)\b`;
// "If we don't hear from you by Dec 6": a deadline on an answer.
const HEAR_FROM_YOU_SRC = String.raw`\b(?:if|unless) we (?:do not|don.t|haven.t|have not) (?:hear|receive|get)\b[^.?!]{0,20}\bfrom you\b`;
const LET_US_KNOW_SRC = String.raw`\blet(?:ting)? us know if you(?:'d| would)? (?:(?:still )?(?:want|wish)\b|like to (?:keep|cancel)\b)`;
const ACTION_NEEDED_RE = new RegExp([
  String.raw`(?<!\bno (?:(?:further|additional) )?)\baction (?:is )?(?:needed|required)\b`,
  String.raw`\bresponse (?:is )?(?:needed|required)\b`,
  String.raw`\bkeep or cancel\b`,
  String.raw`\bcancel or keep\b`,
  STILL_WANT_SRC,
  String.raw`\bconfirm (?:that )?you (?:still )?(?:want|need|wish)\b`,
  String.raw`\b(?:respond|reply|response|answer) (?:is )?(?:needed )?by\b`,
  LET_US_KNOW_SRC,
].join('|'), 'i');

/**
 * Body wording that asks the owner to answer. Stricter than the subject's: a cancel email's own text says
 * "cancel" in places that are not a question, so only a keep-or-cancel question or a reply deadline counts.
 */
const ACTION_NEEDED_BODY_RE = new RegExp([
  String.raw`\bkeep or cancel\b`, String.raw`\bcancel or keep\b`, STILL_WANT_SRC,
  String.raw`\bconfirm (?:that )?you (?:still )?(?:want|need|wish)\b`,
  String.raw`\b(?:respond|reply|response|answer) (?:is )?(?:needed )?by\b`,
  LET_US_KNOW_SRC,
  HEAR_FROM_YOU_SRC,
  String.raw`(?<!\bno (?:(?:further|additional) )?)\baction (?:is )?(?:needed|required)\b`,
  String.raw`\bresponse (?:is )?(?:needed|required)\b`,
].join('|'), 'i');

/** What happened to the order, from the subject. Most specific first. `store` false (buying-group mail) never gives 'action-needed'. */
export function emailKind(subject: string, store = true): EmailKind {
  const head = subjectHead(subject);
  // A stated cancel in the subject wins over the ask ("Action required: your order has been cancelled").
  if (store && ACTION_NEEDED_RE.test(head) && !cancelStated(head, '')) return 'action-needed';
  return emailKindOf(head);
}

/** True when the subject asks the owner to answer (even if it also states a cancel). */
export function subjectAsks(subject: string): boolean {
  return ACTION_NEEDED_RE.test(subjectHead(subject));
}

/** The event part of a subject: no quoted item titles, and only the status prefix when there is one. */
function subjectHead(subject: string): string {
  const s = stripFwdPrefix(subject).toLowerCase();
  // Cancel/refund words count only outside the item title: a quoted title, or
  // whatever follows a status prefix ("Shipped: Sony Noise Cancelling...",
  // "Arrived: Return to Monkey Island..."), names the item, not the event.
  const unquoted = s.replace(/["“][^"”]*["”]/g, ' ');
  const status = unquoted.match(/^(?:ordered|shipped|delivered|arrived|out for delivery|delivery estimate update)\b[^:]{0,20}:/);
  return status ? status[0] : unquoted;
}

function emailKindOf(head: string): EmailKind {
  if (/\bcancel(?:l?ed|l?ations?|s)?\b/.test(head)) return 'cancelled';
  // Walmart's pickup notices ("Return pickup confirmation: ...", "Reminder: Your return will be picked up tomorrow")
  // are about a return in progress, not a refund. The label email path (walmartReturnLabel) reads them on its own.
  if (/\breturn pick-?up\b|\breturn will be picked up\b/.test(head)) return 'other';
  if (/\brefund|\breturn(?:s|ed)?\b/.test(head)) return 'refund';
  // Only the event part is read (head), never the item title: "Ordered: Delayed Gratification" is an order.
  // Walmart: "Your delivery is delayed"; Amazon: "Delivery estimate update: <category>".
  // "Shipped ... delayed" still carries the shipment's tracking, so it stays 'shipped'.
  if (/\bdelayed\b|^delivery estimate update\b/.test(head) && !/\bshipped\b|\bhas shipped\b/.test(head)) return 'delayed';
  // Walmart's delivered email is subject "Arrived: Your <item>... +N item".
  if (/\bdelivered\b|^arrived\s*:/.test(head)) return 'delivered';
  if (/\bshipped\b|\bon (?:its|the) way\b|\bout for delivery\b|\bshipment\b|\bhas shipped\b|\barriving\b/.test(head)) return 'shipped';
  // Costco's "Manage Your Order" is a gift-delivery notice with no figures.
  if (/\bmanage your order\b/.test(head)) return 'other';
  if (/\bordered\b|\border confirm|\bthanks for your order|\bthank you for your order|\byour order\b|\border (?:placed|received)\b|\byour .*order\b/.test(head)) return 'ordered';
  return 'other';
}

/**
 * Item title from the subject: quoted, e.g. Ordered: "Echo Dot" and 2 more
 * items, or Amazon's newer Ordered 3 items: Laptops.
 */
export function itemFromSubject(subject: string): string {
  const s = stripFwdPrefix(subject);
  const m = s.match(/["“]([^"”]{2,})["”]/);
  if (!m) {
    const n = s.match(/^ordered:?\s*(\d+)\s+items?\s*:\s*(.+)$/i);
    if (n) return `${n[2].trim()} (${n[1]} items)`;
    return itemFromArrivedSubject(s) || itemFromCancelSubject(s);
  }
  const title = m[1].trim().replace(/\.{3}$|…$/, '').trim();
  const more = s.slice((m.index ?? 0) + m[0].length).match(/and\s+(\d+)\s+more\s+items?/i);
  return more ? `${title} (+${more[1]} more)` : title;
}

/**
 * Cancellation subjects: Amazon's "2 items cancelled successfully: Gaming
 * Consoles" (a category) and Walmart's "Canceled: delivery of HP 14-inch
 * HD... +1 item" / "Canceled: Widget Pro 15.6-inch... +1 item" (a title the
 * subject cuts short; the body's image text has the whole name).
 */
export function itemFromCancelSubject(subject: string): string {
  // Capped and collapsed first: long runs of spaces made the patterns below slow.
  const s = stripFwdPrefix(subject).replace(/\s+/g, ' ').trim().slice(0, 300);
  const a = s.match(/^(\d+)\s+items?\s+cancel+ed(?:\s+successfully)?\s*:\s*(.+)$/i);
  if (a) return NOT_AN_ITEM_RE.test(a[2]) ? '' : `${a[2].trim()} (${a[1]} items)`;
  const w = s.match(/^cancel+ed\s*:\s*(?:delivery\s+of\s+)?(.+?)\s*(?:\.{3}|…)?\s*(?:\+\s*(\d+)\s+items?)?$/i);
  if (!w) return '';
  const name = w[1].replace(/\s*(?:\.{3}|…)\s*$/, '').trim();
  if (name.length < 3 || NOT_AN_ITEM_RE.test(name)) return '';
  return w[2] ? `${name} (+${w[2]} more)` : name;
}

/** Walmart's delivered subject: "Arrived: Your <title>... +N item" (the title is cut short). */
export function itemFromArrivedSubject(subject: string): string {
  const s = stripFwdPrefix(subject).replace(/\s+/g, ' ').trim().slice(0, 300);
  const m = s.match(/^arrived\s*:\s*(?:your\s+)?(.+?)\s*(?:\.{3}|…)?\s*(?:\+\s*(\d+)\s+items?)?$/i);
  if (!m) return '';
  const name = m[1].replace(/\s*(?:\.{3}|…)\s*$/, '').trim();
  if (name.length < 3 || NOT_AN_ITEM_RE.test(name)) return '';
  return m[2] ? `${name} (+${m[2]} more)` : name;
}

// A subject like "Canceled: Order #123" names an order, not an item.
const NOT_AN_ITEM_RE = /\border\b|#\s*\d/i;

/**
 * Item names from product images' alt text: Walmart's order, cancellation
 * and delivery emails give each product image alt="quantity 2 item <title>".
 * The title is not in the email's text.
 */
export function itemFromImageAlts(html: string): string {
  const items: { name: string; qty: number }[] = [];
  for (const m of String(html ?? '').matchAll(/<img\b[^>]{0,2000}?\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    const alt = decodeEntities(m[1] ?? m[2] ?? '').trim();
    const q = alt.match(/^quantity\s+(\d{1,3})\s+items?\s+(.{3,})$/i);
    if (!q) continue;
    const name = q[2].trim();
    if (!items.some(i => i.name === name)) items.push({ name, qty: parseInt(q[1], 10) });
  }
  return summarizeItems(items);
}

/**
 * Item names from the body's order table, for retailers whose subject names
 * no item. Lenovo lists rows under an ITEM ... TOTAL PRICE header: name, part
 * number, delivery line, quantity, price. Costco lists each item as: name,
 * "Item", item number, "Price", price, "Quantity", quantity.
 */
export function itemFromBody(platform: EmailPlatform, body: string): string {
  if (platform !== 'Lenovo' && platform !== 'Costco') return '';
  // Soft hyphens and zero-width marks pad Costco's figures (and Amazon's preheader).
  const lines = String(body ?? '').replace(/[­͏​-‏‪-‮⁠﻿]/g, '')
    .split('\n').map(l => l.trim()).filter(Boolean);
  if (platform === 'Costco') return summarizeItems(costcoItems(lines));
  const head = lines.findIndex(l => /(?:^|\s)total price$/i.test(l));
  if (head < 0) return '';
  const items: { name: string; qty: number }[] = [];
  let name = '';
  let qty = 1;
  for (const l of lines.slice(head + 1)) {
    if (/^(?:billing|shipping|payment) details:?$|^sub ?total:?$/i.test(l)) break;
    if (!name) { name = l; qty = 1; continue; }
    if (/^\d{1,3}$/.test(l)) { qty = parseInt(l, 10); continue; }
    if (/^\$[\d,]+\.\d{2}$/.test(l)) { items.push({ name, qty }); name = ''; }
  }
  return summarizeItems(items);
}

function costcoItems(lines: readonly string[]): { name: string; qty: number }[] {
  const items: { name: string; qty: number }[] = [];
  for (let i = 1; i + 1 < lines.length; i++) {
    if (!/^item$/i.test(lines[i]) || !/^\d{5,}$/.test(lines[i + 1])) continue;
    let qty = 1;
    for (let j = i + 2; j + 1 < Math.min(lines.length, i + 8); j++) {
      if (/^quantity$/i.test(lines[j]) && /^\d{1,3}$/.test(lines[j + 1])) { qty = parseInt(lines[j + 1], 10); break; }
    }
    // The text part follows the name with its product link: "Name (https://...)".
    const name = decodeEntities(lines[i - 1]).replace(/\s*\((?:https?:\/\/|www\.)[^)]*\)\s*$/i, '').trim();
    if (name) items.push({ name, qty });
  }
  return items;
}

function summarizeItems(items: readonly { name: string; qty: number }[]): string {
  if (!items.length) return '';
  const [first] = items;
  return `${first.name}${first.qty > 1 ? ` (x${first.qty})` : ''}${items.length > 1 ? ` (+${items.length - 1} more)` : ''}`;
}

const ORDER_PATTERNS: RegExp[] = [
  // Amazon: 123-1234567-1234567
  /\b(\d{3}-\d{7}-\d{7})\b/,
  // Walmart and others: 10+ digits after # or "order"
  /(?:#|order\s*(?:number|#|no\.?)?[\s:]*)(\d{10,})/i,
  // Generic: "order number ABC123" — must contain a digit
  /order\s*(?:id|number|#|no\.?)[\s:#]*([A-Z0-9-]*\d[A-Z0-9-]{5,})/i,
  // Lenovo: "Your order K000000001 is arriving soon"
  /\b[Oo]rder\s+([A-Z]{1,3}\d{7,})\b/,
];

export function extractOrderNumber(text: string): string {
  for (const re of ORDER_PATTERNS) {
    const m = String(text ?? '').match(re);
    if (m) return m[1];
  }
  return '';
}

const money = (s: string) => parseFloat(s.replace(/,/g, ''));

/**
 * The order's total charge. Labelled totals first (grand, then order, then a
 * bare "Total" that is not a subtotal). Only an order email falls back to the
 * first dollar figure, since shipping and delivery notes rarely carry a total.
 */
export function extractCost(text: string, kind: EmailKind): number {
  const t = String(text ?? '');
  const labelled = [
    /grand\s+total[^\d$]{0,40}\$\s*([\d,]+\.\d{2})/i,
    /order\s+total[^\d$]{0,40}\$\s*([\d,]+\.\d{2})/i,
    /(?<![a-z])(?<!sub[\s-]*)total(?:\s+charged|\s+amount)?[^\d$a-z]{0,40}\$\s*([\d,]+\.\d{2})/i,
    /amount\s+charged[^\d$]{0,40}\$\s*([\d,]+\.\d{2})/i,
  ];
  for (const re of labelled) {
    const m = t.match(re);
    if (m) return money(m[1]);
  }
  if (kind === 'ordered') {
    const m = t.match(/\$\s*([\d,]+\.\d{2})/);
    if (m) return money(m[1]);
  }
  return 0;
}

// A labelled dollar figure: the label, up to 40 characters with no digit, $ or letter, then the amount.
// A minus sign or parentheses around it are allowed (discount lines); the value is returned unsigned.
function labelledAmount(t: string, label: string): number | null {
  const m = t.match(new RegExp(`(?<![a-z])${label}[^\\d$a-z]{0,40}\\(?-?\\s*\\$\\s*-?\\s*([\\d,]+\\.\\d{2})`, 'i'));
  return m ? money(m[1]) : null;
}

/**
 * Costco order email: what the merchandise cost after its discounts, before tax and shipping (the base for the
 * Costco Executive reward, lib/costcoReward.ts). Subtotal less Discount / Instant Savings. When the tax is shown and
 * only the Subtotal itself adds up to the Total (it was already after the discount), the Subtotal is used as is.
 * Null when there is no Subtotal or the figure cannot be right (more than the Total).
 */
export function costcoMerchandiseSubtotal(text: string, total: number): number | null {
  const t = String(text ?? '');
  const sub = labelledAmount(t, '(?:merchandise\\s+|item\\s+)?sub[\\s-]*total');
  if (sub == null) return null;
  const disc = labelledAmount(t, '(?:discounts?|instant\\s+savings|member\\s+savings|savings)') ?? 0;
  let base = sub - disc;
  const tax = labelledAmount(t, '(?:sales\\s+|estimated\\s+)?tax(?:es)?');
  if (total > 0 && tax != null && disc > 0) {
    const ship = labelledAmount(t, 'shipping(?:\\s*(?:&|and)\\s*handling)?') ?? 0;
    const near = (x: number) => Math.abs(x - total) <= 0.02;
    if (!near(base + tax + ship) && near(sub + tax + ship)) base = sub;
  }
  if (base < 0 || (total > 0 && base > total + 0.01)) return null;
  return Math.round(base * 100) / 100;
}

/** Address block after "Ship to" / "Shipping to" / "Delivered to", one line per comma. */
// A line that starts the next part of the email, not more of the address.
const NOT_ADDRESS_LINE = /^(order|item|qty|quantity|total|subtotal|grand|payment|paid|arriving|estimated|delivery|deliver|ship|view|manage|track|return|sold by|seller|price|tax|\$)/i;

// Amazon's newer order email has no label, just "Name - City, ST" above "Order #".
const AMAZON_SHORT_ADDRESS_RE = /^[ \t]*([^\n]{1,60}?\s-\s[^,\n]{2,40},\s*[A-Z]{2})[ \t]*\n+[ \t]*[Oo]rder\s*#/m;

// Walmart's order email has no label either: one line, "street, [unit,] city, ST, ZIP, USA".
// It must start with a house number and end with a state and ZIP.
const ONE_LINE_ADDRESS_RE = /^[ \t>]*(\d[^\n,]{3,60}(?:,[^\n,]{1,40}){1,3},[ \t]*[A-Z]{2},?[ \t]*\d{5}(?:-\d{4})?(?:,[ \t]*USA)?)[ \t]*$/m;

export function extractShippingAddress(text: string): string {
  const t = String(text ?? '');
  // A label in a sentence ("ship to"), or a heading on its own line (Lenovo's "Shipping Details:").
  const m = /(?:\bship(?:ping|ped)?\s+to\b|\bdeliver(?:y|ed|ing)\s+to\b)\s*:?[ \t]*/i.exec(t)
    ?? /^[ \t]*shipping\s+(?:details|address)[ \t]*:?[ \t]*$/im.exec(t);
  if (!m) return (t.match(AMAZON_SHORT_ADDRESS_RE) ?? t.match(ONE_LINE_ADDRESS_RE))?.[1].trim() ?? '';
  const lines = t.slice(m.index + m[0].length).split('\n').map(l => l.trim());
  const out: string[] = [];
  for (let i = 0; i < lines.length && out.length < 4; i++) {
    const l = lines[i];
    if (!l) {
      // HTML mail converted to text puts blank lines between the address
      // lines; two in a row, or one before anything was read past the
      // label line, still count as the same block.
      if (out.length && !lines[i + 1]) break;
      continue;
    }
    if (out.length && (NOT_ADDRESS_LINE.test(l) || l.endsWith(':'))) break;
    if (l.length < 3) break;
    out.push(l);
    if (/\b\d{5}(?:-\d{4})?\b/.test(l)) break; // ZIP ends the address
  }
  return out.join(', ');
}

// Carrier numbers the import route treats as real tracking (see isRealTracking
// in app/api/import/route.ts). Bare 12–15 digit FedEx numbers are left out:
// too many order and phone numbers look the same.
const TRACKING_RES = [/\bTBA\d{10,}\b/g, /\b1Z[A-Z0-9]{16}\b/g, /\b9\d{19,21}\b/g];

export function extractTrackingNumbers(text: string): string[] {
  const out: string[] = [];
  const t = String(text ?? '').toUpperCase();
  for (const re of TRACKING_RES) {
    for (const m of t.matchAll(re)) if (!out.includes(m[0])) out.push(m[0]);
  }
  return out;
}

// Fields some retailers only put in links: Lenovo's shipping email names its
// order only in the AfterShip "order-number=" link, and carrier links carry
// the tracking number. Long values (Lenovo's encrypted orderNumber=) are not
// order numbers.
const URL_RE = /https?:\/\/[^\s"'<>)\]]+/gi;
const ORDER_PARAM_RE = /[?&](?:order[-_]?(?:number|num|no|id))=([A-Za-z0-9-]{6,24})(?:&|#|$)/i;
const CARRIER_LINK_RE = /track|\bups\b|ups\.com|fedex|usps|dhl|ontrac|lasership/i;

function linkUrls(text: string): string[] {
  const out: string[] = [];
  for (const m of String(text ?? '').matchAll(URL_RE)) {
    let u = m[0].replace(/&amp;/g, '&');
    try { u = decodeURIComponent(u); } catch { /* keep as written */ }
    out.push(u);
  }
  return out;
}

export function orderNumberFromLinks(text: string): string {
  for (const u of linkUrls(text)) {
    const m = u.match(ORDER_PARAM_RE);
    if (m && /\d/.test(m[1]) && !/^[0-9a-f]{16,}$/i.test(m[1])) return m[1];
  }
  return '';
}

/**
 * A safe link to the order's detail page in an Amazon email (https, an
 * amazon.com host, an order-details path, this email's own order number), or
 * ''. See lib/amazonOrderLink.ts.
 */
export function amazonOrderLink(body: string, orderNumber: string): string {
  const hit = firstSafeOrderLink(linkUrls(body).filter(u => /order-?details|summary\/edit/i.test(u)));
  return hit && hit.orderNumber.replace(/\D/g, '') === String(orderNumber ?? '').replace(/\D/g, '') ? hit.url : '';
}

export function trackingFromLinks(text: string): string[] {
  const out: string[] = [];
  for (const u of linkUrls(text)) {
    if (!CARRIER_LINK_RE.test(u)) continue;
    for (const t of extractTrackingNumbers(u)) if (!out.includes(t)) out.push(t);
  }
  return out;
}

// FedEx numbers are plain digits, the same shape as order, account and
// phone numbers, so one is taken only with proof that it is FedEx tracking:
//  - a FedEx link carries it (fedex.com/fedextrack/?trknbr=…, or a Narvar or
//    AfterShip tracking link with fedex in it);
//  - or, in an email that says FedEx, it is the first number after a
//    "tracking" or "FedEx" label, nothing about an order sits between the two,
//    it is not the order number, and a 12-digit one passes FedEx's check digit.
const FEDEX_LINK_PARAM_RE = /[?&](?:trknbrs?|track(?:ing)?[-_]?(?:numbers?|nbrs?|nums?))=(\d[\d,]*)/gi;
const FEDEX_LINK_PATH_RE = /\/fedex\/(\d{12,22})(?=[/?#&]|$)/gi;
const FEDEX_LINK_SHAPE_RE = /^(?:\d{12}|\d{15}|\d{20}|\d{22})$/;

export function fedexFromLinks(text: string): string[] {
  const out: string[] = [];
  const add = (n: string) => { if (FEDEX_LINK_SHAPE_RE.test(n) && !out.includes(n)) out.push(n); };
  for (const u of linkUrls(text)) {
    if (!/fedex/i.test(u)) continue;
    for (const m of u.matchAll(FEDEX_LINK_PARAM_RE)) for (const n of m[1].split(',')) add(n);
    for (const m of u.matchAll(FEDEX_LINK_PATH_RE)) add(m[1]);
  }
  return out;
}

const FEDEX_WORD_RE = /\bfed\s?ex\b/i;
const FEDEX_LABEL_RE = /\b(?:tracking|track|fed\s?ex)\b/gi;
// After a label: up to 30 characters without a digit, then the first number,
// either run together or in FedEx's 4-4-4 groups.
const AFTER_LABEL_RE = /^([^0-9]{0,30}?)(\d{4} \d{4} \d{4}(?![ -]?\d)|\d+(?![-\d]))/;
const NOT_TRACKING_LABEL_RE = /\b(?:orders?|account|acct|phone|call|invoice|confirmation|reference|ref|po|sku|model)\b/i;
const ORDER_LABELLED_RE = /\border\b[^0-9\n]{0,20}?(\d[\d-]{5,})/gi;

export function fedexFromText(text: string, orderNumber = ''): string[] {
  const t = String(text ?? '');
  if (!FEDEX_WORD_RE.test(t)) return [];
  const notTracking = new Set([...t.matchAll(ORDER_LABELLED_RE)].map(m => m[1].replace(/\D/g, '')));
  const own = String(orderNumber ?? '').replace(/\D/g, '');
  if (own) notTracking.add(own);
  const out: string[] = [];
  for (const label of t.matchAll(FEDEX_LABEL_RE)) {
    const after = t.slice(label.index! + label[0].length, label.index! + label[0].length + 60);
    const m = after.match(AFTER_LABEL_RE);
    if (!m || NOT_TRACKING_LABEL_RE.test(m[1]) || /-\s*$/.test(m[1])) continue;
    const n = m[2].replace(/ /g, '');
    if (notTracking.has(n) || out.includes(n)) continue;
    if (n.length === 12 ? isFedExNumber(n) : n.length === 15) out.push(n);
  }
  return out;
}

/** One more order in an email that covers several (see amazonOrderParts). */
export type ExtraOrder = { orderNumber: string; itemDescription: string; trackingNumbers: string[] };

const AMAZON_MARK_RE = /Order\s*#[^\d]{0,12}(\d{3}-\d{7}-\d{7})/gi;
const HEADING_RE = /(?:^|\n)[ \t>]*(\d{1,3})\s+items?\s*:\s*([^\n]{2,120})|(?:^|\n)[ \t>]*(\d{1,3})\s+([A-Za-z][A-Za-z &,']{2,50})[ \t]*(?=\n)/g;

// "6 Wearable Technology, 3 Electronics" -> "Wearable Technology, Electronics"
function headingItems(slice: string): string {
  let last: RegExpMatchArray | null = null;
  for (const m of slice.matchAll(HEADING_RE)) last = m;
  if (!last) return '';
  if (last[2]) {
    const cats = last[2].split(',').map(c => c.replace(/^\s*\d+\s+/, '').trim()).filter(Boolean).join(', ');
    return cats ? `${cats} (${last[1]} items)` : '';
  }
  return `${last[4].trim()} (${last[3]} items)`;
}

/**
 * Amazon puts one block per order in a shipping or delivery email that covers
 * several orders: a heading ("3 items: Electronics"), the buyer line, then
 * "Order # 111-…" and its tracking link. Splits the email at each distinct
 * order number that has its own item heading before it (a footer's "recent
 * order" has none and is ignored); each gets its items. Fewer than two such
 * orders gives an empty list: the email is read as before.
 *
 * No order gets a tracking number from a split email. The block layout is
 * only inferred, and a number on the wrong order would overwrite the right
 * one and be re-submitted; the tracking nudge fills it in later instead.
 */
export function amazonOrderParts(body: string): { orderNumber: string; itemDescription: string; trackingNumbers: string[] }[] {
  const text = String(body ?? '');
  const marks: { orderNumber: string; start: number; end: number }[] = [];
  for (const m of text.matchAll(AMAZON_MARK_RE)) {
    if (marks.some(x => x.orderNumber === m[1])) continue;
    marks.push({ orderNumber: m[1], start: m.index!, end: m.index! + m[0].length });
  }
  if (marks.length < 2) return [];
  const parts = marks
    .map((mk, i) => ({
      orderNumber: mk.orderNumber,
      itemDescription: headingItems(text.slice(i ? marks[i - 1].end : Math.max(0, mk.start - 400), mk.start)),
      trackingNumbers: [] as string[],
    }))
    .filter(p => p.itemDescription);
  return parts.length < 2 ? [] : parts;
}

/** Kinds whose tracking numbers are the order's own shipment (a refund's are a return label). */
export function carriesOrderTracking(kind: EmailKind): boolean {
  return kind !== 'cancelled' && kind !== 'refund' && kind !== 'delayed' && kind !== 'action-needed';
}

/** A delay notice: the new delivery estimate when the email gives one (Amazon's "Now Arriving ..."). */
export type DelayInfo = { estimate: string };

export function delayDetails(body: string): DelayInfo {
  const m = String(body ?? '').match(/\bnow\s+arriving\s+([^\n]{3,80})/i);
  return { estimate: m ? m[1].replace(/\s+/g, ' ').trim() : '' };
}

/** What a cancellation email says it cancelled. */
export type CancelInfo = {
  /** The amount released, refunded or not charged; 0 when the email gives none. */
  amount: number;
  /** The email says the whole order was cancelled (and nothing about only some items). */
  whole: boolean;
  /** Amazon could not deliver the package (the "Undeliverable:" email, or the refund that says the carrier is returning it). */
  undeliverable?: boolean;
  /**
   * Set to false only when the email never says something was cancelled (see cancelStated): it only mentions cancelling
   * ("cancel your order" as a link, "we will cancel"), so it must not act as a cancel. Absent means it does say so.
   */
  confirmed?: boolean;
};

const WHOLE_CANCEL_RE = /\b(?:your|the|this) (?:entire |whole )?order (?:has been|was|is|has) (?:been )?cancel+ed\b|\bcancel+ed your (?:entire |whole )?order\b|\border cancel+ation confirmed\b/i;
const PARTIAL_CANCEL_RE = /\bsome (?:of (?:your|the) )?items?\b|\bone or more items?\b|\bpartial(?:ly)?\b|\bremaining items?\b|\bstill (?:be )?(?:ship|arriv)/i;
const RELEASED_RE = /(?:hold\s+released|released\s+the\s+(?:temporary\s+)?hold|refund(?:ed)?(?:\s+total|\s+amount)?|won.t\s+be\s+charged|not\s+been\s+charged|credit(?:ed)?)[^$]{0,200}?\$\s*([\d,]+\.\d{2})/i;

// Wording that says something WAS cancelled. "will cancel", "can cancel", "cancel your order" (a link or an instruction) and
// "request to cancel" are not in it: they talk about cancelling, they do not report it.
const CANCEL_STATED_RES: readonly RegExp[] = [
  WHOLE_CANCEL_RE,
  /\b(?:has|have|had|was|were|been|got|is|are) (?:been )?(?:\w+ly )?cancel+ed\b/i,
  /\bwe(?:'ve|\u2019ve| have)? cancel+ed\b/i,
  /\bwe (?:have |'ve )?(?:had to|did) cancel\b/i,
  /\b(?:confirms|confirmed) (?:the |your |this )?cancel+ations?\b/i,
  /\bcancel+ation (?:is |was |has been )?confirmed\b/i,
  /\bitems? (?:was |were |has been |have been )?cancel+ed\b/i,
  /\bitems?\(s\) (?:was |were |has been |have been )?cancel+ed\b/i,
  /^order cancel+ed\b/i,
  /\bsuccessfully cancel+ed\b|\bcancel+ed successfully\b/i,
];
// Walmart's cancel subject is a status prefix: "Canceled: delivery of <item>...".
const CANCEL_PREFIX_RE = /^\s*cancel+ed\b/i;

/** True when the email's subject or body says that something was cancelled (and does not only threaten it). */
export function cancelStated(subject: string, body: string): boolean {
  const s = stripFwdPrefix(String(subject ?? ''));
  if (CANCEL_PREFIX_RE.test(s)) return true;
  return cancelReads(s, body, CANCEL_STATED_RES).includes('stated');
}

/**
 * True when the subject or body threatens a cancel: a cancel with a condition or deadline on it ("Pay by Friday or your order
 * is cancelled", "Your order has been cancelled unless payment is received by Dec 6", "Unpaid orders are cancelled", "Your
 * order will be cancelled on Dec 6"). The owner can still act, so it is an ask, never a cancel to apply.
 */
export function cancelThreatened(subject: string, body: string): boolean {
  return cancelReads(stripFwdPrefix(String(subject ?? '')), body, [...CANCEL_STATED_RES, FUTURE_CANCEL_RE]).includes('threat');
}

const MONTH = String.raw`(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)`;
const WEEKDAY_SRC = String.raw`(?:(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)[a-z]*,?\s+)?`;
const DATE_SRC = String.raw`(?:(${MONTH})\.?\s+(\d{1,2})(?:st|nd|rd|th)?|(\d{1,2})\/(\d{1,2})(?:\/\d{2,4})?)`;
const DEADLINE_DATE_SRC = String.raw`\b(?:by|before|no later than)\s+${WEEKDAY_SRC}${DATE_SRC}`;

// ---------------------------------------------------------------------------
// Stated cancel or threat: each cancel wording is judged inside its own sentence
// ---------------------------------------------------------------------------
//
// The email is cut into sentences first (see sentencesOf), and only the sentence that holds the cancel wording is read. In it
// the cancel is a threat when something is attached to it: a condition (if/unless/until/pending, or once/when for a cancel
// still to come), a deadline (by/before/on/within/at a time, today, tomorrow), "<ask> or <cancel>", or a rule about unpaid or
// unclaimed orders. Courtesy lines ("if you have questions", "if you didn't request this") and refund timing are never one.

type CancelRead = 'stated' | 'threat' | 'other';
type Tense = 'past' | 'present' | 'future';

// A cancel still to come: "will be cancelled", "may be cancelled", "is scheduled to be cancelled". Never a stated cancel.
const FUTURE_CANCEL_RE = /(?:\b(?:will|would|may|might|could|can|shall|should|must|(?:going|set|scheduled|due) to)|['’]ll)(?:\s+\w+ly)?\s+be\s+(?:\w+ly\s+)?cancel+ed\b/i;
const DATE_NC = DATE_SRC.replace(/\((?!\?)/g, '(?:');
const WEEKDAY_NAME = String.raw`(?:mon|tues|wednes|thurs|fri|satur|sun)day`;
const SPAN = String.raw`(?:\d{1,3}|one|two|three|four|five|six|seven|ten|fourteen|thirty)\s+(?:(?:business|calendar)\s+)?(?:hours?|days?|weeks?)\b`;
// A point or stretch of time: "Dec 6", "Friday", "tomorrow", "midnight", "the end of the day", "5 PM", "7 days".
const WHEN = String.raw`(?:${WEEKDAY_NAME},?\s+)?(?:${DATE_NC})|${WEEKDAY_NAME}|today|tonight|tomorrow|midnight|noon|(?:the\s+)?end\s+of\s+(?:the\s+)?(?:day|week|month)|\d{1,2}(?::\d{2})?\s*[ap]\.?m\b\.?|${SPAN}`;
const DEADLINE_RE = new RegExp(String.raw`\b(?:by|before|until|till|no later than|within|after|on|at|in)\s+(?:the\s+(?:next\s+)?)?(?:${WHEN})|\b(?:today|tonight|tomorrow|at midnight)\b`, 'i');
// Right after the cancel (allowing "automatically"): "... is cancelled tomorrow", "... is cancelled on Dec 6 unless you confirm".
const DEADLINE_AFTER_RE = new RegExp(String.raw`^[\s,]*(?:(?:automatically|immediately)\s+)?(?:(?:by|before|until|till|no later than|within|after|on|at|in|starting|effective)\s+)?(?:the\s+(?:next\s+)?)?(?:${WHEN})`, 'i');
// What an "<ask> or <cancel>" needs before the "or": a deadline, a date, or an instruction ("Pay ...", "Please update ...").
const ASK_BEFORE_OR_RE = new RegExp(String.raw`${DEADLINE_RE.source}|\b(?:${DATE_NC}|${WEEKDAY_NAME})\b|(?:^|[,;:]\s*)(?:please\s+|kindly\s+)?(?:reply|respond|answer|confirm|pay|update|pick\s+up|complete|submit|verify|provide|let\s+us\s+know|tell\s+us|contact\s+us|call\s+us|choose|select|review|accept|claim|collect|add|fix|finish|check\s+out|sign\s+in|log\s+in)\b`, 'i');
// "or" joining an ask to the cancel's subject ("... by Friday or your order is cancelled", "... or it is cancelled"), and
// "otherwise". "one or more items", "Acme or one of its sellers" join nouns, not an ask.
const OR_TAIL_RE = /\b(?:or(?:\s+else)?|otherwise)\b,?((?:\s+[\w'’]+){0,6})\s*$/i;
const OR_NOUNS_RE = /\bor\s+(?:more|less|fewer|(?:one|some|all|any|both|each|none|several|many)\s+of)\b/i;
const MODAL_TAIL_RE = /\b(?:will|would|may|might|could|can|shall|should|must)\s+(?:\w+ly\s+)?(?:have\s+)?$/i;
const NEGATED_TAIL_RE = /(?:\b(?:not|never)|n['’]t)\s+(?:yet\s+)?$/i;
// A rule's subject: "Orders that haven't been paid", "Items not picked up by Dec 6", "Unpaid orders", "Unconfirmed items".
const UNDONE_RE = /\b(?:not|never|no longer)\b|n['’]t\b|\bun(?:paid|confirmed|claimed|answered|collected|completed|verified|accepted|fulfilled|picked)\b/i;
// Where the cancel's own clause ends after it ("..., and your refund will post once ..."), and where the clause before it starts.
const CLAUSE_AFTER_END_RE = /[;:]|\s[-–—]\s|,?\s+\b(?:and|but|so|because|since|though|although)\b/i;
const CLAUSE_SPLIT_RE = /[,;:]|\s[-–—]\s|\b(?:and|but|so|because|since|though|although)\b/i;
// Conditions. Any cancel: if/unless/until/pending. A cancel still to come also: once/when/after ("... is cancelled once the
// deadline passes"); after a past cancel those only say when it happened ("was cancelled when your payment was declined").
const COND_ANY_RE = /\b(?:if|unless|until|till|pending|provided that|as long as|in case)\b/gi;
const COND_LATER_RE = /\b(?:if|unless|until|till|pending|provided that|as long as|in case|once|when|whenever|after|as soon as|before)\b/gi;
// A condition that is help or refund timing, never a threat: "if you have (any) questions", "if you didn't request this",
// "if you need help", "if this was a mistake", "once your bank processes the refund".
const COURTESY_RE = new RegExp(String.raw`^(?:if|when|once|in case)\s+(?:you(?:\s+(?:have|had|still\s+have)|['’]ve\s+got)\s+(?:any\s+|more\s+|further\s+|other\s+)?(?:questions?|concerns?|problems?|issues?|feedback|trouble)|you\s+(?:did\s+not|didn['’]t|do\s+not|don['’]t)\s+(?:request|recognize|recognise|make|place|authorize|initiate|expect)|you(?:\s+(?:need|want|would\s+like)|['’]d\s+like)\s+(?:any\s+|more\s+|further\s+)?(?:help|assistance|support|to\s+(?:re-?order|shop|place|buy|purchase|order|contact|reach|speak|talk|chat))|(?:this|it)\s+(?:was|is)\s+(?:a\s+mistake|an?\s+error|in\s+error|not\s+you)|you\s+think\s+(?:this|it)\s+(?:was|is)|you(?:['’]ve|\s+have)\s+already|applicable|needed|possible|you\s+(?:paid|used|were\s+charged))`, 'i');
const REFUND_TIMING_RE = /\b(?:refunds?|refunded|credit(?:ed)?|bank|statement|card issuer|charges?|authori[sz]ations?|released?)\b/i;
// A cancel that is itself the condition: "Once your order is cancelled, you will be refunded", "If your order has been cancelled".
const ANTECEDENT_RE = /\b(?:if|once|when|whenever|after|whether|in case|as soon as|unless)\b/i;

/**
 * The email's sentences. The subject is its own. In the body a line break ends a sentence only when the next line starts with a
 * capital letter or a bullet (or is blank): mail wraps mid-sentence, and a wrapped line goes on in lower case ("Your order has
 * been cancelled\nunless payment is received by Dec 6"). A period, ? or ! ends one unless a lower-case word or a digit follows.
 */
function sentencesOf(subject: string, body: string): string[] {
  const out: string[] = [];
  const add = (t: string) => { for (const s of t.split(/(?<=[.!?])\s+(?=[^a-z0-9\s])/)) if (s.trim()) out.push(s.trim()); };
  add(String(subject ?? '').replace(/\s+/g, ' '));
  let cur = '';
  for (const raw of String(body ?? '').split(/\r?\n/)) {
    const line = raw.replace(/\s+/g, ' ').trim();
    if (!line || /^(?:[A-Z]|[•·▪◦*>#]|[-–—]\s)/.test(line)) { add(cur); cur = line; continue; }
    cur = cur ? `${cur} ${line}` : line;
  }
  add(cur);
  return out;
}

/** True when one of `conds` in `text` is a real condition (not help, not refund timing). */
function hasCondition(text: string, conds: RegExp): boolean {
  for (const c of text.matchAll(conds)) {
    const clause = text.slice(c.index).split(/[,;:]/)[0];
    if (!COURTESY_RE.test(clause) && !REFUND_TIMING_RE.test(clause)) return true;
  }
  return false;
}

/** How one cancel wording reads in its sentence: `pre` is the sentence before it, `post` the sentence after it. */
function readCancel(pre: string, match: string, post: string): CancelRead {
  if (NEGATED_TAIL_RE.test(pre)) return 'other'; // "has not been cancelled"
  const tense: Tense = FUTURE_CANCEL_RE.test(match) || MODAL_TAIL_RE.test(pre) ? 'future' : /\b(?:is|are)\b/i.test(match) ? 'present' : 'past';
  const later = tense !== 'past';
  const clauses = pre.split(CLAUSE_SPLIT_RE);
  const tail = clauses[clauses.length - 1];
  const attached = post.split(CLAUSE_AFTER_END_RE)[0];
  const or = OR_TAIL_RE.exec(pre);
  const threat =
    // "<ask> or <cancel>", "otherwise <cancel>"
    (!!or && !OR_NOUNS_RE.test(pre.slice(or.index)) && (/^otherwise/i.test(or[0]) || ASK_BEFORE_OR_RE.test(pre.slice(0, or.index)))) ||
    // a condition right after it: "... cancelled unless payment is received", "..., pending payment by Dec 6"
    hasCondition(attached, later ? COND_LATER_RE : COND_ANY_RE) ||
    (later && (
      // a condition in an earlier clause: "If you don't pay by Dec 6, your order is cancelled"
      clauses.slice(0, -1).some(c => hasCondition(c, COND_LATER_RE)) ||
      // a rule about orders not paid or picked up, or a deadline in its subject: "Orders not picked up by Dec 6 are cancelled"
      UNDONE_RE.test(tail) || DEADLINE_RE.test(tail) || /\b(?:before|until)\b/i.test(tail) ||
      // a time on it: "... is cancelled tomorrow", "... is automatically cancelled after Dec 6"
      DEADLINE_AFTER_RE.test(attached) || /\bautomatically\b/i.test(match) || /^[\s,]*automatically\b/i.test(post)
    ));
  if (threat) return 'threat';
  // The cancel is itself the condition ("Once your order is cancelled, ..."), or still to come with nothing attached.
  if (ANTECEDENT_RE.test(tail) || tense === 'future') return 'other';
  return 'stated';
}

/** How each cancel wording in the email reads (see readCancel), for every match of `res` in every sentence. */
function cancelReads(subject: string, body: string, res: readonly RegExp[]): CancelRead[] {
  const out: CancelRead[] = [];
  for (const s of sentencesOf(subject, body)) {
    for (const re of res) {
      for (const m of s.matchAll(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))) {
        out.push(readCancel(s.slice(0, m.index), m[0], s.slice(m.index! + m[0].length)));
      }
    }
  }
  return out;
}

/** True when a cancel email never says anything was cancelled (the Email tab shows a "cancel not confirmed" note). */
export function cancelNotConfirmed(r: { kind: string; cancel?: { confirmed?: boolean } }): boolean {
  return r.kind === 'cancelled' && r.cancel?.confirmed === false;
}

/** What an action-needed email gives: the deadline as the email states it ('by Dec 6', 'within 2 days'), or ''. */
export type ActionInfo = { deadline: string };

const DEADLINE_DATE_RE = new RegExp(DEADLINE_DATE_SRC, 'i');
/**
 * A real keep-or-cancel question. For an order, delay or unknown email the body must hold one: "No further action is required",
 * "Let us know if you want to change your address" and "Reply by email" are boilerplate there. Next to a stated cancel it holds
 * the email for the owner instead of applying the cancel.
 */
const ACTION_STRICT_BODY_RE = new RegExp([
  String.raw`\bkeep or cancel\b`, String.raw`\bcancel or keep\b`, STILL_WANT_SRC,
  String.raw`\bconfirm (?:that |whether |if )?you (?:still (?:want|need|wish)|(?:want|wish) to keep)\b`,
  String.raw`\blet(?:ting)? us know (?:if|whether) you(?:['’]d| would)? (?:still (?:want|need|wish)\b|like to (?:keep|cancel)\b)`,
  String.raw`\b(?:respond|reply|answer)\b[^.?!]{0,40}?${DEADLINE_DATE_SRC}`,
  String.raw`${HEAR_FROM_YOU_SRC}[^.?!]{0,30}?${DEADLINE_DATE_SRC}`,
].join('|'), 'i');
// A date right after the ask ("respond by Dec 6") beats an earlier delivery date ("due to arrive by Dec 10").
const DEADLINE_ASKED_RE = new RegExp(String.raw`\b(?:respon(?:d|se)|reply|answer|confirm|let us know)\b[^.?!]{0,40}?${DEADLINE_DATE_SRC}`, 'i');
const DEADLINE_WITHIN_RE = /\bwithin\s+(?:the next\s+)?(\d{1,3}|one|two|three|four|five|seven)\s+(hours?|days?|business days?)\b/i;

export function actionDetails(subject: string, body: string): ActionInfo {
  const t = `${subject}\n${body}`.replace(/\s+/g, ' ');
  const d = t.match(DEADLINE_ASKED_RE)?.slice(0) ?? t.match(DEADLINE_DATE_RE);
  if (d) {
    // The asked pattern has the same four date groups, after its own non-capturing prefix.
    const label = d[1] ? `${d[1].slice(0, 1).toUpperCase()}${d[1].slice(1, 3).toLowerCase()} ${Number(d[2])}` : `${Number(d[3])}/${Number(d[4])}`;
    return { deadline: `by ${label}` };
  }
  const w = t.match(DEADLINE_WITHIN_RE);
  return { deadline: w ? `within ${w[1].toLowerCase()} ${w[2].toLowerCase()}` : '' };
}

export function cancelDetails(subject: string, body: string, undeliverable = false): CancelInfo {
  const t = `${subject}\n${body}`;
  const whole = cancelReads(subject, body, [WHOLE_CANCEL_RE]).includes('stated') && !PARTIAL_CANCEL_RE.test(t);
  const released = body.match(RELEASED_RE);
  let amount = released ? money(released[1]) : extractCost(body, 'cancelled');
  if (!amount) {
    // One dollar figure in the whole email can only be what was cancelled.
    const figures = [...new Set([...body.matchAll(/\$\s*([\d,]+\.\d{2})/g)].map(m => money(m[1])))];
    if (figures.length === 1) amount = figures[0];
  }
  return { amount, whole, ...(undeliverable ? { undeliverable: true } : cancelStated(subject, body) ? {} : { confirmed: false }) };
}

/** What a refund email is about: the item never arrived or the order was cancelled, a return came back, or we can't tell. */
export type RefundReason = 'not_delivered_or_cancelled' | 'return' | 'unknown';

/** A Walmart refund email: why, how much, and whether it says the whole order went. */
export type RefundInfo = { reason: RefundReason; amount: number; whole: boolean };

// Walmart's usual refund wording, kept in one place. Conservative: a phrase must name the order or item itself
// (not just contain "cancelled", which also sits in titles like "Noise Cancelled Headphones"), and is read one
// sentence at a time. A sentence about a return or a pickup, or one that is conditional or in the future
// ("once we receive it", "we'll refund"), never counts toward 'not_delivered_or_cancelled': "your return was
// cancelled" and "the item you returned to us" are not a cancel. Text is lower-cased with curly apostrophes folded.
export const WALMART_NOT_DELIVERED_PHRASES: readonly RegExp[] = [
  /\b(?:was|were|has been|have been|is|are|got) (?:been )?cancel+ed\b/,
  /\bcancel+ed (?:by|due to|because)\b/,
  /\bwe (?:had to |have )?cancel+ed\b/,
  /\bout of stock\b/,
  /\bno longer available\b/,
  /\b(?:couldn't|could not|unable to|wasn't able to|were not able to) (?:be )?deliver/,
  /\bundeliverable\b/,
  /\b(?:lost|damaged) in transit\b/,
  /\b(?:never|didn't|did not|hasn't|has not) (?:arrived?|been delivered)\b/,
];
export const WALMART_RETURN_PHRASES: readonly RegExp[] = [
  /\b(?:we've|we have|we) (?:received|processed) your return\b(?!\s+(?:request|label|authori[sz]ation|started|initiated))/,
  /\b(?:your )?return (?:was|has been|is) (?:received|processed|complete|completed)\b/,
  /\bwe(?:'ve| have)? received (?:the|your) (?:returned )?(?:item|package|return)\b(?!\s+(?:request|label|authori[sz]ation|started|initiated))/,
  /\brefund for your return\b/,
];
const RETURN_CONTEXT = /\breturn(?:s|ed|ing)?\b|\bpick-?\s?up\b|\bpicked up\b/;
const NOT_A_STATEMENT = /\b(?:once|when|after|as soon as|until|if|will|you'll|we'll|can|could be|may|might|should)\b/;

/** The class of a Walmart refund email. Both kinds of phrase at once, or neither, is 'unknown'. */
export function walmartRefundReason(subject: string, body: string): RefundReason {
  const sentences = `${subject}\n${body}`.toLowerCase().replace(/[\u2018\u2019]/g, "'").split(/[.!?\n]+/).map(x => x.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const stated = sentences.filter(x => !NOT_A_STATEMENT.test(x.replace(/\bcould not\b|\bcouldn't\b/g, '')));
  const gone = stated.some(x => !RETURN_CONTEXT.test(x) && WALMART_NOT_DELIVERED_PHRASES.some(re => re.test(x)));
  const back = stated.some(x => WALMART_RETURN_PHRASES.some(re => re.test(x)));
  return gone === back ? 'unknown' : gone ? 'not_delivered_or_cancelled' : 'return';
}

export function walmartRefundDetails(subject: string, body: string): RefundInfo {
  const { amount, whole } = cancelDetails(subject, body);
  return { reason: walmartRefundReason(subject, body), amount, whole };
}

// The refund Amazon sends when the carrier brings a package back: not a customer return.
const UNDELIVERABLE_REFUND_RE = /\bbeing returned to us by the carrier\b|\bcouldn(?:'|’)?t be delivered\b|\bcould not be delivered\b/i;

/**
 * An Amazon email saying a package could not be delivered: subject "Undeliverable: ...", or a refund email whose
 * body says the carrier is returning the package. The item never arrived, so it is a cancel, not a return.
 */
export function isAmazonUndeliverable(subject: string, body: string): boolean {
  if (/^\s*undeliverable\s*:/i.test(stripFwdPrefix(subject))) return true;
  return emailKind(subject) === 'refund' && UNDELIVERABLE_REFUND_RE.test(String(body ?? '').replace(/\s+/g, ' '));
}

/** The item in "Undeliverable: <item>..." / "Refund issued for <item>..." when the title is not quoted. */
export function itemFromUndeliverableSubject(subject: string): string {
  const s = stripFwdPrefix(subject).replace(/\s+/g, ' ').trim().slice(0, 300);
  const m = s.match(/^(?:undeliverable\s*:|refund issued for)\s*(.+)$/i);
  if (!m) return '';
  const name = m[1].replace(/^["“]|["”]$/g, '').replace(/\s*(?:\.{3}|…)\s*$/, '').trim();
  return name.length >= 3 ? name : '';
}

// ---------------------------------------------------------------------------
// One message, parsed
// ---------------------------------------------------------------------------

export type HeaderLine = { key: string; line: string };

export type EmailInput = {
  subject: string;
  from: string;
  text: string;
  headerLines?: HeaderLine[];
};

export type ParsedOrderFields = {
  platform: EmailPlatform;
  kind: EmailKind;
  forwarded: boolean;
  subject: string; // the retailer's subject (unwrapped from a forward)
  from: string; // the retailer's From (unwrapped from a forward and an addy.io reverse alias)
  date: string; // the retailer's Date line from a forward, as written; '' when not a forward
  orderNumber: string;
  itemDescription: string;
  cost: number;
  shippingAddress: string;
  trackingNumbers: string[];
  recipients: string[]; // addresses the mail was sent to, or forwarded from
  forwardedTo?: string[]; // a forward only: who the retailer sent it to (the forwarded block's To)
  senders: string[]; // the retailer's address(es)
  body: string;
  cancel?: CancelInfo; // cancellation emails only
  refund?: RefundInfo; // Walmart refund emails only
  delay?: DelayInfo; // delay notices only
  action?: ActionInfo; // action-needed emails only
  extraOrders?: ExtraOrder[]; // a shipping/delivery email that covers more than one order: the others
  payment?: PayPalReceipt; // PayPal payment receipts only (kind 'payment')
  orderLink?: string; // Amazon order/shipping emails: a safe link to the order's detail page
  merchandiseSubtotal?: number; // Costco order emails: merchandise after discounts, before tax and shipping
};

// Headers that name where a message was delivered or forwarded to.
const RECIPIENT_HEADER_RE = /^(to|cc|delivered-to|x-original-to|x-forwarded-to|x-forwarded-for|envelope-to|x-.*original-to)$/i;

export function parseOrderEmail(input: EmailInput): ParsedOrderFields {
  const outerSubject = String(input.subject ?? '');
  const outerFrom = String(input.from ?? '');
  const text = String(input.text ?? '');
  const fwd = unwrapForwarded(text, outerSubject);

  const subject = fwd ? (fwd.subject || stripFwdPrefix(outerSubject)) : outerSubject;
  const from = unwrapReverseAlias(fwd ? fwd.from : outerFrom);
  const body = stripAddyBanner(fwd ? fwd.body : text);
  // A PayPal receipt names its merchant in the subject, so it must not be read
  // as that merchant's own order mail (platform, order number, cost).
  const payment = isPayPalSender(from) ? parsePayPalReceipt(subject, body) : null;
  const platform = payment ? 'Unknown' : detectPlatform(from, subject);
  const undeliverable = platform === 'Amazon' && isAmazonUndeliverable(subject, body);
  // Buying-group mail has its own path (lib/escalation.ts): it never becomes 'action-needed'.
  const store = platform !== 'BuyingGroup' && !isGroupSender(emailAddresses(from));
  let kind: EmailKind = payment ? 'payment' : undeliverable ? 'cancelled' : emailKind(subject, store);
  if (!payment && !undeliverable && store) {
    const stated = cancelStated(subject, body);
    // A real keep-or-cancel question ("Do you still want this item?", "keep or cancel", "reply by Dec 6").
    const asksKeep = ACTION_STRICT_BODY_RE.test(subjectHead(subject)) || ACTION_STRICT_BODY_RE.test(body);
    if (kind === 'cancelled' || kind === 'action-needed') {
      // A stated cancel is applied (when the subject asks for an answer the owner is told as well), unless the email also asks
      // whether to keep the order: then the "cancel" is most likely the store's threat in wording not read as one, so it is held
      // for the owner. A cancel-looking subject whose body states no cancellation but asks a question, or threatens a cancel
      // ("pay by Dec 6 or your order is cancelled"), is the store asking. Threats are read only under a cancel or ask subject: an
      // order confirmation's pickup rule ("orders not picked up within 7 days are cancelled") is not an ask.
      if (stated) kind = asksKeep ? 'action-needed' : 'cancelled';
      else if (kind === 'cancelled' && (ACTION_NEEDED_BODY_RE.test(body) || cancelThreatened(subject, body))) kind = 'action-needed';
    } else if (['delayed', 'ordered', 'other'].includes(kind) && asksKeep) {
      // A delay, an order or an unknown subject: the body is where a keep-or-cancel question hides.
      kind = 'action-needed';
    }
  }
  // A stated cancel wins and is applied; when the subject also asks for an answer the owner is told as well.
  const alsoAsks = kind === 'cancelled' && !payment && !undeliverable && store && subjectAsks(subject);

  const recipients: string[] = [];
  const add = (list: string[]) => { for (const a of list) if (!recipients.includes(a)) recipients.push(a); };
  for (const h of input.headerLines ?? []) {
    if (RECIPIENT_HEADER_RE.test(h.key)) add(emailAddresses(h.line.replace(/^[^:]*:/, '')));
  }
  if (fwd) {
    add(emailAddresses(outerFrom)); // the person who forwarded it
    add(emailAddresses(fwd.to)); // who the retailer sent it to
  }

  // PayPal's "Order ID" is its own id, not the retailer's order number.
  let orderNumber = payment ? '' : extractOrderNumber(`${subject}\n${body}`) || orderNumberFromLinks(body);
  const noLinks = body.replace(URL_RE, ' ');
  // One Amazon shipping email can cover several orders.
  const parts = platform === 'Amazon' && (kind === 'shipped' || kind === 'delivered') ? amazonOrderParts(body) : [];
  if (parts.length) orderNumber = parts[0].orderNumber;

  // A split email gives no order a tracking number (see amazonOrderParts).
  const trackingNumbers = carriesOrderTracking(kind) && !parts.length
    ? [...new Set([
      ...extractTrackingNumbers(noLinks), ...trackingFromLinks(body),
      ...fedexFromLinks(body), ...fedexFromText(`${subject}\n${noLinks}`, orderNumber),
    ])]
    : [];

  return {
    platform,
    kind,
    forwarded: !!fwd,
    subject,
    from,
    date: fwd?.date ?? '',
    orderNumber,
    itemDescription: itemFromSubject(subject) || (undeliverable ? itemFromUndeliverableSubject(subject) : '') || itemFromBody(platform, body) || parts[0]?.itemDescription || '',
    cost: payment ? payment.amount : extractCost(body, kind),
    shippingAddress: payment ? '' : extractShippingAddress(body),
    // Every email is read for tracking, whatever its subject says (Lenovo's
    // "Your order … is arriving soon" carries the UPS number).
    // Link URLs are skipped here (long ids in promo and pixel links look like
    // USPS numbers); only carrier and tracking links are read for them.
    // FedEx numbers need proof (see fedexFromText).
    trackingNumbers,
    recipients,
    ...(fwd && emailAddresses(fwd.to).length ? { forwardedTo: emailAddresses(fwd.to) } : {}),
    senders: emailAddresses(from),
    body,
    ...(kind === 'cancelled' ? { cancel: cancelDetails(subject, body, undeliverable) } : {}),
    ...(kind === 'action-needed' || alsoAsks ? { action: actionDetails(subject, body) } : {}),
    ...(kind === 'refund' && platform === 'Walmart' ? { refund: walmartRefundDetails(subject, body) } : {}),
    ...(kind === 'delayed' ? { delay: delayDetails(body) } : {}),
    ...(parts.length ? { extraOrders: parts.slice(1) } : {}),
    ...(payment ? { payment } : {}),
    ...(platform === 'Amazon' && (kind === 'ordered' || kind === 'shipped') && !parts.length && amazonOrderLink(body, orderNumber) ? { orderLink: amazonOrderLink(body, orderNumber) } : {}),
    ...costcoSubtotalField(platform, kind, body),
  };
}

function costcoSubtotalField(platform: EmailPlatform, kind: EmailKind, body: string): { merchandiseSubtotal?: number } {
  if (platform !== 'Costco' || kind !== 'ordered') return {};
  const sub = costcoMerchandiseSubtotal(body, extractCost(body, kind));
  return sub != null ? { merchandiseSubtotal: sub } : {};
}

/** True when the message looks like a retailer order email (or a PayPal receipt) worth listing. */
export function isOrderEmail(p: Pick<ParsedOrderFields, 'platform' | 'orderNumber'> & { kind?: EmailKind }): boolean {
  return p.platform !== 'Unknown' || !!p.orderNumber || p.kind === 'payment';
}

// ---------------------------------------------------------------------------
// Routing to a tracker user
// ---------------------------------------------------------------------------

export type RouteRule = { userId: number; pattern: string };
export type Routing = { userId: number | null; via: 'recipient' | 'sender' | 'only-user' | 'ambiguous' | 'none' };

function usersMatching(rules: readonly RouteRule[], addresses: readonly string[]): number[] {
  const ids: number[] = [];
  for (const r of rules) {
    const p = r.pattern.trim().toLowerCase();
    if (!p) continue;
    if (addresses.some(a => a.includes(p)) && !ids.includes(r.userId)) ids.push(r.userId);
  }
  return ids;
}

/**
 * Which user an email belongs to. The addresses it was sent to or forwarded
 * from decide first (minus the shared inbox itself); only when none of those
 * match a rule does the retailer's address get a say. Two users matching the
 * same tier is ambiguous and assigns nobody.
 */
export function routeEmail(
  rules: readonly RouteRule[],
  addrs: { recipients: readonly string[]; senders: readonly string[] },
  opts: { inboxAddress?: string; onlyUserId?: number | null } = {},
): Routing {
  if (opts.onlyUserId != null) return { userId: opts.onlyUserId, via: 'only-user' };
  const inbox = (opts.inboxAddress ?? '').trim().toLowerCase();
  const recipients = addrs.recipients.filter(a => a !== inbox);
  for (const [via, list] of [['recipient', recipients], ['sender', addrs.senders]] as const) {
    const ids = usersMatching(rules, list);
    if (ids.length === 1) return { userId: ids[0], via };
    if (ids.length > 1) return { userId: null, via: 'ambiguous' };
  }
  return { userId: null, via: 'none' };
}

// ---------------------------------------------------------------------------
// Import rows
// ---------------------------------------------------------------------------

export type EmailImportRow = {
  platform: string;
  orderNumber: string;
  orderDate: string;
  /** The moment the order was placed (ISO), from an order-placed email's own time (lib/orderedAt.ts). Absent when none is trustworthy. */
  orderedAt?: string;
  itemDescription: string;
  cost: number;
  shippingCost: number;
  salePrice: number | null;
  buyerId: string;
  cardId: string;
  cashbackAmount: number;
  shippingAddress?: string;
  trackingNumbers?: string[];
  merchandiseSubtotal?: number | null; // Costco: the Executive reward's base (see costcoMerchandiseSubtotal)
  cancelled?: boolean;
  /** A cancel email that never says anything was cancelled was picked: it does not cancel the order, a person must look. */
  cancelUnconfirmed?: boolean;
  updateOnly?: boolean;
  /** Date of the earliest "delivered" email picked for the order: the delivered date when no page gave one. */
  deliveredEmailAt?: string;
  /** Tracking numbers those delivered emails carried (empty when they named none). */
  deliveredEmailNumbers?: string[];
  /** Tracking number -> date of the earliest shipping email that carried it (the ship date of that shipment). */
  trackingShippedAt?: Record<string, string>;
};

export type EmailRowInput = Omit<EmailImportRow, 'cancelled' | 'updateOnly' | 'deliveredEmailAt' | 'deliveredEmailNumbers' | 'trackingShippedAt'> & { kind: EmailKind };

const digits = (s: string) => String(s ?? '').replace(/\D/g, '');

/**
 * The other orders in a multi-order shipping or delivery email get their own
 * rows after the picked emails' rows (as in the automatic import). `sources[i]`
 * is the email behind `inputs[i]`. Cancellations add none; a repeat of the
 * email's own order number or a blank number is skipped.
 */
export function appendExtraOrderRows(
  inputs: readonly EmailRowInput[],
  sources: readonly { kind: EmailKind; extraOrders?: readonly ExtraOrder[] }[],
): EmailRowInput[] {
  const out = [...inputs];
  for (const [i, r] of sources.entries()) {
    if (r.kind === 'cancelled' || !inputs[i]) continue;
    for (const x of r.extraOrders ?? []) {
      const num = x.orderNumber.trim();
      if (!num || num === inputs[i].orderNumber) continue;
      out.push({ ...inputs[i], orderNumber: num, itemDescription: x.itemDescription, cost: 0, salePrice: null, cardId: '', cashbackAmount: 0, trackingNumbers: x.trackingNumbers });
    }
  }
  return out;
}

/**
 * One import row per order. The import route keeps only the first row it sees
 * for an order number, so an order's "Ordered" and "Shipped" emails picked in
 * the same batch are merged here: the order email's figures, every tracking
 * number, cancelled if any picked email cancels it. An order with no "Ordered"
 * email only updates an existing order (updateOnly). A shipping or delivery
 * note with no order number cannot be matched to anything and is dropped.
 */
export function mergeEmailImportRows(rows: readonly EmailRowInput[]): { rows: EmailImportRow[]; dropped: number } {
  const groups = new Map<string, EmailRowInput[]>();
  const out: EmailImportRow[] = [];
  let dropped = 0;
  for (const r of rows) {
    const key = digits(r.orderNumber);
    if (!key) {
      if (r.kind === 'ordered') out.push(toRow([r]));
      else dropped++;
      continue;
    }
    const g = groups.get(key);
    if (g) g.push(r); else groups.set(key, [r]);
  }
  for (const g of groups.values()) out.push(toRow(g));
  return { rows: out, dropped };
}

function toRow(group: readonly EmailRowInput[]): EmailImportRow {
  // A second "ordered" email for the same order (a notice) may carry no total.
  const orderedRows = group.filter(r => r.kind === 'ordered');
  const ordered = orderedRows.find(r => r.cost > 0) ?? orderedRows[0];
  const base = ordered ?? group[0];
  const first = <K extends keyof EmailRowInput>(k: K) => group.map(r => r[k]).find(v => v !== '' && v != null && v !== 0);
  const tracking: string[] = [];
  for (const r of group) for (const t of r.trackingNumbers ?? []) if (!tracking.includes(t)) tracking.push(t);
  const row: EmailImportRow = {
    platform: base.platform,
    orderNumber: base.orderNumber,
    orderDate: group.map(r => r.orderDate).filter(Boolean).sort()[0] ?? base.orderDate,
    itemDescription: (first('itemDescription') as string | undefined) ?? '',
    cost: ordered ? ordered.cost : 0,
    shippingCost: ordered ? ordered.shippingCost : 0,
    salePrice: (first('salePrice') as number | undefined) ?? null,
    buyerId: (first('buyerId') as string | undefined) ?? '',
    cardId: (first('cardId') as string | undefined) ?? '',
    cashbackAmount: ordered ? ordered.cashbackAmount : 0,
    shippingAddress: (first('shippingAddress') as string | undefined) ?? '',
  };
  if (tracking.length) row.trackingNumbers = tracking;
  // Earliest order-placed time among the group (only "ordered" inputs carry one).
  const placed = group.map(r => r.orderedAt).filter((v): v is string => !!v && !Number.isNaN(new Date(v).getTime())).sort((a, b) => new Date(a).getTime() - new Date(b).getTime())[0];
  if (placed) row.orderedAt = placed;
  if (ordered?.merchandiseSubtotal != null) row.merchandiseSubtotal = ordered.merchandiseSubtotal;
  if (group.some(r => r.kind === 'cancelled' && !r.cancelUnconfirmed)) row.cancelled = true;
  else if (group.some(r => r.kind === 'cancelled')) row.cancelUnconfirmed = true;
  if (!ordered) row.updateOnly = true;
  // The email's own date is when it shipped / was delivered. Earliest wins; an unreadable date is ignored.
  const when = (d: string) => (Number.isNaN(new Date(d).getTime()) ? null : new Date(d).getTime());
  const shipped: Record<string, string> = {};
  for (const r of group) {
    if (r.kind !== 'shipped' || when(r.orderDate) == null) continue;
    for (const t of r.trackingNumbers ?? []) if (!shipped[t] || when(r.orderDate)! < when(shipped[t])!) shipped[t] = r.orderDate;
  }
  if (Object.keys(shipped).length) row.trackingShippedAt = shipped;
  const delivered = group.filter(r => r.kind === 'delivered' && when(r.orderDate) != null).sort((a, b) => when(a.orderDate)! - when(b.orderDate)!);
  if (delivered.length) {
    row.deliveredEmailAt = delivered[0].orderDate;
    row.deliveredEmailNumbers = [...new Set(delivered.flatMap(r => r.trackingNumbers ?? []))];
  }
  return row;
}

// ---------------------------------------------------------------------------
// HTML-only messages
// ---------------------------------------------------------------------------

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** Decodes HTML character references once (&quot; -> ", &#36; -> $). */
export function decodeEntities(text: string): string {
  return String(text ?? '').replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

const tidy = (text: string) => text
  .replace(/[ \t ]+/g, ' ')
  .replace(/ *\n */g, '\n')
  .replace(/\n{3,}/g, '\n\n')
  .trim();

const blockBreaks = (text: string) => text
  .replace(/<br\s*\/?>/gi, '\n')
  .replace(/<\/(p|div|tr|li|h[1-6]|table)>/gi, '\n')
  .replace(/<\/t[dh]>/gi, ' ');

/** Plain text from an HTML body: block tags become line breaks, the rest is dropped. */
export function htmlToText(html: string): string {
  const stripped = blockBreaks(String(html ?? '').replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, ''));
  return tidy(decodeEntities(stripped.replace(/<[^>]+>/g, '')));
}

// Real HTML tags only, so a forwarded header's "<orders@shop.example>" stays.
const HTML_TAG = /<\/?(?:a|b|i|u|p|br|hr|em|font|span|div|img|center|strong|small|sup|sub|ul|ol|li|h[1-6]|table|thead|tbody|tfoot|tr|td|th)(?=[\s/>])[^>]*>/gi;

/**
 * A text/plain part with HTML table markup in it, read as text. Costco's
 * order email has its item lines in plain text but its order summary
 * (Subtotal, Discount, Total) as raw HTML, so "Total" and its figure sat
 * hundreds of characters apart and the first dollar figure (a unit price)
 * was taken as the order total. Unchanged when there is no table markup.
 */
export function plainTextWithMarkup(text: string): string {
  const t = String(text ?? '');
  if (!/<(?:table|tr|td)(?=[\s/>])/i.test(t)) return t;
  const stripped = blockBreaks(t
    .replace(/<(script|style|head)(?=[\s>])[\s\S]*?<\/\1>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, ''));
  return tidy(decodeEntities(stripped.replace(HTML_TAG, '')));
}
