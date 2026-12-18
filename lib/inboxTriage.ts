import { createHash } from 'node:crypto';
import { MAX_LINE_CHARS, cutLine } from './digestPrivate.ts';
import type { ParsedEmailOrder } from './emailMessage.ts';

// Inbox triage: mail the app did not recognize, mail it recognized but reads nothing from (dataUnused: kind 'other',
// and refunds the import only holds), cancel emails it did not apply (heldCancel) and a store's questions (heldAsk), is
// redacted and sent to a local model for a recommendation. Pure, no I/O (lib/inboxTriageRun.ts does the work).

/**
 * True when the importer matched the mail (kind 'other' or 'refund') but nothing in the app uses its data, so triage
 * should judge it like unrecognized mail. A refund with no payload is held as "needs-review" by the plan and only
 * alerted once, so without triage it was never judged or escalated (a store's refund email, for one). A row is used when it carries any payload a consumer reads. The consumers are
 * what lib/emailAutoImport.ts runs on every parsed row (lib/emailAutoImportPlan.ts planAutoImport and the calls after it):
 *   noise            -> plan.noise: deleted from the inbox (a rule already decided it)
 *   bgReceipt        -> plan.receipts: BuyingGroup receipt sync
 *   bgExpiry         -> plan.expiries: applyBgExpiries
 *   bgPriceChange    -> plan.priceChanges: applyBgPriceChanges
 *   bgUploadDeadline -> plan.held (needs-review): one held alert, nothing else written
 *   bfmrNotice       -> plan.held (needs-review): the same
 *   retailNotice     -> plan.held (needs-review): the same
 *   remittance       -> plan.remittances: recordRemittanceEmails
 *   egiftDelivery    -> ingestEgiftEmails (non-enumerable, read by name)
 *   returnLabel      -> applyWalmartReturnLabels
 *   amazonReturn     -> queueAmazonReturnLabelFetches
 *   amazonReturnEvent-> applyAmazonReturnEvents
 * Not payloads for a kind 'other' or 'refund' row, because the plan holds it as "needs-review" before any of them is read:
 * tracking, expected, cancel, refund (a Walmart refund the plan acts on is deleted from the inbox and cache before triage runs; one it holds stays and is judged), delay, extraOrders, orderLink, merchandiseSubtotal, itemDescription, cost, and
 * `payment` (only read with kind 'payment'). If the plan ever reads one of these for 'other' or 'refund', add it here.
 * A kind 'cancelled' row is not dataUnused (the plan reads its `cancel`), but one it did not apply is a triage candidate too:
 * see heldCancel.
 */
export function dataUnused(row: ParsedEmailOrder): boolean {
  if (row.kind !== 'other' && row.kind !== 'refund') return false;
  return !(row.noise || row.bgReceipt || row.bgExpiry || row.bgPriceChange || row.bgUploadDeadline || row.bfmrNotice || row.retailNotice || row.remittance
    || row.egiftDelivery || row.returnLabel || row.amazonReturn || row.amazonReturnEvent);
}

/**
 * True for a cancel email the import did not apply (`cancel.confirmed` false: not the store's own stated cancel, a reply or a
 * forward, or a doubt or date in it) and later mail has not settled yet. Consumers: lib/emailAutoImportPlan.ts planAutoImport
 * reads its `cancel` (resolveHeldCancel applies, removes or keeps it on every run while it is in the inbox), and triage judges
 * it so it is never left only held. One the plan settles is deleted from the inbox and cache before triage runs. Still a
 * recognized row (recognizedIds): its sender is a store the importer reads.
 */
export function heldCancel(row: ParsedEmailOrder): boolean {
  return row.kind === 'cancelled' && row.cancel?.confirmed === false;
}

/**
 * True for a store's question (kind 'action-needed'). The plan pushes one that names a known order and holds the rest (an
 * order not imported yet, account or cart mail): triage judges them all, so an ask is never only held. Still a recognized row.
 */
export function heldAsk(row: ParsedEmailOrder): boolean {
  return row.kind === 'action-needed';
}

/** The importer's platform and kind for a row triage judges with a "Note:" line (dataUnused, heldCancel or heldAsk); else undefined. */
export function triageMatched(row: ParsedEmailOrder | null | undefined): { platform: string; kind: string } | undefined {
  return row && (dataUnused(row) || heldCancel(row) || heldAsk(row)) ? { platform: row.platform, kind: row.kind } : undefined;
}

type CacheEntries = Iterable<readonly [string, ParsedEmailOrder | null]>;

/** Ids triage may judge: mail the importer did not recognize (null), mail whose data nothing uses, cancel emails not applied, and a store's questions. */
export function triageCandidates(entries: CacheEntries): string[] {
  return [...entries].filter(([, v]) => v === null || dataUnused(v) || heldCancel(v) || heldAsk(v)).map(([id]) => id);
}

/** Ids of mail the importer really reads: never a dataUnused row, so no sender it reads is marked as shared noise. */
export function recognizedIds(entries: CacheEntries): string[] {
  return [...entries].filter(([, v]) => v !== null && !dataUnused(v)).map(([id]) => id);
}

/** The group name a needs_parser report uses: the importer's platform, else the buying group's name, else 'other'. All lowercase. */
export function triageGroup(platform: string | null | undefined, buyingGroup: string | null | undefined): string {
  const ok = (s: string): boolean => /^[a-z0-9-]{1,24}$/.test(s);
  const p = String(platform ?? '').trim().toLowerCase();
  if (p && p !== 'unknown') return ok(p) ? p : 'other';
  const g = String(buyingGroup ?? '').trim().toLowerCase();
  return g && ok(g) ? g : 'other';
}

/** The model's ingest_kind when it is one short lowercase word, else undefined (it came from the mail, so only a plain word goes out). */
export function safeIngestKind(kind: string | null | undefined): string | undefined {
  const k = String(kind ?? '').trim().toLowerCase();
  return /^[a-z]{2,20}$/.test(k) ? k : undefined;
}

export const BODY_MAX_CHARS = 4000;
export const SUBJECT_MAX_CHARS = 300;

/** The first n characters, cut by code point so an emoji is never split into a lone half. */
export function cutChars(s: string, n: number): string {
  return Array.from(s).slice(0, n).join('');
}

/**
 * The lowercased domain of the sender address, or '' when there is none. Only the text after the last "@" counts,
 * and an address with a second "@" or a quote in it is refused: "service@paypal.com"@evil.example is evil.example's.
 */
export function senderDomain(from: string): string {
  const raw = String(from ?? '').trim();
  // With a display name the address is the part in <...>; the name may hold quotes and an "@" of its own.
  const addr = /<([^<>]*)>[^<>]*$/.exec(raw)?.[1] ?? raw;
  if (/["'`“”‘’]/.test(addr) || addr.split('@').length !== 2) return '';
  return normalizeDomain(addr.slice(addr.lastIndexOf('@') + 1));
}

const MONTH = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?';
// What must survive the number rule: dates and currency amounts.
const KEEP = [
  '\\b\\d{4}-\\d{2}-\\d{2}\\b',
  `\\b${MONTH}\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{4}\\b`,
  `\\b\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTH},?\\s+\\d{4}\\b`,
  '[$€£¥]\\s?\\d[\\d,]*(?:\\.\\d+)?',
  '\\b\\d[\\d,]*\\.\\d{2}\\b',
  '\\b\\d{1,2}/\\d{1,2}/\\d{2,4}\\b',
].join('|');
// Groups of digits may be split by a space, dot, slash or hyphen (a hyphen may have a space on either side). A dot or
// slash before exactly two digits is left out of the run so "Qty 10 19.99" keeps its price.
const NUMBER_RE = new RegExp(`(${KEEP})|\\d(?:(?:\\s?-\\s?|\\s|[./](?!\\d{2}(?!\\d)))?\\d){5,}`, 'gi');

const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"')\]]+/gi;
// A link with no scheme: a host with a dot, then a path.
const BARE_LINK_RE = /\b(?:[a-z0-9-]+\.)+[a-z]{2,}\/[^\s<>"')\]]*/gi;
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PHONE_RE = /(?<![\w$]|\d[.,])(?:\+?\d{1,2}[\s.-])?(?:\(\d{3}\)\s?|\d{3}[\s.-]?)\d{3}[\s.-]?\d{4}(?!\d|-\d)/g;
const STREET_WORDS = 'St|Street|Ave|Avenue|Rd|Road|Blvd|Boulevard|Dr|Drive|Ln|Lane|Ct|Court|Way|Pl|Place|Pkwy|Parkway|Cir|Circle|Ter|Terrace|Trl|Trail|Hwy|Highway|Sq|Square|Loop';
// Anywhere in the text, since an HTML-only mail can come out as one line. A trailing direction (NW) goes with it.
// The suffix must be capitalised (or all caps) so "2 items on the way" is not a street.
const STREET_RE_WORDS = STREET_WORDS.split('|').flatMap(w => [w, w.toUpperCase()]).join('|');
const ADDRESS_RE = new RegExp(`\\b\\d{1,6}(?:\\s+[A-Za-z0-9][\\w'.-]*){1,5}?\\s+(?:${STREET_RE_WORDS})\\b\\.?(?:\\s+(?:NE|NW|SE|SW|N|S|E|W)\\b\\.?)?`, 'g');
// Streets with no suffix word, and PO boxes.
const ADDRESS_MORE_RE = /\b\d{1,6}\s+(?:Avenue of the [A-Z][a-z]+|Broadway\b)|\bP\.?\s?O\.?\s?Box\s+\d+\b/gi;
// Case matters here: two capital letters and a ZIP.
const STATE_ZIP_RE = /\b[A-Z]{2}\s+\d{5}(?:-\d{4})?\b/g;
// A ZIP after a comma and a state written out ("Springfield, Illinois 62704").
const COMMA_ZIP_RE = /,\s*[\p{L} ]{0,30}\d{5}(?:-\d{4})?\b/gu;
const NAME_CHAR = String.raw`[\p{L}\p{M}'’-]`;
// A first word in lower case is a name too ("Hi jane,"), unless it is one of these.
const NOT_A_NAME = 'and|there|all|everyone|team|from|to|the|your|you|we|our|this|that|just|so|is|a|an|it|valued|again';
const NAME = String.raw`(?:(?:Mr|Mrs|Ms|Miss|Mx|Dr)\.?\s+)?(?:\p{Lu}${NAME_CHAR}*|(?!(?:${NOT_A_NAME})(?![\p{L}\p{M}]))\p{Ll}${NAME_CHAR}*)(?:\s+\p{Lu}${NAME_CHAR}*){0,2}`;
// Anywhere, with \b: a greeting can follow a sentence or the sender's name in a one-line mail.
const GREETING_RE = new RegExp(String.raw`\b((?:[Hh]i|[Hh]ello|[Hh]ey|[Dd]ear|HI|HELLO|HEY|DEAR))[\s,]+${NAME}`, 'gu');
// Names after a label ("Ship to: Jane Doe"). The label is matched in any case; the words after it must be capitalised.
const NAME_LABEL_RE = /\b(?:(?:ship(?:ped)?|bill(?:ed)?|deliver(?:ed)?|sold) to\b\s*:?|(?:recipient|name|card ?holder(?: name)?|attn|attention)\b\s*:)\s*/giu;
const NAME_WORDS_RE = new RegExp(String.raw`^(?:(?:Mr|Mrs|Ms|Miss|Mx|Dr)\.? )?\p{Lu}${NAME_CHAR}*(?: \p{Lu}${NAME_CHAR}*){0,3}`, 'u');
// "Jane, your cart is waiting": a lone capitalised first word and a comma, unless it is an ordinary word.
const SUBJECT_NAME_RE = /^(\p{Lu}[\p{L}\p{M}'’-]*),\s*/u;
const COMMON_LEADS = new Set(['hurry', 'update', 'reminder', 'welcome', 'congratulations', 'thanks', 'sorry', 'urgent', 'important', 'attention', 'today', 'tomorrow', 'yes', 'no', 'please', 'note', 'alert', 'hello', 'hi', 'hey', 'dear', 'finally', 'breaking']);
// Bearer secrets that are often short: a PIN is 4 digits.
const SECRET_LABEL = String.raw`\b(?:PIN(?: number)?|pass ?code|security code|access (?:code|number)|claim code|redemption code|CVV|CVC|OTP|(?:(?:verification|gift(?: card)?|card|activation|one[- ]time)\s*)?code)\b`;
const SECRET_WINDOW = 30;
// Any token of 8 or more letters, digits and dashes that has both a letter and a digit.
const CODE_RE = /\b(?=[A-Z0-9-]{8,}\b)(?=[A-Z-]*\d)(?=[0-9-]*[A-Z])[A-Z0-9-]+\b/gi;
// Three or more short groups in capitals and digits ("XQ7K 9LMP 2WRT 4HJN"); case matters, and one group needs a digit.
const CODE_RUN_RE = /\b(?:[A-Z0-9]{3,6}[ -]){2,}[A-Z0-9]{3,6}\b/g;

const linkText = (m: string): string => {
  const trail = /[.,;:!?]+$/.exec(m)?.[0] ?? '';
  const host = m.replace(/^(?:https?:\/\/)?(?:www\.)?/i, '').split(/[/?#:]/)[0].toLowerCase().replace(/[^a-z0-9.-]/g, '');
  return `[link${host ? ` ${host}` : ''}]${trail}`;
};

// One spelling for what a mail can write many ways: full-width digits, ligatures, hidden characters and the dashes.
function normalizeText(s: string): string {
  return String(s ?? '').normalize('NFKC')
    .replace(/[­​-‍⁠﻿]/g, '')
    .replace(/[‐-―−]/g, '-');
}

// "Ship to: Jane Doe": the capitalised words right after a label are a name.
function redactLabelledNames(s: string): string {
  let out = '';
  let at = 0;
  for (const m of s.matchAll(NAME_LABEL_RE)) {
    const from = (m.index ?? 0) + m[0].length;
    if (from < at) continue;
    const name = NAME_WORDS_RE.exec(s.slice(from));
    if (!name) continue;
    out += `${s.slice(at, from)}[name]`;
    at = from + name[0].length;
  }
  return out + s.slice(at);
}

// What follows a secret's label: from the label to the value becomes " [code]". Null when nothing there looks like a value.
function secretTail(rest: string): string | null {
  let w = rest.slice(0, SECRET_WINDOW);
  // Never cut a token in two: its second half would be left in the clear.
  while (w.length < rest.length && /[A-Za-z0-9-]$/.test(w) && /[A-Za-z0-9-]/.test(rest[w.length])) w += rest[w.length];
  const stop = w.search(/[.!?](?:\s|$)/);
  if (stop >= 0) w = w.slice(0, stop);
  // "PIN is: 4821", "code - 55210": skip the punctuation and an "is". After ":", "#" or "=" the next word is the value even without a digit.
  const lead = /^[^A-Za-z0-9]*(?:is\b[^A-Za-z0-9]*)?/.exec(w)?.[0] ?? '';
  const labelled = /[:#=]/.test(lead);
  const first = [...w.matchAll(/[A-Za-z0-9][A-Za-z0-9-]*/g)].find(t => (t.index ?? 0) >= lead.length && (labelled || /\d/.test(t[0])));
  if (!first) return null;
  let end = (first.index ?? 0) + first[0].length;
  // The groups that follow: "AQ7X KRBNZK 49PL".
  for (let n = 0; n < 5; n++) {
    const g = /^ ([A-Za-z0-9-]+)(?![A-Za-z0-9-])/.exec(rest.slice(end));
    if (!g || !(/\d/.test(g[1]) || /^[A-Z0-9-]{3,8}$/.test(g[1]))) break;
    end += 1 + g[1].length;
  }
  // Any other token with a digit in the rest of the window goes too.
  const after = end < w.length ? w.slice(end).replace(/[A-Za-z0-9][A-Za-z0-9-]*/g, t => (/\d/.test(t) ? '[code]' : t)) : '';
  return ` [code]${after}${rest.slice(Math.max(end, w.length))}`;
}

function redactSecrets(s: string): string {
  const re = new RegExp(SECRET_LABEL, 'gi');
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    const from = m.index + m[0].length;
    const tail = secretTail(s.slice(from));
    if (tail === null) continue;
    s = s.slice(0, from) + tail;
    // Resume after the placeholder, which has the word "code" in it.
    re.lastIndex = from + ' [code]'.length;
  }
  return s;
}

const looksLikeCode = (t: string): boolean => {
  if (/^\d{1,2}-[a-z]{3,9}-\d{2,4}$/i.test(t)) return false; // a date: 28-Nov-2026
  const core = t.replace(/-\d+$/, ''); // a year or version at the end does not make a code: COVID-19
  return (core.match(/\d/g)?.length ?? 0) >= 2 && (core.match(/[a-z]/gi)?.length ?? 0) >= 2;
};

// Words the account itself holds (its names, saved address rules), removed whole-word and in any case.
function termsRe(terms: readonly string[]): RegExp | null {
  const list = [...new Set(terms.map(t => normalizeText(t).replace(/\s+/g, ' ').trim().toLowerCase()).filter(t => Array.from(t).length >= 3))]
    .sort((a, b) => b.length - a.length);
  if (!list.length) return null;
  const alt = list.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${alt})(?![\\p{L}\\p{N}])`, 'giu');
}

function redactText(s: string, extra: RegExp | null, subject = false): string {
  // Greeting names first: they are tied to a line. Then everything is one line, so a number split by a
  // non-breaking space or a line break is whole before the passes below look for it.
  const lines = normalizeText(s).split(/\r?\n/).map(l => l.replace(GREETING_RE, '$1 [name]'));
  let t = lines.join('\n').replace(/\s+/g, ' ').trim();
  if (subject) t = t.replace(SUBJECT_NAME_RE, (m: string, word: string) => (COMMON_LEADS.has(word.toLowerCase()) ? m : '[name], '));
  t = redactLabelledNames(t.replace(GREETING_RE, '$1 [name]'))
    .replace(ADDRESS_RE, '[address]')
    .replace(ADDRESS_MORE_RE, '[address]')
    .replace(STATE_ZIP_RE, '[address]')
    .replace(COMMA_ZIP_RE, ', [address]')
    .replace(URL_RE, linkText)
    .replace(EMAIL_RE, '[email]')
    .replace(BARE_LINK_RE, linkText);
  // After the email pass: a name cut out of an address would leave "[name]@example.com" whole.
  if (extra) t = t.replace(extra, '[name]');
  return redactSecrets(t)
    .replace(PHONE_RE, '[phone]')
    .replace(CODE_RE, m => (looksLikeCode(m) ? '[code]' : m))
    .replace(NUMBER_RE, (m, keep) => (keep ? m : '[number]'))
    .replace(CODE_RUN_RE, m => (/\d/.test(m) ? '[code]' : m))
    .trim();
}

/**
 * The one string sent to the model: the sender's domain, then subject and body with personal data removed.
 * extraTerms (the account's own names and saved address rules) are removed verbatim, in any case.
 */
export function redactForTriage(m: { fromDomain: string; subject: string; text: string; matchedPlatform?: string; matchedKind?: string }, extraTerms: readonly string[] = []): string {
  const domain = String(m.fromDomain ?? '').replace(/[^a-z0-9.-]/gi, '').toLowerCase();
  const extra = termsRe(extraTerms);
  // matchedPlatform is the importer's fixed platform name for a dataUnused row; anything else is left out.
  const platform = /^[A-Za-z0-9-]{1,24}$/.test(m.matchedPlatform ?? '') && m.matchedPlatform !== 'Unknown' ? m.matchedPlatform : '';
  const refund = m.matchedKind === 'refund';
  const note = refund
    ? `Note: The app read this as ${platform ? platform + ' ' : ''}refund mail but nothing records it. A refund is money the tracker keeps: answer "ingest" (ingest_kind "refund") or "review", never "ignore".\n`
    : m.matchedKind === 'cancelled'
      ? `Note: The app read this as ${platform ? platform + ' ' : ''}cancel mail but did not cancel the order: the store may be asking for something, or the cancel is not stated plainly. Answer "ingest" (ingest_kind "cancel") when it says the order or items were cancelled, otherwise "review", never "ignore".\n`
      : m.matchedKind === 'action-needed'
        ? `Note: The app read this as ${platform ? platform + ' ' : ''}mail asking the buyer something (keep or cancel, pay, pick up) and changed nothing. Answer "review" when it asks about an order, never "ignore".\n`
        : platform ? `Note: The app matched this to ${platform} order mail but reads nothing from it.\n` : '';
  return `From domain: ${domain}\n${note}Subject: ${cutChars(redactText(m.subject, extra, true), SUBJECT_MAX_CHARS)}\n\n${cutChars(redactText(m.text, extra), BODY_MAX_CHARS)}`;
}

export const TRIAGE_SYSTEM = `You triage one email from a reseller's order inbox. The person buys items and gift cards online and resells them. They also rent computers out for paid compute jobs, which brings bills, leases, payouts and store-card statements. The app already recognizes order, shipping and payment emails and known noise, so this one is something it did not recognize. A "Note:" line may say the app matched the sender to a store but reads nothing from this email; judge whether its data is worth recording.

The email has been redacted before you see it: [email], [link domain], [phone], [number], [address], [code] and [name] are placeholders for removed personal data. Amounts, dates and merchant names are left in. Do not try to guess what a placeholder hid.

Answer with ONE JSON object only, no other text:
{"category": "order"|"shipping"|"payment"|"bill"|"account"|"marketing"|"personal"|"other",
 "recommend": "ingest"|"ignore"|"review",
 "reason": string (at most 200 characters, no personal data),
 "ignore_rule": {"from_domain": string, "subject_contains": string|null} or null (only when recommend is "ignore": the narrowest rule that would match this kind of email),
 "ingest_kind": string|null (when recommend is "ingest": what the app should record, e.g. "lease bill", "card statement", "payout", "receipt"),
 "fields": an object of the key values a parser would need (field names with the values seen, e.g. amount due, due date, merchant), or {}}

"ingest" = it records money, an order or a delivery the tracker should keep.
"ignore" = newsletters, promotions, notices with nothing to record.
"review" = you are unsure, or it looks personal.`;

export type TriageCategory = 'order' | 'shipping' | 'payment' | 'bill' | 'account' | 'marketing' | 'personal' | 'other';
export type TriageRecommend = 'ingest' | 'ignore' | 'review';
export type TriageResult = {
  category: TriageCategory;
  recommend: TriageRecommend;
  reason: string;
  ignoreRule: { fromDomain: string; subjectContains: string | null } | null;
  ingestKind: string | null;
  fields: Record<string, string>;
};

const CATEGORIES: readonly string[] = ['order', 'shipping', 'payment', 'bill', 'account', 'marketing', 'personal', 'other'];
const RECOMMENDS: readonly string[] = ['ingest', 'ignore', 'review'];
const MAX_FIELDS = 12;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * A refund, a held cancel or a store's question is never dismissed by the model alone: an "ignore" answer for mail the
 * importer read as one of them becomes "review" (no ignore rule), so the next step sees it. Everything else is returned unchanged.
 */
export function guardRefund(r: TriageResult, matchedKind: string | null | undefined): TriageResult {
  const label = matchedKind === 'refund' ? 'Refund' : matchedKind === 'cancelled' ? 'Cancel' : matchedKind === 'action-needed' ? 'Store question' : '';
  if (!label || r.recommend !== 'ignore') return r;
  return { ...r, recommend: 'review', ignoreRule: null, reason: cutChars(`${label} mail kept for review. ${r.reason}`, 200) };
}

/** The model's answer checked field by field; null when it is not the shape asked for. Unknown keys are dropped. */
export function parseTriageResult(raw: unknown): TriageResult | null {
  if (!isObject(raw)) return null;
  const { category, recommend, reason } = raw;
  if (typeof category !== 'string' || !CATEGORIES.includes(category)) return null;
  if (typeof recommend !== 'string' || !RECOMMENDS.includes(recommend)) return null;
  if (typeof reason !== 'string') return null;

  let ignoreRule: TriageResult['ignoreRule'] = null;
  const rule = raw.ignore_rule;
  if (rule != null) {
    if (!isObject(rule) || typeof rule.from_domain !== 'string') return null;
    const sub = rule.subject_contains;
    if (sub != null && typeof sub !== 'string') return null;
    const fromDomain = cutChars(rule.from_domain.trim().toLowerCase(), 100);
    const subjectContains = typeof sub === 'string' && sub.trim() ? cutChars(sub.trim(), 80) : null;
    if (fromDomain && recommend === 'ignore') ignoreRule = { fromDomain, subjectContains };
  }

  const kind = raw.ingest_kind;
  if (kind != null && typeof kind !== 'string') return null;
  const ingestKind = recommend === 'ingest' && typeof kind === 'string' && kind.trim() ? cutChars(kind.trim(), 60) : null;

  const fields: Record<string, string> = {};
  if (raw.fields != null) {
    if (!isObject(raw.fields)) return null;
    for (const [k, v] of Object.entries(raw.fields)) {
      if (Object.keys(fields).length >= MAX_FIELDS) break;
      if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') continue;
      const key = cutChars(k.trim(), 40);
      if (key) Object.defineProperty(fields, key, { value: cutChars(String(v), 120), enumerable: true, writable: true, configurable: true });
    }
  }

  return { category: category as TriageCategory, recommend: recommend as TriageRecommend, reason: cutChars(reason.trim(), 200), ignoreRule, ingestKind, fields };
}

export type IgnoreRule = { fromDomain: string; subjectContains: string | null };

/** The first rule that matches: the sender's domain is the rule's or a subdomain of it, and the subject has the rule's text. */
export function findIgnoreRule<T extends IgnoreRule>(rules: readonly T[], fromDomain: string, subject: string): T | null {
  const domain = String(fromDomain ?? '').toLowerCase();
  if (!domain) return null;
  const subj = String(subject ?? '').toLowerCase();
  for (const r of rules) {
    const rd = r.fromDomain.trim().toLowerCase();
    if (!rd || (domain !== rd && !domain.endsWith(`.${rd}`))) continue;
    const need = r.subjectContains?.trim().toLowerCase();
    if (need && !subj.includes(need)) continue;
    return r;
  }
  return null;
}

export function matchesIgnoreRule(rules: readonly IgnoreRule[], fromDomain: string, subject: string): boolean {
  return findIgnoreRule(rules, fromDomain, subject) !== null;
}

// Never an ignore rule on their own: a rule here would match mail from far more than one sender.
const PUBLIC_SUFFIXES = new Set(['com', 'net', 'org', 'io', 'co', 'us', 'co.uk', 'org.uk', 'me.uk', 'ac.uk', 'com.au', 'net.au', 'org.au', 'co.nz', 'co.jp', 'co.in', 'com.br']);
// Two labels, a generic one and a country code (com.mx, co.za): a public suffix without carrying the whole list.
const SUFFIX_FIRST_LABELS = new Set(['com', 'co', 'net', 'org', 'gov', 'edu', 'ac', 'gob', 'ne', 'or', 'ltd', 'plc']);
// Hosting names anyone can register under, so a rule on one would match strangers' mail.
const PRIVATE_SUFFIXES = new Set([
  'myshopify.com', 'github.io', 'herokuapp.com', 'vercel.app', 'netlify.app', 'pages.dev', 'workers.dev', 'blogspot.com', 'wixsite.com',
  'squarespace.com', 'azurewebsites.net', 'cloudfront.net', 'amazonaws.com', 'appspot.com', 'firebaseapp.com', 'web.app', 'substack.com', 'mailchimpapp.com',
]);
// Shared by everyone, so a domain rule would ignore mail from strangers too.
const FREE_MAIL = new Set(['gmail.com', 'yahoo.com', 'outlook.com', 'hotmail.com', 'icloud.com', 'aol.com', 'proton.me', 'pm.me']);
const DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** A bare lowercase domain from "@klarna.com", "https://klarna.com/x" or "Klarna.com.", or '' when it is not a domain with at least two labels. */
export function normalizeDomain(s: string): string {
  const d = String(s ?? '').trim().toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
    .replace(/^[^@/\s]*@/, '')
    .split(/[/?#\s]/)[0]
    .replace(/:\d+$/, '')
    .replace(/^\.+|\.+$/g, '');
  return DOMAIN_RE.test(d) ? d : '';
}

const isPublicSuffix = (d: string): boolean => {
  if (PUBLIC_SUFFIXES.has(d) || PRIVATE_SUFFIXES.has(d)) return true;
  const p = d.split('.');
  return p.length === 2 && SUFFIX_FIRST_LABELS.has(p[0]) && /^[a-z]{2}$/.test(p[1]);
};

const tooBroad = (d: string): boolean => isPublicSuffix(d) || FREE_MAIL.has(d);

/** The public suffix plus one label (news.tienda.com.mx is tienda.com.mx), or null when the domain is itself a public suffix. */
function registrableDomain(d: string): string | null {
  const labels = d.split('.');
  // The longest public suffix first.
  for (let i = 0; i < labels.length; i++) {
    if (isPublicSuffix(labels.slice(i).join('.'))) return i > 0 ? labels.slice(i - 1).join('.') : null;
  }
  // A suffix not in the lists: take the last label as the suffix.
  return labels.length >= 2 ? labels.slice(-2).join('.') : null;
}

// A redaction placeholder: [number], [code], [email], [name], [phone], [address], [link example.com].
const PLACEHOLDER_RE = /\[(?:number|code|email|name|phone|address|link[^\]]*)\]/i;
export const MIN_RULE_SUBJECT_CHARS = 8;

/**
 * The part of a model-suggested subject a literal "contains" match can use: the text before the first redaction
 * placeholder (the mail's real subject never has one, so a rule holding one would never fire), trimmed. Null when
 * that is shorter than MIN_RULE_SUBJECT_CHARS, since a few letters would match unrelated mail.
 */
export function cleanRuleSubject(s: string | null | undefined): string | null {
  const text = String(s ?? '');
  const at = text.search(PLACEHOLDER_RE);
  const run = (at >= 0 ? text.slice(0, at) : text).replace(/\s+/g, ' ').trim();
  return Array.from(run).length >= MIN_RULE_SUBJECT_CHARS ? run : null;
}

const isOrBelow = (d: string, parent: string): boolean => d === parent || d.endsWith(`.${parent}`);

/**
 * Domains that carry mail the importer recognizes or ingests (a mail forwarder, a shared mailbox). A rule on one
 * of these without a subject would silence that mail too. Judged from data, never a fixed list.
 */
export function isSharedDomain(domain: string, shared: Iterable<string>): boolean {
  const d = normalizeDomain(domain);
  if (!d) return false;
  for (const s of shared) {
    const sd = normalizeDomain(s);
    // The rule matches the domain and everything under it, so a shared subdomain counts as well.
    if (sd && isOrBelow(sd, d)) return true;
  }
  return false;
}

/**
 * The ignore rule "Ignore sender" (or the auto path) may create for a row, or null when none is safe. The model's
 * domain is used only when it is the sender's registrable domain, the sender's full domain or a domain between them,
 * and not a public suffix or free-mail domain; anything else falls back to the sender's own domain and drops the
 * subject part. The mail body steers the model, so its answer is not trusted to widen the rule.
 * The subject is cut at the first redaction placeholder and must keep MIN_RULE_SUBJECT_CHARS characters; a
 * suggested subject that cannot be used gives null rather than a wider rule. A domain in sharedDomains (it also
 * carries recognized mail) always needs a subject.
 */
export function safeIgnoreRule(
  row: { fromDomain: string; ruleFromDomain: string | null; ruleSubject: string | null },
  sharedDomains: Iterable<string> = [],
): IgnoreRule | null {
  const own = normalizeDomain(row.fromDomain);
  const reg = own ? registrableDomain(own) : null;
  if (!own || !reg || tooBroad(own)) return null;
  const asked = normalizeDomain(row.ruleFromDomain ?? '');
  const narrowed = !!asked && !tooBroad(asked) && isOrBelow(own, asked) && isOrBelow(asked, reg);
  const fromDomain = narrowed ? asked : own;
  let subjectContains: string | null = null;
  if (narrowed && row.ruleSubject?.trim()) {
    subjectContains = cleanRuleSubject(row.ruleSubject);
    if (!subjectContains) return null;
  }
  if (!subjectContains && isSharedDomain(fromDomain, sharedDomains)) return null;
  return { fromDomain, subjectContains };
}

export type AutoRow = {
  id: number;
  status: string;
  decision: string | null;
  recommend: string | null;
  category: string | null;
  fromDomain: string;
  ruleFromDomain: string | null;
  ruleSubject: string | null;
};
export type AutoPlan = { decisions: { id: number; decision: 'dismissed' | 'needs_parser' }[]; rules: IgnoreRule[] };

/**
 * What the auto path does with answered, undecided rows. ignore: dismissed, plus an ignore rule only for marketing
 * mail when safeIgnoreRule gives a subject rule. ingest: needs_parser (a worklist; nothing is imported). review:
 * left alone. A rule already in existingRules (or earlier in this plan) is not planned again, so running it twice
 * changes nothing.
 */
export function planAutoTriage(rows: readonly AutoRow[], existingRules: readonly IgnoreRule[], sharedDomains: Iterable<string> = []): AutoPlan {
  const shared = [...sharedDomains];
  const known = new Set(existingRules.map(r => `${r.fromDomain}\n${r.subjectContains ?? ''}`));
  const plan: AutoPlan = { decisions: [], rules: [] };
  for (const row of rows) {
    if (row.status !== 'done' || row.decision !== null) continue;
    if (row.recommend === 'ingest') {
      plan.decisions.push({ id: row.id, decision: 'needs_parser' });
    } else if (row.recommend === 'ignore') {
      plan.decisions.push({ id: row.id, decision: 'dismissed' });
      if (row.category !== 'marketing') continue;
      const rule = safeIgnoreRule(row, shared);
      if (!rule || !rule.subjectContains) continue;
      const key = `${rule.fromDomain}\n${rule.subjectContains}`;
      if (known.has(key)) continue;
      known.add(key);
      plan.rules.push(rule);
    }
  }
  return plan;
}

/** Rows a developer or an assistant has to look at: review rows nobody decided, and rows queued for a parser. */
export function isPendingRow(r: { status: string; decision: string | null; recommend: string | null }): boolean {
  return r.decision === 'needs_parser' || (r.decision === null && r.status === 'done' && r.recommend === 'review');
}

/**
 * What a failed queue call means: the queue answered with an HTTP status about this message ('rejected'), or it is
 * not usable now ('stop'): no status (network error, timeout), 401 and 403 (bad token), 429 (rate limit).
 * Safe on null and odd values.
 */
export function submitErrorKind(e: unknown): { kind: 'rejected' | 'stop'; status: number | null } {
  const s = (e as { status?: unknown } | null | undefined)?.status;
  const status = typeof s === 'number' && Number.isInteger(s) && s >= 100 && s <= 599 ? s : null;
  return { kind: status !== null && status !== 401 && status !== 403 && status !== 429 ? 'rejected' : 'stop', status };
}

/**
 * What the run does after a failed submit. prevRejected is the status the run's previous submit was refused with
 * (null when it was not): the same refusal twice in a row means the queue is likely misconfigured, so both messages
 * wait for a retry ('park') instead of being failed one by one.
 */
export function submitStep(e: unknown, prevRejected: number | null): { action: 'stop' | 'fail' | 'park'; status: number | null } {
  const { kind, status } = submitErrorKind(e);
  if (kind === 'stop') return { action: 'stop', status };
  return { action: status === prevRejected ? 'park' : 'fail', status };
}

/** A job ref that fits the queue's rule (A-Z a-z 0-9 . _ : -, 64 at most) and is the same for the same message. */
export function triageRef(messageId: string): string {
  return `triage:${createHash('sha1').update(String(messageId)).digest('hex').slice(0, 20)}`;
}

/**
 * The digest line for inbox triage, or null when there is nothing to say. It reports what handled itself and what is
 * left for an assistant to read; it never asks the owner to do anything. Counts only, so the queue accepts it.
 */
export function triageDigestLine(c: { found: number; ignore: number; ingest: number; review: number }): string | null {
  if (c.ignore <= 0 && c.ingest <= 0 && c.review <= 0) return null;
  const parts: string[] = [];
  if (c.ignore > 0) parts.push(`${c.ignore} dismissed`);
  if (c.ingest > 0) parts.push(`${c.ingest} queued for a parser`);
  if (c.review > 0) parts.push(`${c.review} left for review`);
  const line = `Inbox triage handled itself: ${parts.join(', ')}.`;
  return Array.from(line).length > MAX_LINE_CHARS ? cutLine(line) : line;
}

/** Review mail is reported only after this long undecided, so a person or the paid fallback had a chance first. */
export const REVIEW_REPORT_WAIT_MS = 24 * 60 * 60 * 1000;

/** Amazon eGift mail (the gift email, the buyer's "were sent" confirmation): lib/amazonGiftIngest.ts reads it, so it never needs a parser or a report. */
export function handledByGiftIngest(from: string, subject: string): boolean {
  return /@(?:[a-z0-9-]+\.)*gift-cards\.amazon\.com\b/i.test(from)
    || (/@(?:[a-z0-9-]+\.)*amazon\.com\b/i.test(from) && /^your gift cards? (?:were|was) sent/i.test(subject.trim()));
}

/** Rows triaged at or before this instant are old enough to report. */
export function reviewReportCutoff(now: Date): Date {
  return new Date(now.getTime() - REVIEW_REPORT_WAIT_MS);
}

export type ReviewReportRow = { status: string; recommend: string | null; decision: string | null; escalatedAt: Date | null; triagedAt: Date };

/** The selection rule of the review report step (the query in lib/inboxTriageRun.ts must match it). */
export function isReviewReportable(row: ReviewReportRow, now: Date): boolean {
  return row.status === 'done' && row.recommend === 'review' && row.decision === null && row.escalatedAt === null
    && row.triagedAt.getTime() <= reviewReportCutoff(now).getTime();
}

/** The escalation signal for a row: undecided review mail has its own, everything else is needs_parser. */
export function reportSignalFor(row: { decision: string | null; recommend: string | null }): 'triage-needs-parser' | 'triage-review' | null {
  if (row.decision === 'needs_parser') return 'triage-needs-parser';
  if (row.decision === null && row.recommend === 'review') return 'triage-review';
  return null;
}
