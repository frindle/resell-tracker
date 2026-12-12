// The digest's "Time-sensitive" lines: BG payouts that came in short, and units BG filled on a cheaper commitment than
// planned (lib/bgCheaperFill.ts). Each can only be disputed for a while, so they lead the digest, soonest deadline first.
// The queue refuses dollar amounts, so a line names the order by its internal id and the days left; amounts stay on the order.
export type TimeSensitiveKind = 'short_pay' | 'cheaper_fill';
export type TimeSensitiveItem = { orderId: number; kind: TimeSensitiveKind; /** when BG credited or paid the order; null when unknown */ since: Date | null };

// shortcut: BG's dispute window is not stated anywhere in this repo; 14 days is a guess (the cutoff lib/bgSync.ts and
// lib/bgPriorityWatch.ts already use for an overdue receipt). Confirm the real window with BG and set it here.
export const BG_DISPUTE_WINDOW_DAYS = 14;

const DAY_MS = 86_400_000;
const LABEL: Record<TimeSensitiveKind, string> = { short_pay: 'short pay', cheaper_fill: 'cheaper commitment' };

/** Whole days left to dispute, 0 on the last day, negative once past; the full window when the start is unknown. */
export function daysLeftToDispute(since: Date | null, now: Date, windowDays = BG_DISPUTE_WINDOW_DAYS): number {
  return since == null ? windowDays : windowDays - Math.floor((now.getTime() - since.getTime()) / DAY_MS);
}

/** Lines for the open items (window not yet past), soonest first, at most `maxLines` of at most `maxChars`. */
export function timeSensitiveLines(items: readonly TimeSensitiveItem[], now: Date, maxLines = 2, maxChars = 200): string[] {
  const open = items.map(i => ({ ...i, left: daysLeftToDispute(i.since, now) })).filter(i => i.left >= 0)
    .sort((a, b) => a.left - b.left || a.orderId - b.orderId);
  if (!open.length) return [];
  const head = `ALERT Time-sensitive, soonest first:`;
  const lines: string[] = [];
  let cur = head;
  let used = 0;
  for (const i of open) {
    const piece = ` #${i.orderId} ${LABEL[i.kind]} (${i.left}d left to dispute),`;
    const room = (s: string) => Array.from(s).length + 24 <= maxChars; // 24: " and 99 more." slack
    if (!room(cur + piece)) {
      if (lines.length === maxLines - 1) break;
      lines.push(cur.replace(/,$/, ''));
      cur = `ALERT Also:`;
    }
    cur += piece;
    used++;
  }
  const more = open.length - used;
  lines.push(`${cur.replace(/,$/, '')}${more > 0 ? ` and ${more} more` : ''}.`);
  return lines;
}
