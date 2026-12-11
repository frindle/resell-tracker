// CardCenter reservation emails: "Reservation approved", "Reservation declined", "Reservation cancelled" and
// "New comment on <Brand> <qty>x$<value> to CardCenter" (a staff note). Pure, no I/O: lib/inboxKnownMailRun.ts applies it.
// The tracker keeps no local CardCenter reservation record (reservations are read from CardCenter's API when needed),
// so there is no status to update; the mail is classified and the triage row handled.

export type CcReservationStatus = 'approved' | 'declined' | 'cancelled';

export type CcReservationEvent = {
  kind: 'status';
  status: CcReservationStatus;
  reservationId: string | null;
  brand: string | null;
  value: number | null;
  quantity: number | null;
  /** Fraction, 0.89 for "89.00%". */
  rate: number | null;
};
export type CcCommentEvent = {
  kind: 'comment';
  brand: string;
  quantity: number;
  value: number;
  /** The staff note, trimmed and capped. */
  comment: string;
};
export type CcEmail = CcReservationEvent | CcCommentEvent;

const STATUS_SUBJECT = /^\s*(?:re:\s*)?reservation\s+(approved|declined|cancell?ed)\b/i;
const COMMENT_SUBJECT = /^\s*new comment on\s+(.+?)\s+(\d{1,4})\s*x\s*\$\s*([\d,]+(?:\.\d{1,2})?)\s+to cardcenter\b/i;
export const COMMENT_MAX_CHARS = 500;

const money = (s: string | undefined): number | null => {
  if (!s) return null;
  const n = Number(s.replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
};
const field = (body: string, label: string, valueRe: string): string | undefined =>
  body.match(new RegExp(String.raw`\b${label}\s*:\s*${valueRe}`, 'i'))?.[1]?.trim();

/** The reservation details in a CardCenter mail, or null when the mail is not one of these. */
export function parseCcEmail(subject: string, body: string): CcEmail | null {
  const text = String(body ?? '').replace(/\s+/g, ' ');
  const subj = String(subject ?? '');

  const c = subj.match(COMMENT_SUBJECT);
  if (c) {
    const value = money(c[3]);
    if (value == null) return null;
    // "<someone> commented on <Brand> 1x$500.00 to CardCenter [link]: > note ... View Reservation".
    const m = text.match(/commented on .*? to CardCenter\s*(?:\[+[^\]]*\]+\s*)?:\s*(.*?)\s*(?:View Reservation|CardCenter LLC|$)/i);
    const note = (m?.[1] ?? '').replace(/(^|\s)>\s?/g, '$1').replace(/\s+/g, ' ').trim();
    return { kind: 'comment', brand: c[1].trim(), quantity: +c[2], value, comment: note.slice(0, COMMENT_MAX_CHARS) };
  }

  const s = subj.match(STATUS_SUBJECT);
  if (!s) return null;
  const word = s[1].toLowerCase();
  const status: CcReservationStatus = word === 'approved' ? 'approved' : word === 'declined' ? 'declined' : 'cancelled';
  const id = field(text, 'ID', String.raw`(\d{1,12})\b`);
  const brand = text.match(/\bBrand\s*:\s*(.+?)\s+(?:\[link [^\]]*\]\s*)?Value\s*:/i)?.[1]?.trim() || null;
  const value = money(field(text, 'Value', String.raw`\$\s*([\d,]+(?:\.\d{1,2})?)`));
  const qty = field(text, 'Quantity', String.raw`(\d{1,5})\b`);
  const pct = field(text, 'Rate', String.raw`(\d{1,3}(?:\.\d+)?)\s*%`);
  return {
    kind: 'status', status, reservationId: id ?? null, brand, value,
    quantity: qty ? +qty : null, rate: pct ? Math.round(+pct * 100) / 10000 : null,
  };
}
