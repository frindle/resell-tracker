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
import { parseAmazonReward, type AmazonReward } from './amazonReward.ts';
import { isPayPalSender, parsePayPalReceipt, type PayPalReceipt } from './paypalReceipt.ts';
import { cancelledBy } from './cancelBy.ts';

export type EmailPlatform = 'Amazon' | 'Walmart' | 'BuyingGroup' | 'Costco' | 'Lenovo' | 'Target' | 'Uber' | 'Best Buy' | 'Unknown';
// 'payment' is a PayPal receipt: it says which card paid, not what was ordered.
// 'action-needed' is a store asking the owner a question ("keep or cancel your order"): it never changes the order.
export type EmailKind = 'ordered' | 'shipped' | 'delivered' | 'cancelled' | 'refund' | 'delayed' | 'address-updated' | 'payment' | 'action-needed' | 'other';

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

/**
 * The sender's own address from a From header, lower case: the addr-spec inside the last angle brackets, else the header when
 * it is one bare address. Never an address written in the display name, and '' for anything else (two addresses, a quote, a
 * second "@", letters outside ASCII). `"auto-confirm@amazon.com" <alerts@example.test>` is alerts@example.test's.
 */
export function senderAddress(from: string | null | undefined): string {
  const raw = String(from ?? '').trim();
  const angle = /<([^<>]*)>[^<>]*$/.exec(raw);
  const addr = (angle ? angle[1] : raw).trim().toLowerCase();
  return /^[a-z0-9._%+'-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(addr) ? addr : '';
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
  // Sender domain only (orders@oe1.target.com): "target" in a subject or display name is too common a word.
  if (emailAddresses(f).some(a => /@(?:[a-z0-9-]+\.)*target\.com$/.test(a))) return 'Target';
  if (emailAddresses(f).some(a => /@(?:[a-z0-9-]+\.)*uber\.com$/.test(a))) return 'Uber';
  if (emailAddresses(f).some(a => /@(?:[a-z0-9-]+\.)*bestbuy\.com$/.test(a))) return 'Best Buy';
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
  // An ask in the subject wins, even next to cancel wording ("Action required: your order has been cancelled"): the
  // store wants an answer, and a stated cancel is applied only from the store's own cancel subject (storeCancelSubject).
  if (store && ACTION_NEEDED_RE.test(head)) return 'action-needed';
  return emailKindOf(head);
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
  // Amazon's "Shipping address updated: <item>": the item title never decides the kind (it may say "Return" or "Cancel").
  if (/^shipping address updated\b/.test(head)) return 'address-updated';
  // Walmart's "Return pickup canceled": the return's pickup, not the order.
  if (/^(?:your )?return (?:pick-?up |request |label )?(?:(?:was|has been|is) )?cancel+ed\b/.test(head)) return 'other';
  if (/\bcancel(?:l?ed|l?ations?|s)?\b/.test(head)) return 'cancelled';
  // Walmart's pickup notices ("Return pickup confirmation: ...", "Reminder: Your return will be picked up tomorrow")
  // are about a return in progress, not a refund. The label email path (walmartReturnLabel) reads them on its own.
  if (/\breturn pick-?up\b|\breturn will be picked up\b/.test(head)) return 'other';
  if (/\brefund|\breturn(?:s|ed)?\b/.test(head)) return 'refund';
  // Only the event part is read (head), never the item title: "Ordered: Delayed Gratification" is an order.
  // Walmart: "Your delivery is delayed"; Amazon: "Delivery estimate update: <category>".
  // "Shipped ... delayed" still carries the shipment's tracking, so it stays 'shipped'.
  if (/\bdelay(?:ed)?\b|^delivery estimate update\b/.test(head) && !/\bshipped\b|\bhas shipped\b/.test(head)) return 'delayed';
  // Walmart's delivered email is subject "Arrived: Your <item>... +N item".
  if (/\bdelivered\b|^arrived\s*:/.test(head)) return 'delivered';
  if (/\bshipped\b|\bon (?:its|the) way\b|\bout for delivery\b|\bshipment\b|\bhas shipped\b|\barriving\b/.test(head)) return 'shipped';
  // Costco's "Manage Your Order" is a gift-delivery notice with no figures.
  if (/\bmanage your order\b/.test(head)) return 'other';
  if (/\bordered\b|\border confirm|\bthanks for your order|\bthank you for your order|\byour order\b|\border (?:placed|received)\b|\byour .*order\b|\border of\b/.test(head)) return 'ordered';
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
  if (platform !== 'Lenovo' && platform !== 'Costco' && platform !== 'Target' && platform !== 'Best Buy') return '';
  // Soft hyphens and zero-width marks pad Costco's figures (and Amazon's preheader).
  const lines = String(body ?? '').replace(/[­͏​-‏‪-‮⁠﻿]/g, '')
    .split('\n').map(l => l.trim()).filter(Boolean);
  if (platform === 'Costco') return summarizeItems(costcoItems(lines));
  if (platform === 'Target') return summarizeItems(targetItems(lines));
  if (platform === 'Best Buy') return summarizeItems(bestBuyItems(lines));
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

// Best Buy: "Product Details", then per item the title, its price lines, "Qty:" and the count (same line or the next).
// shortcut: seen with one item only, check the title of a second one when such an email arrives.
function bestBuyItems(raw: readonly string[]): { name: string; qty: number }[] {
  // The text part has rules of dashes, "[image: ...]" and "<https://...>" lines around the title.
  const lines = raw.map(l => l.replace(/^(?:>\s*)+/, '').trim()).filter(l => /[a-z0-9]/i.test(l) && !/^(?:\[image:|<?https?:)/i.test(l));
  const items: { name: string; qty: number }[] = [];
  let name = '';
  for (let i = lines.findIndex(l => /^product details:?$/i.test(l)) + 1; i > 0 && i < lines.length; i++) {
    if (/^your order summary/i.test(lines[i])) break;
    const q = `${lines[i]} ${lines[i + 1] ?? ''}`.match(/^qty:?\s*(\d{1,3})\b/i);
    if (!q) { name ||= lines[i]; continue; }
    if (name) items.push({ name, qty: parseInt(q[1], 10) });
    name = '';
    if (/^qty:?$/i.test(lines[i])) i++;
  }
  return items;
}

// Target: the title line, then "Qty: 1", then "$500.00 / ea". A forwarded copy has "> " quote prefixes.
// shortcut: the order date (email date is used), card last 4 and gift-card marking are not read, add when other stores get them.
function targetItems(raw: readonly string[]): { name: string; qty: number }[] {
  const lines = raw.map(l => l.replace(/^(?:>\s*)+/, '').trim()).filter(Boolean);
  const items: { name: string; qty: number }[] = [];
  for (let i = 1; i < lines.length; i++) {
    const q = lines[i].match(/^qty:?\s*(\d{1,3})$/i);
    if (q) items.push({ name: lines[i - 1], qty: parseInt(q[1], 10) });
  }
  return items;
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

/** Amazon's address-update email writes the city in lower case ("Alex - springfield, IL"); the order's stored form title-cases it. */
export function titleCaseCity(address: string): string {
  return address.replace(/(\s-\s)([^,\n]+)(,\s*[A-Z]{2})$/, (_m, a: string, city: string, st: string) => a + city.replace(/\b([a-z])([a-z']*)/gi, (_w, f: string, r: string) => f.toUpperCase() + r.toLowerCase()) + st);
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

/**
 * Amazon's other combined-shipment email prints one order number only; its
 * "Track package" link carries the other order's. Returns that second order
 * number, or '' for an ordinary email.
 */
export function amazonLinkedOrder(text: string, printed: string): string {
  for (const u of linkUrls(text)) {
    if (!/progress-tracker\/package/i.test(u)) continue;
    const n = /[?&]orderId=(\d{3}-\d{7}-\d{7})/i.exec(u)?.[1];
    if (n && n !== printed) return n;
  }
  return '';
}

/** Kinds whose tracking numbers are the order's own shipment (a refund's are a return label). */
export function carriesOrderTracking(kind: EmailKind): boolean {
  return kind !== 'cancelled' && kind !== 'refund' && kind !== 'delayed' && kind !== 'address-updated' && kind !== 'action-needed';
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
   * Set to false when the email is not applied as a cancel: it is not the store's own cancel email (storeCancelSubject), it is a
   * reply or a forward, or it holds a negation, a question, a date or an undo (cancelCues). Later mail settles it
   * (resolveHeldCancel) and inbox triage reads it. Absent means it is applied.
   */
  confirmed?: boolean;
  /** The email says only some of the order was cancelled, or that other items remain: it never cancels the whole order. */
  partial?: true;
  /** A negation, a question or an undo ("has not been cancelled", "reinstated"): it may not be a cancel at all. */
  doubt?: true;
  /** Who cancelled, only when the email plainly says (lib/cancelBy.ts). */
  by?: 'store' | 'self';
};

const RELEASED_RE = /(?:hold\s+released|released\s+the\s+(?:temporary\s+)?hold|refund(?:ed)?(?:\s+total|\s+amount)?|won.t\s+be\s+charged|not\s+been\s+charged|credit(?:ed)?)[^$]{0,200}?\$\s*([\d,]+\.\d{2})/i;

const MONTH = String.raw`(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)`;
const WEEKDAY_SRC = String.raw`(?:(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)[a-z]*,?\s+)?`;
const DATE_SRC = String.raw`(?:(${MONTH})\.?\s+(\d{1,2})(?:st|nd|rd|th)?|(\d{1,2})\/(\d{1,2})(?:\/\d{2,4})?)`;
const DEADLINE_DATE_SRC = String.raw`\b(?:by|before|no later than)\s+${WEEKDAY_SRC}${DATE_SRC}`;

// ---------------------------------------------------------------------------
// Cancel emails: applied only on a known store's own stated-cancel wording
// ---------------------------------------------------------------------------
//
// A cancel changes order data, so it is applied only when ALL of these hold (see parseOrderEmail):
//   - the sender is a store in CANCEL_TEMPLATES and the subject is that store's own stated-cancel subject;
//   - the mail is not a reply or a forward (quoted text is dropped before anything is read, see unquotedBody);
//   - nothing anywhere in the email (cancelCues) is a condition, a deadline or time, a cancel still to come, an ask, a
//     negation, a question, or an undo ("reinstated").
// A cancel subject with a condition, deadline or ask is the store asking ('action-needed'). Everything else with a
// cancel word waits as an unconfirmed cancel: later mail settles it (resolveHeldCancel) and inbox triage reads it.
// The whole email is read (a cue far down a long email still holds it), and every check is linear in its length.

// Letters from other scripts that look like Latin ones ("unlеss" with a Cyrillic "е"), folded so the cues still match.
const CONFUSABLES: Record<string, string> = {
  'а': 'a', 'е': 'e', 'о': 'o', 'р': 'p', 'с': 'c', 'у': 'y', 'х': 'x', 'і': 'i', 'ј': 'j', 'ѕ': 's', 'ԁ': 'd', 'һ': 'h', 'ӏ': 'l',
  'ԛ': 'q', 'ԝ': 'w', 'ɑ': 'a', 'ı': 'i', 'ο': 'o', 'α': 'a', 'ι': 'i', 'κ': 'k', 'ν': 'v', 'ρ': 'p', 'υ': 'u', 'ε': 'e', 'ϲ': 'c',
};
const CONFUSABLE_RE = new RegExp(`[${Object.keys(CONFUSABLES).join('')}]`, 'g');

/**
 * Text as one lower-case line for the cancel checks: tags dropped, entities decoded, full-width and other compatibility
 * forms folded (NFKC), zero-width and control characters removed, look-alike letters made Latin, every space and line
 * break one space, curly quotes plain, and a dash between words a ", " (a dash between digits stays "-": "3-5 business days").
 */
export function plainCancelText(s: string | null | undefined): string {
  // A tag never spans a line marker (cancelSentences).
  return decodeEntities(String(s ?? '').replace(/<[^<>\uE000\uE001]{0,500}>/g, ' '))
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    .replace(/[\p{Cc}\s]+/gu, ' ')
    .replace(/[‘’‚‛′`´]/g, "'")
    .replace(/[“”„‟″]/g, '"')
    .replace(/[‐‑]/g, '-')
    .replace(/(\d) ?[‒-―−] ?(?=\d)/g, '$1-')
    .replace(/ ?[‒-―−]+ ?| -+ |-{2,}/g, ', ')
    .toLowerCase()
    .replace(CONFUSABLE_RE, c => CONFUSABLES[c])
    .replace(/ {2,}/g, ' ')
    .trim();
}

const ORIGINAL_MESSAGE_RE = /^\s*-{2,}\s*original message\s*-{2,}\s*$/i;
const WROTE_LINE_RE = /^\s*on\b.{0,200}\bwrote:\s*$/i;

/** The body without quoted text: no line starting with ">", and nothing from "On ... wrote:" or "-----Original Message-----" on. */
export function unquotedBody(body: string | null | undefined): string {
  const all = String(body ?? '');
  // Nothing quoted: no ">" anywhere, no "wrote:" and no "original message".
  if (!all.includes('>') && !/wrote:|original message/i.test(all)) return all.replace(/\r\n/g, '\n');
  const lines = all.split(/\r?\n/);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (ORIGINAL_MESSAGE_RE.test(line) || WROTE_LINE_RE.test(line)) break;
    // "On Mon, Dec 1, 2026 at 9:00 AM Acme Support <...>" wrapped, with "wrote:" ending the next line.
    if (line.length <= 200 && /^\s*on\b/i.test(line) && /\bwrote:\s*$/i.test(lines[i + 1] ?? '')) break;
    if (/^\s*>/.test(line)) continue;
    out.push(line);
  }
  return out.join('\n');
}

// A line that runs on into the next: it ends with a comma, colon or semicolon, or with a word a sentence cannot end on.
const RUNS_ON_RE = /(?:[,;:]|\b(?:by|on|before|until|till|within|in|at|or|and|the|a|an|your|our|is|are|was|were|will|would|be|been|to|of|for|if|unless|has|have|had|not|no|this|that|from|after|once))$/;
// A sentence end: "!" or "?", or "." not after a short form ("Dec.", "Mon.", "No.").
const SENTENCE_END_RE = /(?<=[!?]|(?<!\b(?:jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|mon|tue|wed|thu|fri|sat|sun|no|st|mr|mrs|ms|dr))\.)\s+/;

/**
 * The unquoted body (unquotedBody) as sentences, plain (plainCancelText). Lines are kept apart (an email's lines are often labels and
 * values with no end punctuation: "Order date: Mon, Nov 30, 2026", "Questions?"); a line is joined to the next only when it
 * runs on (RUNS_ON_RE) or the next starts in lower case, and a blank line always ends one.
 */
function cancelSentences(unquoted: string): string[] {
  // One plainCancelText pass over the whole body, not one per line (a 200 KB email of short lines stays fast): each line
  // break becomes a marker that also says whether the next line starts in lower case.
  const lines = unquoted.replace(/[\uE000\uE001]/g, ' ').split(/\r?\n/);
  const marked = lines.map((l, i) => (i === 0 ? '' : /^\s*[a-z]/.test(l) ? LINE_LOWER : LINE_OTHER) + l).join('');
  const parts = plainCancelText(marked).split(/([\uE000\uE001])/);
  const out: string[] = [];
  let cur: string[] = [];
  const flush = () => {
    if (cur.length) for (const s of cur.join(' ').split(SENTENCE_END_RE)) if (s) out.push(s);
    cur = [];
  };
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i].trim();
    if (!line) { flush(); continue; }
    if (cur.length && !(RUNS_ON_RE.test(cur[cur.length - 1]) || parts[i - 1] === LINE_LOWER)) flush();
    cur.push(line);
  }
  flush();
  return out;
}
const LINE_LOWER = '\uE000';
const LINE_OTHER = '\uE001';

/** A reply or forward subject ("Re:", "Fwd:", "FW:", and the German "AW:"/"WG:"). Never an applied cancel. */
const REPLY_OR_FORWARD_RE = /^\s*(?:re|fwd?|fw|aw|wg)\s*(?:\[\d{1,3}\])?\s*:/i;

// A store's own stated-cancel subjects, matched against the whole subject (plainCancelText) so nothing can be added to them.
// The order number allowed after "order" ("#111-2223334-4445556", "no. 2000123456789") is the (?: (?:number |no\.? )?#? ?...) part.
// One literal per store (Semgrep refuses regexes built at run time). Shape: "your [<store> ]order[ <number>][ of|for <items>] has been|was|is cancel(l)ed[ successfully][, no action needed]."
const AMAZON_ORDER_CANCELLED_RE = /^your (?:[a-z.]{2,20} )?order(?: (?:number |no\.? )?#? ?(?=[a-z0-9-]{0,30}\d)[a-z0-9-]{3,30})?(?: (?:of|for) [^?]{1,150}?)? (?:has been|was|is)(?: successfully)? cancel+ed(?: successfully)?(?:, no (?:further )?action (?:is )?(?:needed|required))?[.!]?$/;
const WALMART_ORDER_CANCELLED_RE = /^your (?:walmart(?:\.com)? )?order(?: (?:number |no\.? )?#? ?(?=[a-z0-9-]{0,30}\d)[a-z0-9-]{3,30})?(?: (?:of|for) [^?]{1,150}?)? (?:has been|was|is)(?: successfully)? cancel+ed(?: successfully)?(?:, no (?:further )?action (?:is )?(?:needed|required))?[.!]?$/;
const COSTCO_ORDER_CANCELLED_RE = /^your (?:costco(?:\.com)? )?order(?: (?:number |no\.? )?#? ?(?=[a-z0-9-]{0,30}\d)[a-z0-9-]{3,30})?(?: (?:of|for) [^?]{1,150}?)? (?:has been|was|is)(?: successfully)? cancel+ed(?: successfully)?(?:, no (?:further )?action (?:is )?(?:needed|required))?[.!]?$/;
const LENOVO_ORDER_CANCELLED_RE = /^your (?:lenovo )?order(?: (?:number |no\.? )?#? ?(?=[a-z0-9-]{0,30}\d)[a-z0-9-]{3,30})?(?: (?:of|for) [^?]{1,150}?)? (?:has been|was|is)(?: successfully)? cancel+ed(?: successfully)?(?:, no (?:further )?action (?:is )?(?:needed|required))?[.!]?$/;
const TARGET_ORDER_CANCELLED_RE = /^your (?:target(?:\.com)? )?order(?: (?:number |no\.? )?#? ?(?=[a-z0-9-]{0,30}\d)[a-z0-9-]{3,30})?(?: (?:of|for) [^?]{1,150}?)? (?:has been|was|is)(?: successfully)? cancel+ed(?: successfully)?(?:, no (?:further )?action (?:is )?(?:needed|required))?[.!]?$/;
const BESTBUY_ORDER_CANCELLED_RE = /^your (?:best buy )?order(?: (?:number |no\.? )?#? ?(?=[a-z0-9-]{0,30}\d)[a-z0-9-]{3,30})?(?: (?:of|for) [^?]{1,150}?)? (?:has been|was|is)(?: successfully)? cancel+ed(?: successfully)?(?:, no (?:further )?action (?:is )?(?:needed|required))?[.!]?$/;
const SAMS_ORDER_CANCELLED_RE = /^your (?:(?:sam's club|sams club|club pickup|sam's club pickup) )?order(?: (?:number |no\.? )?#? ?(?=[a-z0-9-]{0,30}\d)[a-z0-9-]{3,30})?(?: (?:of|for) [^?]{1,150}?)? (?:has been|was|is)(?: successfully)? cancel+ed(?: successfully)?(?:, no (?:further )?action (?:is )?(?:needed|required))?[.!]?$/;
const ITEMS_CANCELLED_RE = /^(?:\d{1,3} )?item(?:s|\(s\))? cancel+ed(?: successfully)?(?:(?::| -)? [^?]{1,200})?[.!]?$/;
const ORDER_CANCELLED_RE = /^order cancel+ed[.!]?$/;
const CANCELED_PREFIX_RE = /^cancel+ed: [^?]{1,290}$/;

/** Per store: the sender's domain (or a subdomain of it) and the subjects that state a cancel. Unknown stores never apply one. */
const CANCEL_TEMPLATES: readonly { domain: RegExp; subjects: readonly RegExp[] }[] = [
  { domain: /(?:^|\.)amazon\.com$/, subjects: [AMAZON_ORDER_CANCELLED_RE, ITEMS_CANCELLED_RE, ORDER_CANCELLED_RE, CANCELED_PREFIX_RE] },
  {
    domain: /(?:^|\.)walmart\.com$/,
    subjects: [WALMART_ORDER_CANCELLED_RE, ITEMS_CANCELLED_RE, ORDER_CANCELLED_RE, CANCELED_PREFIX_RE,
      /^(?:an|one|some) items? in your order (?:was|were|has been|have been) cancel+ed[.!]?$/],
  },
  { domain: /(?:^|\.)costco\.com$/, subjects: [COSTCO_ORDER_CANCELLED_RE] },
  { domain: /(?:^|\.)lenovo\.com$/, subjects: [LENOVO_ORDER_CANCELLED_RE] },
  { domain: /(?:^|\.)target\.com$/, subjects: [TARGET_ORDER_CANCELLED_RE] },
  { domain: /(?:^|\.)bestbuy\.com$/, subjects: [BESTBUY_ORDER_CANCELLED_RE] },
  { domain: /(?:^|\.)samsclub\.com$/, subjects: [SAMS_ORDER_CANCELLED_RE] },
];

/**
 * True when `from` is a store in CANCEL_TEMPLATES and `subject` is one of that store's stated-cancel subjects. Only the
 * sender's real address counts (senderAddress): a display name ("auto-confirm@amazon.com" <x@elsewhere.test>) or a
 * forwarding alias that only names the store never does, and the domain must be the store's own or a subdomain of it.
 */
export function storeCancelSubject(from: string, subject: string): boolean {
  const domain = senderAddress(from).split('@')[1] ?? '';
  const store = CANCEL_TEMPLATES.find(t => t.domain.test(domain));
  if (!store) return false;
  const s = plainCancelText(String(subject ?? '').slice(0, 300));
  return store.subjects.some(re => re.test(s));
}

const WEEKDAY = String.raw`(?:mon|tues|wednes|thurs|fri|satur|sun)day`;
// A date written day first ("6 December", "6th of Dec") or ISO ("2026-12-06").
const DAY_MONTH = String.raw`\d{1,2}(?:st|nd|rd|th)? (?:of )?${MONTH}\b`;
const ISO_DATE = String.raw`\d{4}-\d{2}-\d{2}\b`;
// Conditions and asks, anywhere in the email. "If you have questions", "if you didn't request this" and a phishing warning
// ("if you receive such a request, please do not respond") are not conditions.
const CONDITION_RE = new RegExp([
  String.raw`\bunless\b`,
  String.raw`\bif\b(?! you (?:did not|didn't|do not|don't) (?:request|recogni[sz]e|make|place|authori[sz]e|initiate)| you (?:have|had) (?:any |more |further |other )?(?:questions?|concerns?)| you (?:receive|get) (?:such|any such|a similar) (?:an? )?(?:requests?|emails?|messages?|calls?|texts?)\b)[^.!?]{0,80}?(?:\b(?:not|never|no|fails?|failed|declined?|expires?|expired|unpaid|unable)\b|n't\b)`,
  String.raw`\b(?:or else|otherwise)\b`,
  String.raw`\bor (?:it|they|we|your|the|this|these|those|you)\b[^.!?]{0,60}?cancel`,
  String.raw`\bwithout (?:a |your )?(?:response|reply|payment|answer)\b`,
  // A cancel still to come, or one that could happen: "will be cancelled", "we'll cancel", "is scheduled to be cancelled".
  // Not a negated one ("could not cancel", "will not be cancelled"): NEGATED_CANCEL_RE reads that as a doubt.
  String.raw`(?:\b(?:will|would|may|might|could|shall|can|should|must|going to|scheduled to|set to)|'ll)(?: (?:also|then|soon|now|still|just|be|get|have|been|[a-z]+ly)){0,3} cancel`,
  // A rule in the present tense: "orders are automatically cancelled", "your order is cancelled automatically".
  String.raw`\b(?:is|are) (?:automatically cancel+ed|cancel+ed automatically)\b`,
].join('|'));
// Deadlines and times, read one sentence at a time: a sentence about the refund ("your refund posts in 3-5 business days")
// with no cancel word in it is skipped.
const DEADLINE_RE = new RegExp([
  String.raw`\bby (?:the )?(?:end\b|\d|${MONTH}\b|${WEEKDAY}|today|tonight|tomorrow|midnight|noon|(?:this|next) (?:week|weekend|month|morning|afternoon|evening|${WEEKDAY}))`,
  String.raw`\b(?:within|before(?! (?:placing|making|submitting|you place|you make|you submit) (?:another|a new|your next) order\b)|until|till|deadline|today|tonight|tomorrow)\b`,
  String.raw`\b(?:this|next|coming) (?:week|weekend|month|${WEEKDAY})`,
  String.raw`\bin (?:(?:a|the next) )?(?:\d{1,3}(?:-\d{1,3})?|one|two|three|four|five|six|seven|eight|nine|ten|few|couple(?: of)?|several) (?:more )?(?:business |calendar )?(?:hours?|hrs?|days?|weeks?|minutes?|mins?)\b`,
  String.raw`\bat (?:\d{1,2}(?::\d{2})? ?[ap]\.?m\b|midnight|noon|\d{1,2}:\d{2})`,
  String.raw`\b\d{1,2}(?::\d{2})? ?[ap]\.?m\b`,
].join('|'));
// A payment or answer due on a date: "Payment due 6 December", "due by Friday", "due 2026-12-06". Not "due to".
const DUE_RE = new RegExp(String.raw`\bdue (?!to\b)(?:(?:by|on|before) )?(?:${WEEKDAY}|${MONTH}\b|${DAY_MONTH}|\d{1,2}/\d{1,2}\b|${ISO_DATE}|today|tonight|tomorrow|now|immediately)`);
// An ask to keep the order: "Complete payment to keep your order", "Reply YES to keep it". A stated cancel never asks this.
const KEEP_ASK_RE = new RegExp([
  String.raw`\bto keep (?:it|them|this (?:order|item)|these items|(?:your|the) (?:order|items?|purchase|reservation))\b`,
  String.raw`\breply (?:with )?["']?(?:yes|y|keep|cancel|no(?! (?:later|longer|need)\b))\b`,
].join('|'));
// A date: "on Friday", "on Dec 6", "on the 6th", "on 6 December", "on 12/6" in any sentence, and a weekday or a date in a
// sentence with a cancel word. Not an ask by itself, but the cancel may still be to come, so it is never applied.
const ON_DATE_RE = new RegExp(String.raw`\bon (?:${WEEKDAY}|${MONTH}\b|the \d{1,2}(?:st|nd|rd|th)?\b|\d{1,2}/\d{1,2}|${DAY_MONTH}|${ISO_DATE})`);
const DATE_NEAR_RE = new RegExp(String.raw`\b(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?\b|\b${MONTH}\.? \d{1,2}(?:st|nd|rd|th)?\b|\b${DAY_MONTH}|\b\d{1,2}/\d{1,2}\b|\b${ISO_DATE}`);
const REFUND_LINE_RE = /\b(?:refunds?|refunded|credit(?:ed)?|statement|bank|card issuer|reversed|reversal|authori[sz]ations?|pending charges?|(?:temporary|pending) holds?|holds? (?:(?:will be|have been|has been|were|was|are|is) )?released)\b/;
// A date that labels when the order was placed ("Order date: Mon, Nov 30, 2026", "Placed on Monday, November 30, 2026"),
// and a deadline already missed given as the reason ("it wasn't picked up by Dec 6"): both past, so never a cancel still
// to come. Dropped from a sentence before its date checks.
const LABEL_DATE_RE = new RegExp(String.raw`\b(?:order date|order placed(?: on)?|placed(?: on)?|ordered(?: on)?|date (?:ordered|placed)|purchase date|purchased(?: on)?|invoice date):? ${WEEKDAY_SRC}(?:${DATE_SRC}|${DAY_MONTH}|${ISO_DATE})(?:,? \d{4})?`, 'g');
const PAST_MISS_RE = new RegExp(String.raw`\b(?:was not|wasn't|were not|weren't|had not been|hadn't been|was never|were never) (?:picked up|collected|claimed|paid(?: for)?|received|confirmed)(?: in time)? (?:by|before|on|within) (?:${WEEKDAY_SRC}(?:${DATE_SRC}|${DAY_MONTH})(?:,? \d{4})?|the (?:due date|deadline|pickup date)|\d{1,2}(?:-\d{1,2})? (?:business )?(?:days?|hours?))`, 'g');
// Something that may not be a cancel at all: a negation before a cancel word ("no items were cancelled", "has not been
// cancelled", "we were unable to cancel"), or an undo. Read within one clause: "we couldn't verify your payment, so we cancelled
// your order" states a cancel. A courtesy line ("if you didn't request this cancellation") is not a negation.
const NEGATED_CANCEL_RE = /(?:\b(?:no|not|never|none|nothing|unable|cannot)\b|n't\b)(?! (?:request|recogni[sz]e|make|place|authori[sz]e|initiate|expect)\b)[^.!?,;]{0,50}?cancel/;
const UNDONE_RE = /\b(?:reinstat|restor|un-?cancel|re-?activat)|\bput (?:it|them|(?:your|the) (?:order|items?)) back\b|\bundo\b/;
// A cancel that waits on something ("cancelled pending verification"), takes effect later ("effective December 6th"), or
// sits next to another order. Held for later mail to settle; not an ask.
const UNSETTLED_RE = new RegExp([
  String.raw`\bpending (?:verification|review|payment|confirmation|approval|investigation|further review|your)\b`,
  String.raw`\bcancel+ed,? pending\b`,
  String.raw`\beffective\b(?! (?:immediately|now|today)\b)`,
  String.raw`\btakes? effect\b`,
  String.raw`\b(?:your|the|any|an) other orders?\b|(?<!\b(?:placing|making|submitting|you place|you make|you submit) )\banother order\b`,
].join('|'));
// A cancel of something that is not the order: a return, a refund, an exchange, a subscription, an appointment ("Canceled:
// return pickup for Desk Lamp", "Your return was canceled"). Read one sentence at a time; never applied as an order cancel.
// "Cancellation refund" and "a refund for the items that were cancelled" are about the order's own cancel.
const OTHER_THING = String.raw`(?:returns?|refunds?|exchanges?|replacements?|subscriptions?|memberships?|appointments?|reservations?|bookings?|trials?|auto-?renewals?)`;
const OTHER_CANCEL_RE = new RegExp([
  String.raw`\bcancel+(?:ed|ation):? (?:of )?(?:your |the |a |this )?(?!refund)${OTHER_THING}\b`,
  String.raw`\bcancel+ation of (?:your |the |a |this )?refunds?\b`,
  String.raw`\b${OTHER_THING}(?: (?:pick-?up|request|label|shipment|order))?(?: (?:for|of) (?:(?!\b(?:that|which|who)\b)[^.!?,;]){1,60}?)? (?:was|were|has been|have been|is|are|got|had been)(?: (?:also|now|successfully))? cancel+ed\b`,
].join('|'));
const TAKES_EFFECT_RE = /\b(?:takes? effect|effective)\b/;
// Only some of the order: "an item", "one of your items", "one or more items", "partially". Never the whole order.
const PARTIAL_RE = /\b(?:an|one) item\b|\bone of (?:your|the) items\b|\bone or more items?\b|\bpartial(?:ly)?\b/;
// "Some items were canceled": not a whole-order cancel by its wording, but an amount that covers the order still is one.
const SOME_ITEMS_RE = /\bsome (?:of (?:your|the) )?items?\b/;
// Wording that says other items remain: the cancel never covers the whole order, whatever the amount.
const OTHERS_REMAIN_RE = new RegExp([
  String.raw`\b(?:other|remaining) items?\b|\brest of (?:your|the) order\b`,
  String.raw`\bwill still (?:ship|arrive|be (?:shipped|delivered))\b|\b(?:items?|others?) will (?:ship|arrive)\b|\bwill arrive as scheduled\b`,
  String.raw`\b(?:you'll|you will) still (?:receive|get)\b|\bstill on (?:its|their) way\b`,
  String.raw`\bthe rest\b(?: of (?:your|the) (?:order|items?))? (?:ships?|will|is|are)\b`,
  String.raw`\b(?:(?:was|were|is|are) not|(?:has|have) not been|isn't|aren't|wasn't|weren't) affected\b|\bunaffected\b`,
].join('|'));

// "Your order", "your Target order", "your Club Pickup order" has been cancelled: the whole order.
const STORE_WORD = String.raw`(?:(?:amazon(?:\.com)?|walmart(?:\.com)?|target|best buy|costco(?:\.com)?|lenovo|sam's club|club pickup|drive up|pickup|online) )?`;
const WHOLE_CANCEL_RE = new RegExp(String.raw`\b(?<!\b(?:in|from|of|on|to) )(?:your|the|this) ${STORE_WORD}(?:entire |whole )?order (?:has been|was|is|has) (?:been )?cancel+ed\b|\bcancel+ed your (?:entire |whole )?order\b|\border cancel+ation confirmed\b`, 'i');
// Wording that says something WAS cancelled ("will cancel", "cancel your order" and "request to cancel" are not in it).
const STATED_RE = new RegExp([
  WHOLE_CANCEL_RE.source,
  String.raw`\b(?:has|have|had|was|were|been|is|are) (?:been )?(?:[a-z]+ly )?cancel+ed\b`,
  String.raw`\bwe(?:'ve| have)? cancel+ed\b`,
  String.raw`\bwe (?:had to|did) cancel\b`,
  String.raw`\b(?:confirms|confirmed) (?:the |your |this )?cancel+ations?\b`,
  String.raw`\bcancel+ation (?:is |was |has been )?confirmed\b`,
  String.raw`\bitem(?:s|\(s\))? (?:was |were |has been |have been )?cancel+ed\b`,
  String.raw`^(?:order )?cancel+ed\b`,
  String.raw`\bsuccessfully cancel+ed\b|\bcancel+ed successfully\b`,
].join('|'), 'i');

// Asks. A keep-or-cancel question, read anywhere in the email.
const KEEP_OR_CANCEL_RE = /\bkeep or cancel\b|\bcancel or keep\b/;
const ASK_CORE_RE = new RegExp([
  KEEP_OR_CANCEL_RE.source, STILL_WANT_SRC,
  String.raw`\bconfirm (?:that |whether |if )?you (?:still (?:want|need|wish)|(?:want|wish) to keep)\b`,
  String.raw`\blet(?:ting)? us know (?:if|whether) you(?:'d| would)? (?:still (?:want|need|wish)\b|like to (?:keep|cancel)\b)`,
].join('|'));
// An answer due by a date ("reply by Dec 6", "if we don't hear from you by 6 December"), read one sentence at a time.
// "Please do not reply to this email" never is one.
const ASK_DATE_SRC = String.raw`\b(?:by|before|no later than) ${WEEKDAY_SRC}(?:${DATE_SRC}|${DAY_MONTH}|${ISO_DATE})`;
const REPLY_BY_DATE_RE = new RegExp(String.raw`(?<!\b(?:do not|don't|never|no need to) )\b(?:respond|reply|answer|confirm|let us know)\b[^.?!]{0,60}?${ASK_DATE_SRC}|${HEAR_FROM_YOU_SRC}[^.?!]{0,30}?${ASK_DATE_SRC}`);
// What a dated ask must be about to be the store asking: keeping or cancelling, paying, or picking up. "Reply by Dec 4 if
// your address is wrong" and "let us know by Dec 4 if anything looks wrong" are not.
const ASK_TOPIC_RE = /\b(?:keep|cancel\w*|still (?:want|need|wish)|pay|payment|paid|billing|pick(?:ed)?[ -]?up|pickup|collect(?:ed)?)\b/;
const ENDS_IN_QUESTION_RE = /\?['")\]]*$/;

/** An answer due by a date about keeping, cancelling, paying or picking up: in one sentence, or the question just before it. */
function datedAsk(segments: readonly string[]): boolean {
  for (let i = 0; i < segments.length; i++) {
    if (!REPLY_BY_DATE_RE.test(segments[i])) continue;
    if (ASK_TOPIC_RE.test(segments[i])) return true;
    const prev = i > 0 ? segments[i - 1] : '';
    if (ENDS_IN_QUESTION_RE.test(prev) && ASK_TOPIC_RE.test(prev)) return true;
  }
  return false;
}

/** What the cancel checks read in one email. `text` is the subject and the unquoted body, plain (plainCancelText). */
export type CancelCues = {
  text: string;
  /** The subject, then the unquoted body one sentence at a time (lines kept apart, see cancelSentences). */
  segments: readonly string[];
  /** A cancel word appears. */
  cancel: boolean;
  /** A condition, deadline, time, ask or cancel still to come: the store may be asking, so nothing is applied. */
  threat: boolean;
  /** A date on or next to the cancel ("on Dec 6"): it may still be to come, so nothing is applied. */
  dated: boolean;
  /** A cancel that waits on something, takes effect later or sits next to another order: held, not an ask. */
  unsettled: boolean;
  /** A negation, a question, an undo, or a cancel of something else (a return, a subscription): it may not be an order cancel. */
  review: boolean;
  /** Wording about only some of the order (or other items remaining). */
  partial: boolean;
  /** "Some items": not a whole-order cancel by its wording, though the amount may still cover the order. */
  some: boolean;
  /** Wording that says other items remain: the cancel never covers the whole order. */
  othersRemain: boolean;
};

/**
 * Every cancel cue in the email. Each check is one pass over the text or over one sentence: linear in the email's length.
 * The last answer is kept, as parsing one email asks more than once.
 */
export function cancelCues(subject: string, body: string): CancelCues {
  if (lastCues && lastCues.subject === subject && lastCues.body === body) return lastCues.cues;
  const cues = readCancelCues(subject, body);
  lastCues = { subject, body, cues };
  return cues;
}
let lastCues: { subject: string; body: string; cues: CancelCues } | undefined;

function readCancelCues(subject: string, body: string): CancelCues {
  const subj = plainCancelText(stripFwdPrefix(String(subject ?? '')).slice(0, 1000));
  const unquoted = unquotedBody(body);
  const text = `${subj} . ${plainCancelText(unquoted)}`;
  const segments = [subj, ...cancelSentences(unquoted)];
  let threat = CONDITION_RE.test(text) || ACTION_NEEDED_BODY_RE.test(text) || ASK_CORE_RE.test(text) || KEEP_ASK_RE.test(text);
  let dated = false;
  let review = NEGATED_CANCEL_RE.test(text) || UNDONE_RE.test(text);
  for (const seg of segments) {
    const s = seg.replace(LABEL_DATE_RE, ' ').replace(PAST_MISS_RE, ' ');
    const hasCancel = s.includes('cancel');
    const timed = hasCancel || !REFUND_LINE_RE.test(s);
    // When a cancel takes effect ("This takes effect at 23:59") is not a deadline for the buyer: UNSETTLED_RE holds it.
    if (!threat && timed && !TAKES_EFFECT_RE.test(s) && (DEADLINE_RE.test(s) || DUE_RE.test(s) || REPLY_BY_DATE_RE.test(s))) threat = true;
    if (!dated && ((timed && ON_DATE_RE.test(s)) || (hasCancel && DATE_NEAR_RE.test(s)))) dated = true;
    if (!review && hasCancel && (ENDS_IN_QUESTION_RE.test(s) || OTHER_CANCEL_RE.test(s))) review = true;
  }
  const othersRemain = OTHERS_REMAIN_RE.test(text);
  return {
    text, segments, cancel: text.includes('cancel'), threat, dated, unsettled: UNSETTLED_RE.test(text), review,
    partial: othersRemain || PARTIAL_RE.test(text), some: SOME_ITEMS_RE.test(text), othersRemain,
  };
}

/** True when something in the email holds a cancel (cancelCues): it is never applied. */
function cancelHeld(c: CancelCues): boolean {
  return c.threat || c.dated || c.unsettled || c.review;
}

/** True when the subject or body says something was cancelled and nothing in the email holds it (see cancelCues). */
export function cancelStated(subject: string, body: string): boolean {
  const c = cancelCues(subject, body);
  return STATED_RE.test(c.text) && !cancelHeld(c);
}

/**
 * True when the subject or body threatens a cancel: a cancel word with a condition, deadline, time or ask anywhere in the
 * email ("Pay by Friday or your order is cancelled", "Unpaid orders are cancelled within 3 days"). An ask, never a cancel.
 */
export function cancelThreatened(subject: string, body: string): boolean {
  const c = cancelCues(subject, body);
  return c.cancel && c.threat;
}

/** True when a cancel email is not applied (see CancelInfo.confirmed; the Email tab shows a "cancel not applied" note). */
export function cancelNotConfirmed(r: { kind: string; cancel?: { confirmed?: boolean } }): boolean {
  return r.kind === 'cancelled' && r.cancel?.confirmed === false;
}

/** What an action-needed email gives: the deadline as the email states it ('by Dec 6', 'within 2 days'), or ''. */
export type ActionInfo = { deadline: string };

const DEADLINE_DATE_RE = new RegExp(DEADLINE_DATE_SRC, 'i');
// A date right after the ask ("respond by Dec 6") beats an earlier delivery date ("due to arrive by Dec 10").
const DEADLINE_ASKED_RE = new RegExp(String.raw`\b(?:respon(?:d|se)|reply|answer|confirm|let us know)\b[^.?!]{0,40}?${DEADLINE_DATE_SRC}`, 'i');
// Subjects under which a cancel threat in the body is the store asking: payment trouble, or an order waiting to be picked up.
const PAY_OR_PICKUP_SUBJECT_RE = /\b(?:payment|billing|declined)\b|\bpick-?\s?up\b|\bpicked up\b|\bready to collect\b/;
const RETURN_PICKUP_RE = /\breturn pick-?\s?up\b|\breturn will be picked up\b/;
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

/**
 * What a cancel email cancelled. `applies` is parseOrderEmail's verdict (a store's own stated cancel with nothing holding it);
 * without one, the email applies when it states a cancel and nothing holds it (cancelStated).
 */
export function cancelDetails(subject: string, rawBody: string, undeliverable = false, applies?: boolean): CancelInfo {
  const body = String(rawBody ?? '');
  const cues = cancelCues(subject, body);
  const held = cancelHeld(cues);
  const whole = WHOLE_CANCEL_RE.test(cues.text) && !cues.partial && !cues.some && !held;
  const released = body.match(RELEASED_RE);
  let amount = released ? money(released[1]) : extractCost(body, 'cancelled');
  if (!amount) {
    // One dollar figure in the whole email can only be what was cancelled.
    const figures = [...new Set([...body.matchAll(/\$\s*([\d,]+\.\d{2})/g)].map(m => money(m[1])))];
    if (figures.length === 1) amount = figures[0];
  }
  const stated = applies ?? (STATED_RE.test(cues.text) && !held);
  const by = cancelledBy(cues.text);
  return { amount, whole, ...(by ? { by } : {}), ...(cues.partial ? { partial: true as const } : {}), ...(cues.review ? { doubt: true as const } : {}), ...(undeliverable ? { undeliverable: true } : stated ? {} : { confirmed: false }) };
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
  /** The original sender a trusted forwarder vouched for (lib/forwardedSender.ts trustedForward), when there is one. */
  trustedFrom?: string;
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
  paymentLast4?: string; // the paying card's last 4 when the email names it (Uber gift-card receipts): the import picks the card by it
  amazonReward?: AmazonReward; // Amazon "Gift Card Reward" email: a credit on the named order (lib/amazonRewardDb.ts), never an order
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
  const uber = platform === 'Uber' ? parseUberGiftReceipt(body) : null;
  const undeliverable = platform === 'Amazon' && isAmazonUndeliverable(subject, body);
  const amazonReward = platform === 'Amazon' ? parseAmazonReward(subject, body) : null;
  // Buying-group mail has its own path (lib/escalation.ts): it never becomes 'action-needed'.
  // Uber: only its gift-card receipt is an order; ride and Eats mail is not, and never asks anything of an order.
  const store = platform !== 'BuyingGroup' && platform !== 'Uber' && !isGroupSender(emailAddresses(from));
  let kind: EmailKind = payment ? 'payment' : amazonReward ? 'other' : platform === 'Uber' ? (uber ? 'ordered' : 'other') : undeliverable ? 'cancelled' : emailKind(subject, store);
  // Applied as a cancel only when the store's own stated-cancel email says so and nothing in it holds the cancel.
  let applies = undeliverable;
  if (!payment && !undeliverable && !amazonReward && store) {
    const cues = cancelCues(subject, body);
    if (kind === 'cancelled') {
      const replyOrForward = !!fwd || REPLY_OR_FORWARD_RE.test(outerSubject) || REPLY_OR_FORWARD_RE.test(subject);
      // Only the store's own address applies a cancel: the sender as it reached us, or the one a trusted forwarder
      // authenticated (an addy.io alias's From is the alias). Never the sender an alias or forward block merely names.
      if (!replyOrForward && !cancelHeld(cues) && storeCancelSubject(input.trustedFrom || outerFrom, subject)) applies = true;
      // A condition, deadline, ask or cancel still to come under a cancel subject: the store is asking.
      else if (cues.threat) kind = 'action-needed';
    } else if (kind === 'ordered' || kind === 'delayed' || kind === 'other') {
      // An order confirmation's courtesy lines ("let us know if you'd like to cancel") never hold the import; a delay or an
      // unknown subject is where a keep-or-cancel question hides. A dated ask counts only about keeping, cancelling, paying
      // or picking up, within one sentence (datedAsk): "Reply by Dec 4 if your address is wrong" is not one.
      const asks = kind === 'ordered'
        ? KEEP_OR_CANCEL_RE.test(cues.text) || datedAsk(cues.segments)
        : ASK_CORE_RE.test(subjectHead(subject)) || ASK_CORE_RE.test(cues.text) || datedAsk(cues.segments);
      // "Payment declined" or "Ready for pickup" with "pay by Dec 6 or your order is cancelled".
      const s = plainCancelText(stripFwdPrefix(subject).slice(0, 300));
      const threatened = cues.cancel && cues.threat && PAY_OR_PICKUP_SUBJECT_RE.test(s) && !RETURN_PICKUP_RE.test(s);
      if (asks || threatened) kind = 'action-needed';
    }
  }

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
  let orderNumber = payment ? '' : platform === 'Uber' ? (uber?.orderNumber ?? '') : extractOrderNumber(`${subject}\n${body}`) || orderNumberFromLinks(body);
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
    itemDescription: uber?.item || itemFromSubject(subject) || (undeliverable ? itemFromUndeliverableSubject(subject) : '') || itemFromBody(platform, body) || parts[0]?.itemDescription || '',
    cost: payment ? payment.amount : uber ? uber.cost : amazonReward ? 0 : extractCost(body, kind),
    shippingAddress: payment ? '' : kind === 'address-updated' ? titleCaseCity(extractShippingAddress(body)) : extractShippingAddress(body),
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
    ...(kind === 'cancelled' ? { cancel: cancelDetails(subject, body, undeliverable, applies) } : {}),
    ...(kind === 'action-needed' ? { action: actionDetails(subject, body) } : {}),
    ...(kind === 'refund' && platform === 'Walmart' ? { refund: walmartRefundDetails(subject, body) } : {}),
    ...(kind === 'delayed' ? { delay: delayDetails(body) } : {}),
    ...(parts.length ? { extraOrders: parts.slice(1) } : {}),
    ...(payment ? { payment } : {}),
    ...(platform === 'Amazon' && (kind === 'ordered' || kind === 'shipped') && !parts.length && amazonOrderLink(body, orderNumber) ? { orderLink: amazonOrderLink(body, orderNumber) } : {}),
    ...costcoSubtotalField(platform, kind, body),
    ...(uber?.last4 ? { paymentLast4: uber.last4 } : {}),
    ...(amazonReward ? { amazonReward } : {}),
  };
}

/**
 * Uber's gift-card receipt ("Thanks for your ... gift card purchase", Total, Gift card amount, Product name, the card).
 * It has no order number, so the receipt's own time names the order (UBER-YYYYMMDD-HHMM): the same receipt, direct or
 * forwarded, is always the same order. Any other Uber mail (rides, Eats) returns null.
 */
export function parseUberGiftReceipt(body: string): { orderNumber: string; cost: number; item: string; last4?: string } | null {
  const t = String(body ?? '').split('\n').map(l => l.replace(/^(?:>\s*)+/, '').trim()).filter(Boolean).join('\n');
  if (!/\bgift card purchase\b/i.test(t)) return null;
  const money = (re: RegExp) => {
    const m = t.match(re);
    return m ? parseFloat(m[1].replace(/,/g, '')) : null;
  };
  const cost = money(/(?:^|\n)total\s*\$([\d,]+\.\d{2})/i);
  if (cost == null) return null;
  const face = money(/(?:^|\n)gift card amount\s*\$([\d,]+\.\d{2})/i);
  const when = t.match(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* (\d{1,2}), (\d{4})\s*,?\s*(\d{1,2}):(\d{2})\s*([AP]M)\b/i);
  let orderNumber = '';
  if (when) {
    const mon = 'janfebmaraprmayjunjulaugsepoctnovdec'.indexOf(when[1].slice(0, 3).toLowerCase()) / 3 + 1;
    const h = (parseInt(when[4], 10) % 12) + (/pm/i.test(when[6]) ? 12 : 0);
    const p2 = (n: number | string) => String(n).padStart(2, '0');
    orderNumber = `UBER-${when[3]}${p2(mon)}${p2(when[2])}-${p2(h)}${when[5]}`;
  }
  // "One4all Retail Therapy eGift" -> "$500 Retail Therapy eGC", the tracker's name for these cards.
  const product = (t.match(/(?:^|\n)product name\s*([^\n]+)/i)?.[1] ?? '').replace(/^one ?4 ?all\s+/i, '').replace(/\s*e-?gift(?:\s*card)?$/i, '').trim();
  const item = [face != null ? `$${face % 1 ? face.toFixed(2) : face}` : '', product || 'Uber gift card', product ? 'eGC' : ''].filter(Boolean).join(' ');
  const last4 = t.match(/\b(?:visa|mastercard|amex|american express|discover)\s*[•·*.x]+\s*(\d{4})\b/i)?.[1];
  return { orderNumber, cost, item, ...(last4 ? { last4 } : {}) };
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
  paymentLast4?: string; // the paying card's last 4 (Uber receipts): /api/import picks the card by it
  cancelled?: boolean;
  /** A cancel email the import does not apply was picked: it does not cancel the order (later mail or inbox triage settles it). */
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
  if (ordered?.paymentLast4) row.paymentLast4 = ordered.paymentLast4;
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
