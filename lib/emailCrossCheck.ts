import { createHash } from 'node:crypto';
import { submitErrorKind } from './inboxTriage.ts';

// Cross-check of imported mail: a local model reads each email the importer acted on and extracts what it says; code then
// compares that to what the importer read (field by field). The model is never asked "is this right?". Pure, no I/O
// (lib/emailCrossCheckRun.ts does the work). The check only records; it never changes imported data.

export const CROSSCHECK_KEY = 'email_crosscheck';
export const CROSSCHECK_ESCALATE_KEY = 'email_crosscheck_escalate';
export const CROSSCHECK_GIVE_UP_MS = 48 * 60 * 60 * 1000;
export const CROSSCHECK_MAX_ATTEMPTS = 5;
/** The importer kinds that write something to an order. */
export const ACTED_KINDS: ReadonlySet<string> = new Set(['ordered', 'shipped', 'delivered', 'cancelled']);

export const MODEL_KINDS = ['order_confirmation', 'shipped', 'delivered', 'cancelled', 'refund', 'promo_reward', 'other'] as const;
export type ModelKind = (typeof MODEL_KINDS)[number];

/** What the importer read from the message (all it wrote to an order comes from these). */
export type ImporterSnapshot = {
  kind: string; platform: string; orderNumber: string; cost: number; merchandiseSubtotal?: number; itemDescription: string; trackingNumbers: string[];
};

export function snapshotOf(e: { kind: string; platform: string; orderNumber: string; cost: number; merchandiseSubtotal?: number; itemDescription: string; trackingNumbers: string[] }): ImporterSnapshot {
  return { kind: e.kind, platform: e.platform, orderNumber: e.orderNumber, cost: e.cost, ...(e.merchandiseSubtotal != null ? { merchandiseSubtotal: e.merchandiseSubtotal } : {}), itemDescription: e.itemDescription, trackingNumbers: [...e.trackingNumbers] };
}

export type Extraction = { kind: ModelKind; orderNumber: string | null; totalCents: number | null; items: string[]; quantities: number[]; trackingNumbers: string[] };

/** The placeholder that stands for the importer's order number in the text sent out, so the model can say "the same order" without seeing the number. */
export const ORDER_PLACEHOLDER = 'ORDER-A';

/** Replaces the importer's order number (written with any dashes or spaces) by ORDER-A. Unchanged when it has fewer than 4 characters. */
export function maskOrderNumber(text: string, orderNumber: string): string {
  const want = orderNumber.replace(/[^A-Za-z0-9]/g, '').toLowerCase();
  if (want.length < 4) return text;
  const low = text.toLowerCase();
  const sep = (c: string) => c === '-' || /\s/.test(c);
  let out = '';
  let i = 0;
  while (i < text.length) {
    // Literal scan (no RegExp built from the order number): one optional dash or space between the characters.
    let j = i, k = 0;
    while (k < want.length && j < text.length) {
      if (low[j] === want[k]) { j++; k++; } else if (k > 0 && sep(low[j]) && low[j + 1] === want[k]) j++;
      else break;
    }
    if (k === want.length) { out += ORDER_PLACEHOLDER; i = j; } else { out += text[i]; i++; }
  }
  return out;
}

export const CROSSCHECK_SYSTEM = `You read one email from a reseller's order inbox and extract facts from it. You do not judge anything. The email was redacted: [number], [code], [name], [address], [email] and [link ...] are placeholders for removed data. The placeholder ORDER-A stands for the order number the app already has; when the email names that order, write "ORDER-A" as the order number.

Answer with ONE JSON object only, no other text. Always include every key:
{"kind": "order_confirmation"|"shipped"|"delivered"|"cancelled"|"refund"|"promo_reward"|"other",
 "order_number": string|null (as written, or "ORDER-A"; null when the email names no order),
 "order_total": number|null (the total amount charged for the whole order, a plain number; null when the email gives no order total),
 "items": [string] (the item names, or [] when none),
 "quantities": [number] (one per item, or []),
 "tracking_numbers": [string] (or [])}

"kind": order_confirmation = the store confirms a new order; shipped = it left the store; delivered = it arrived; cancelled = the order or items were cancelled; refund = money returned; promo_reward = a promotion, reward, gift card reward, coupon or marketing mail, even when it mentions an order and an amount; other = anything else.
An amount that is a reward, credit, coupon or gift card value is NOT an order total.`;

export const CROSSCHECK_REQUIRED = ['kind', 'items', 'tracking_numbers'];

export type CrossCheckRequest = { app: string; ref: string; system: string; text: string; json: true; max_tokens: number; required: string[] };

/** The prompt job for one message. Local only: no fallback, no paid_now, ever (the mail holds private data). */
export function buildCrossCheckRequest(messageId: string, redactedText: string): CrossCheckRequest {
  return { app: 'resell', ref: crossCheckRef(messageId), system: CROSSCHECK_SYSTEM, text: redactedText, json: true, max_tokens: 500, required: CROSSCHECK_REQUIRED };
}

/** A job ref the queue accepts, the same for the same message and different from the triage ref. */
export function crossCheckRef(messageId: string): string {
  return `crosscheck:${createHash('sha1').update(String(messageId)).digest('hex').slice(0, 20)}`;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const strList = (v: unknown, max: number, cut: number): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map(s => s.trim().slice(0, cut)).filter(Boolean).slice(0, max) : []);

/** The model's answer as an Extraction, or null when it is not usable. */
export function parseExtraction(raw: unknown): Extraction | null {
  if (!isObject(raw)) return null;
  const kind = (MODEL_KINDS as readonly string[]).includes(String(raw.kind)) ? (raw.kind as ModelKind) : null;
  if (!kind) return null;
  const on = typeof raw.order_number === 'string' || typeof raw.order_number === 'number' ? String(raw.order_number).trim().slice(0, 60) : '';
  const t = typeof raw.order_total === 'number' ? raw.order_total : typeof raw.order_total === 'string' ? Number(raw.order_total.replace(/[$,\s]/g, '')) : NaN;
  return {
    kind,
    orderNumber: on || null,
    totalCents: Number.isFinite(t) && t >= 0 ? Math.round(t * 100) : null,
    items: strList(raw.items, 20, 200),
    quantities: Array.isArray(raw.quantities) ? raw.quantities.filter((q): q is number => typeof q === 'number' && Number.isFinite(q)).slice(0, 20) : [],
    trackingNumbers: strList(raw.tracking_numbers, 10, 60),
  };
}

export type FieldResult = 'match' | 'mismatch' | 'skip';
export type CrossCheckFields = { kind: FieldResult; orderNumber: FieldResult; money: FieldResult; items: FieldResult; tracking: FieldResult };
export type Comparison = { verdict: 'match' | 'mismatch'; fields: CrossCheckFields };

// What the importer's kind should read as. ordered / shipped / delivered are one family (a shipping mail often restates the order).
const FAMILY: Record<string, readonly ModelKind[]> = {
  ordered: ['order_confirmation', 'shipped', 'delivered'],
  shipped: ['order_confirmation', 'shipped', 'delivered'],
  delivered: ['order_confirmation', 'shipped', 'delivered'],
  cancelled: ['cancelled'],
};

const alnum = (s: string): string => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
const words = (s: string): Set<string> => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 3));
const cents = (n: number): number => Math.round(n * 100);
const PLACEHOLDER_ONLY = /^\[?(?:number|code|name|address|email)\]?$/i;

export function compareExtraction(snap: ImporterSnapshot, x: Extraction): Comparison {
  const kind: FieldResult = (FAMILY[snap.kind] ?? []).includes(x.kind) ? 'match' : 'mismatch';

  let orderNumber: FieldResult = 'skip';
  if (x.orderNumber && snap.orderNumber && !PLACEHOLDER_ONLY.test(x.orderNumber.trim())) {
    const a = alnum(x.orderNumber), b = alnum(snap.orderNumber);
    orderNumber = a === alnum(ORDER_PLACEHOLDER) || a === b || (a.length >= 4 && b.length >= 4 && (a.endsWith(b) || b.endsWith(a))) ? 'match' : 'mismatch';
  }

  // The importer wrote nothing for a 0 cost (a shipping mail), and the model may find no total: neither is a disagreement.
  let money: FieldResult = 'skip';
  if (x.totalCents != null && snap.cost > 0) {
    const mine = [snap.cost, ...(snap.merchandiseSubtotal != null ? [snap.merchandiseSubtotal] : [])].map(cents);
    money = mine.includes(x.totalCents) ? 'match' : 'mismatch';
  }

  let items: FieldResult = 'skip';
  const mineW = words(snap.itemDescription), theirW = words(x.items.join(' '));
  if (mineW.size && theirW.size) items = [...mineW].some(w => theirW.has(w)) ? 'match' : 'mismatch';

  let tracking: FieldResult = 'skip';
  if (snap.trackingNumbers.length && x.trackingNumbers.length) {
    const theirs = new Set(x.trackingNumbers.map(alnum));
    tracking = snap.trackingNumbers.every(t => theirs.has(alnum(t))) ? 'match' : 'mismatch';
  }

  const fields = { kind, orderNumber, money, items, tracking };
  // Items and tracking are recorded but only kind, order number and money make a mismatch.
  return { verdict: kind === 'mismatch' || orderNumber === 'mismatch' || money === 'mismatch' ? 'mismatch' : 'match', fields };
}

export type RowState = { attempts: number; createdAt: Date };
export type SubmitOutcome = { status: 'retry' | 'failed'; error: string; stop: boolean; attempts: number };

/**
 * What a failed queue call does to a row: it goes back to "retry" (a queue error says nothing about the message) and the run
 * stops when the queue itself is unusable (no status, 401/403/429). After the deadline or too many refusals it is "failed"
 * with the reason. The error is a status or a fixed word, never text from the mail.
 */
export function submitFailure(row: RowState, e: unknown, now: number): SubmitOutcome {
  const { kind, status } = submitErrorKind(e);
  const attempts = row.attempts + 1;
  const stop = kind === 'stop';
  const error = status !== null ? `queue ${status}` : 'queue unreachable';
  if (now - row.createdAt.getTime() > CROSSCHECK_GIVE_UP_MS) return { status: 'failed', error: 'timeout', stop, attempts };
  if (!stop && attempts >= CROSSCHECK_MAX_ATTEMPTS) return { status: 'failed', error, stop, attempts };
  return { status: 'retry', error, stop, attempts };
}
