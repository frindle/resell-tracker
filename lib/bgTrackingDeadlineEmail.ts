import { pacificToUtc, zonedToUtc } from './pacificTime.ts';

// BuyingGroup "Action Required: Tracking Upload Deadline Now Active" emails. They name the deal (DL-<number>) and
// either how long is left ("12 hours remaining") or a date. Pure, no I/O: lib/inboxKnownMailRun.ts applies it.

export type BgTrackingDeadline = {
  dealId: string;
  product: string | null;
  /** The deadline as an instant; null when the mail states none we can read (or it is relative and the mail has no date). */
  dueAt: Date | null;
  /** How the deadline was read: "relative" is received time plus the hours stated (BG rounds, so approximate). */
  basis: 'relative' | 'absolute' | 'none';
};

const SUBJECT_RE = /tracking upload deadline/i;
const DEAL_RE = /\bDL-(\d{3,})\b/i;
const REMAINING_RE = /\b(\d{1,3})\s*(minute|hour|day)s?\s+remaining\b/i;
const UNIT_MS = { minute: 60_000, hour: 3_600_000, day: 86_400_000 } as const;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const ZONE_RE = '(PT|PST|PDT|ET|EST|EDT|CT|CST|CDT|MT|MST|MDT|UTC|GMT)';
// "by 12/20/2026 11:59 PM PT", "before December 20, 2026", "deadline: 12/20/2026".
const ABS_RE = new RegExp(
  String.raw`(?:by|before|until|deadline(?:\s+is)?\s*:?)\s+(?:(\d{1,2})/(\d{1,2})/(\d{4})|([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4}))(?:\s+(?:at\s+)?(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AP]M)?)?(?:\s*${ZONE_RE}\b)?`, 'i');

const clean = (s: string) => s.replace(/\s+/g, ' ').trim();

function absolute(body: string): Date | null {
  const m = body.match(ABS_RE);
  if (!m) return null;
  let mo: number; let d: number; let y: number;
  if (m[1]) { mo = +m[1]; d = +m[2]; y = +m[3]; } else {
    mo = MONTHS.indexOf(m[4].slice(0, 3).toLowerCase()) + 1; d = +m[5]; y = +m[6];
    if (mo < 1) return null;
  }
  let h = 23; let mi = 59; let s = 59;
  if (m[7]) {
    h = +m[7]; mi = +m[8]; s = +(m[9] ?? 0);
    const ap = m[10]?.toUpperCase();
    if (ap === 'PM' && h < 12) h += 12;
    if (ap === 'AM' && h === 12) h = 0;
  }
  // BuyingGroup states its deadlines in US Pacific, so that is the zone when the mail names none.
  const zone = (m[11] ?? 'PT').toUpperCase();
  const z = zone === 'PST' || zone === 'PDT' ? 'PT' : zone === 'EST' || zone === 'EDT' ? 'ET' : zone;
  return z === 'PT' ? pacificToUtc(y, mo, d, h, mi, s) : zonedToUtc(z, y, mo, d, h, mi, s);
}

/** The deal and deadline in a tracking-upload-deadline email, or null when the mail is not one. receivedAt dates a relative deadline. */
export function parseBgTrackingDeadline(subject: string, body: string, receivedAt: Date | null): BgTrackingDeadline | null {
  const text = String(body ?? '');
  if (!SUBJECT_RE.test(subject ?? '') && !SUBJECT_RE.test(text.slice(0, 600))) return null;
  const deal = text.match(DEAL_RE);
  if (!deal) return null;
  const dealId = `DL-${deal[1]}`;
  const after = text.slice((deal.index ?? 0) + deal[0].length);
  const prod = after.match(/^\s*(?:[-–—]|&mdash;)\s*([\s\S]+?)(?=\s+You have\b|\s+Important:|$)/i);
  const product = prod ? clean(prod[1]).slice(0, 200) || null : null;

  const abs = absolute(text);
  if (abs) return { dealId, product, dueAt: abs, basis: 'absolute' };
  const rel = text.match(REMAINING_RE);
  if (rel && receivedAt && !Number.isNaN(receivedAt.getTime())) {
    const unit = rel[2].toLowerCase() as keyof typeof UNIT_MS;
    return { dealId, product, dueAt: new Date(receivedAt.getTime() + +rel[1] * UNIT_MS[unit]), basis: 'relative' };
  }
  return { dealId, product, dueAt: null, basis: 'none' };
}
