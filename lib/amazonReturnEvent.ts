// Amazon return emails of three kinds (return started, drop-off reminder, refund issued) read into one event per email,
// and the pure plan that turns an event into an OrderReturn create/update. Pure; lib/amazonReturnEventDb.ts does the
// database work. The older "Return request confirmed" parser (lib/amazonReturnEmail.ts) only feeds the label fetch.
import { htmlToText } from './emailParse.ts';
import { createHash } from 'node:crypto';

export type ReturnEventKind = 'started' | 'dropoff' | 'refunded';

export type AmazonReturnEvent = {
  kind: ReturnEventKind;
  orderNumber: string;
  rmaId: string | null;
  messageId: string;
  at: string;               // ISO time the email was received
  quantity: number;
  itemName: string | null;
  refundAmount: number | null; // dollars: the refund (kind refunded) or the expected refund (kind started)
};

const ORDER_NO = /\b\d{3}-\d{7}-\d{7}\b/;
const RMA_PARAM = /[?&]rmaId=([A-Za-z0-9]+)/i;

const REFUNDED_SUBJECT = /\brefund\b.*\b(issued|processed|completed|initiated|on its way)\b|\byour refund (for|of)\b|\bwe(?:'|’)ve (?:issued|processed) your refund\b/i;
const STARTED_SUBJECT = /\breturn (?:request )?(?:confirmed|started|initiated|requested)\b|\byour return (?:request|has been started)\b/i;
const DROPOFF_SUBJECT = /\bdrop[- ]?off\b/i;

const stripFwd = (s: string) => s.replace(/^\s*(?:(?:fwd?|re)\s*:\s*)+/i, '');

/** Which of the three kinds a subject is, or null. A cancellation's refund is not a return. */
export function returnEventKind(subject: string): ReturnEventKind | null {
  const s = stripFwd(subject);
  if (/\bcancel/i.test(s)) return null;
  if (REFUNDED_SUBJECT.test(s)) return 'refunded';
  if (DROPOFF_SUBJECT.test(s)) return 'dropoff';
  if (STARTED_SUBJECT.test(s)) return 'started';
  return null;
}

const money = (s: string | undefined): number | null => {
  if (!s) return null;
  const n = Number(s.replace(/,/g, ''));
  return Number.isFinite(n) && n >= 0 ? n : null;
};

function refundIn(text: string): number | null {
  // The total (tax included) is what reaches the card; the subtotal printed above it is only the items.
  const total = /\b(?:refund (?:total|amount)|total refund|refund of|refunded)\s*:?\s*\$\s*([\d,]+(?:\.\d{1,2})?)/i.exec(text)?.[1]
    ?? /\$\s*([\d,]+(?:\.\d{1,2})?)\s+(?:has been|will be|was)\s+refunded/i.exec(text)?.[1];
  return money(total ?? /\brefund subtotal\s*:?\s*\$\s*([\d,]+(?:\.\d{1,2})?)/i.exec(text)?.[1]);
}

function itemIn(subject: string): string | null {
  const m = /^.*\b(?:for|of)\s+(.{3,120}?)\s*$/i.exec(stripFwd(subject));
  return m ? m[1].replace(/[.!]+$/, '').trim() || null : null;
}

export function parseAmazonReturnEvent(
  e: { subject: string; body: string; html?: string; messageId: string; receivedAt: Date },
): AmazonReturnEvent | null {
  const kind = returnEventKind(e.subject);
  if (!kind) return null;
  const text = (e.body.trim() ? e.body : e.html ? htmlToText(e.html) : '').replace(/\s+/g, ' ');
  const raw = `${e.subject}\n${e.body}\n${e.html ?? ''}`.replace(/&amp;/g, '&');
  const orderNumber = ORDER_NO.exec(raw)?.[0];
  if (!orderNumber || Number.isNaN(e.receivedAt.getTime())) return null;
  // A refund email that says nothing about a return could be a price adjustment: only count it with "return" in it.
  if (kind === 'refunded' && !/\breturn/i.test(`${e.subject} ${text}`)) return null;
  let rmaId = RMA_PARAM.exec(raw)?.[1] ?? null;
  if (!rmaId) { try { rmaId = RMA_PARAM.exec(decodeURIComponent(raw))?.[1] ?? null; } catch { /* not decodable */ } }
  const qty = /\bQuantity:?\s*(\d{1,3})\b/i.exec(text)?.[1];
  return {
    kind, orderNumber, rmaId, messageId: e.messageId || '', at: e.receivedAt.toISOString(),
    quantity: qty && Number(qty) > 0 ? Number(qty) : 1, itemName: itemIn(e.subject),
    refundAmount: kind === 'dropoff' ? null : refundIn(text),
  };
}

// ---- cleanup of returns an undeliverable refund email created before it was read as a cancel ----

export type ReturnRowFacts = {
  source: string | null; status: string; externalKey: string | null;
  bfmrLinkId: number | null; commitmentLinkId: number | null; createdAt: Date; updatedAt: Date;
};

/** The order number as Amazon writes it (111-0000000-0000000) from its digits; other input is returned as given. */
export const dashedOrderNumber = (n: string): string => n.replace(/^(\d{3})(\d{7})(\d{7})$/, '$1-$2-$3');

/**
 * A row the undeliverable-refund email made by itself: the email's own key (no RMA), refunded, never edited, and not tied
 * to a BFMR or commitment line. Nothing else may be deleted when the order is cancelled for being undeliverable.
 */
export function isUndeliverableReturnRow(r: ReturnRowFacts, orderNumber: string): boolean {
  return r.source === 'amazon_email' && r.status === 'refunded'
    && !!r.externalKey && r.externalKey.startsWith(`amz:${dashedOrderNumber(orderNumber)}:m`)
    && r.bfmrLinkId == null && r.commitmentLinkId == null
    && Math.abs(r.updatedAt.getTime() - r.createdAt.getTime()) <= 1000;
}

// ---- plan ----

export type ExistingReturn = {
  id: number; status: string; quantity: number; refundAmount: number | null; externalKey: string | null; notes: string | null;
};

export type ReturnWrite = {
  status: string; quantity: number; refundAmount: number | null; requestedAt?: Date; refundedAt?: Date; notes: string | null;
};
export type ReturnPlan =
  | { do: 'none' }
  | { do: 'create'; key: string; itemName: string; data: ReturnWrite }
  | { do: 'update'; id: number; data: Partial<ReturnWrite> };

// 'cancelled' (BG kept the unit) ranks with 'requested': a re-read of the same email never reopens it, but real
// return progress (in transit, received, refunded) still moves it on.
const RANK: Record<string, number> = { cancelled: 0, requested: 0, in_transit: 1, received: 2, refunded: 3 };
const OPEN = ['requested', 'in_transit', 'received'];

/** The refund the "return started" email promised, kept in the row's notes until the refund email brings the real figure. */
export const expectedRefundOf = (notes: string | null): number | null => {
  const m = notes ? /Expected refund \$([\d.]+)/.exec(notes) : null;
  return m ? Number(m[1]) : null;
};
const withExpected = (notes: string | null, amount: number | null): string | null =>
  amount == null || expectedRefundOf(notes) != null ? notes : [notes, `Expected refund $${amount.toFixed(2)}`].filter(Boolean).join('\n');

const sameMoney = (a: number | null, b: number | null) => a != null && b != null && Math.abs(a - b) < 0.005;
const hash = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);

/** The externalKey of the return an email names: its RMA when it has one, else the email itself. */
export const eventKey = (e: AmazonReturnEvent): string =>
  `amz:${e.orderNumber}:${e.rmaId ? e.rmaId : `m${hash(e.messageId || `${e.kind}:${e.at}`)}`}`;

/**
 * What one event does to the order's returns. Running the same event again gives { do: 'none' }: a status only moves
 * forward, a refund is only recorded once, and an email without an RMA is matched to the order's open return.
 */
export function planReturnEvent(ev: AmazonReturnEvent, returns: readonly ExistingReturn[]): ReturnPlan {
  const key = eventKey(ev);
  const at = new Date(ev.at);
  const want = ev.kind === 'refunded' ? 'refunded' : 'requested';
  const open = returns.filter(r => OPEN.includes(r.status));
  const byKey = returns.find(r => r.externalKey === key);
  // An email with no RMA (a refund notice, usually) belongs to the return still open on the order. A "started" email is
  // always a new return unless its RMA is already known.
  const loose = ev.kind === 'started' ? null
    : open.length === 1 ? open[0] : open.find(r => r.quantity === ev.quantity) ?? null;
  const target = byKey ?? (ev.rmaId && returns.some(r => r.externalKey?.endsWith(`:${ev.rmaId}`)) ? null : loose);

  if (!target) {
    // A refund already recorded for this amount (typed by hand, or this email on an earlier pass): nothing to add.
    if (ev.kind === 'refunded' && returns.some(r => r.status === 'refunded' && (ev.refundAmount == null || sameMoney(r.refundAmount, ev.refundAmount)))) return { do: 'none' };
    if (ev.kind === 'dropoff') return { do: 'none' };
    const refunded = ev.kind === 'refunded';
    return {
      do: 'create', key, itemName: ev.itemName ?? 'Amazon return',
      data: {
        status: want, quantity: ev.quantity, refundAmount: refunded ? ev.refundAmount : null, requestedAt: at,
        ...(refunded ? { refundedAt: at } : {}),
        notes: refunded ? null : withExpected(null, ev.refundAmount),
      },
    };
  }

  const data: Partial<ReturnWrite> = {};
  if (target.status !== 'rejected' && (RANK[want] ?? 0) > (RANK[target.status] ?? 0)) data.status = want;
  if (ev.kind === 'refunded' && target.status !== 'refunded' && target.status !== 'rejected') {
    data.refundedAt = at;
    data.refundAmount = ev.refundAmount ?? expectedRefundOf(target.notes) ?? target.refundAmount;
  }
  if (ev.kind === 'started') {
    const notes = withExpected(target.notes, ev.refundAmount);
    if (notes !== target.notes) data.notes = notes;
  }
  return Object.keys(data).length ? { do: 'update', id: target.id, data } : { do: 'none' };
}

// ---- apply, with the database behind `deps` (lib/amazonReturnEventDb.ts supplies the real one) ----

export type EventDeps = {
  orderIdsByNumber: (orderNumber: string) => Promise<number[]>;
  returnsOf: (orderId: number) => Promise<ExistingReturn[]>;
  create: (orderId: number, key: string, itemName: string, data: Record<string, unknown>) => Promise<void>;
  update: (id: number, data: Record<string, unknown>) => Promise<void>;
  /** After any change: recalc the order, then push a Darkbloom purchase to the ledger. */
  changed: (orderId: number) => Promise<void>;
};


/** Apply one event. true when the order's returns changed. */
export async function applyReturnEvent(ev: AmazonReturnEvent, deps: EventDeps): Promise<boolean> {
  const ids = await deps.orderIdsByNumber(ev.orderNumber);
  if (ids.length !== 1) return false;
  const plan = planReturnEvent(ev, await deps.returnsOf(ids[0]));
  if (plan.do === 'none') return false;
  if (plan.do === 'create') await deps.create(ids[0], plan.key, plan.itemName, plan.data);
  else await deps.update(plan.id, plan.data);
  await deps.changed(ids[0]);
  return true;
}

/** Every return email in a poll, oldest first. One failing never stops the rest. Logs counts only. */
export async function applyAmazonReturnEvents(
  emails: readonly { amazonReturnEvent?: AmazonReturnEvent }[], deps: EventDeps,
): Promise<{ seen: number; changed: number }> {
  const events = emails.flatMap(e => (e.amazonReturnEvent ? [e.amazonReturnEvent] : []))
    .sort((a, b) => a.at.localeCompare(b.at));
  let changed = 0;
  let failed = 0;
  for (const ev of events) {
    try { if (await applyReturnEvent(ev, deps)) changed++; } catch { failed++; }
  }
  if (events.length && (changed || failed)) console.log(`[amazon-return-event] seen=${events.length} changed=${changed}${failed ? ` failed=${failed}` : ''}`);
  return { seen: events.length, changed };
}
