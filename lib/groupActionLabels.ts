// Pure helpers for the per-order "Group activity" log (no DB, safe to import from client code).

export type GroupName = 'BFMR' | 'BG' | 'BigSky';
export type GroupActionSource = 'auto' | 'manual';
export type GroupActionResult = 'ok' | 'error' | 'skipped';

export const GROUP_ACTION_LABELS = {
  submit_tracking: 'Tracking submitted',
  push_order_number: 'Order number pushed',
  reserve: 'Reservation made',
  cancel_reservation: 'Reservation cancelled',
  save_commitment: 'Commitment saved',
  edit_commitment: 'Commitment edited',
  request_payout: 'Payout requested',
  ticket_message: 'Ticket message sent',
  upload_label: 'Label uploaded',
} as const;

export type GroupActionName = keyof typeof GROUP_ACTION_LABELS;

/** Human label for an action name; unknown names (older rows) fall back to a readable form of the name. */
export function groupActionLabel(action: string): string {
  if (action in GROUP_ACTION_LABELS) return GROUP_ACTION_LABELS[action as GroupActionName];
  const s = action.replace(/_/g, ' ').trim();
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : 'Action';
}

/** "1 tracking number" / "2 tracking numbers". */
export function countSummary(n: number, singular: string, plural = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : plural}`;
}

/** "qty 2 -> 0". */
export function qtySummary(from: number, to: number): string {
  return `qty ${from} -> ${to}`;
}

/** The HTTP status our group wrappers put in their error text ("... submit tracking 502: ..."), or undefined. */
export function httpStatusFromError(e: unknown): number | undefined {
  const msg = e instanceof Error ? e.message : String(e ?? '');
  const m = /\b([1-5]\d{2})(?=:|\s*$)/.exec(msg.slice(0, 200));
  return m ? Number(m[1]) : undefined;
}

/** Result + status for a finished call: pass the thrown error, or nothing when it returned normally. */
export function groupActionOutcome(error?: unknown): { result: 'ok' | 'error'; status?: number } {
  if (error === undefined) return { result: 'ok' };
  const status = httpStatusFromError(error);
  return status === undefined ? { result: 'error' } : { result: 'error', status };
}

/** Parse a stored `detail` JSON into display lines ("key: a, b"); anything unparseable gives []. */
export function groupActionDetailLines(detail: string | null | undefined): string[] {
  if (!detail) return [];
  try {
    const obj = JSON.parse(detail) as unknown;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return [];
    const lines: string[] = [];
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (v === null || v === undefined || v === '') continue;
      const text = Array.isArray(v) ? v.map(String).join(', ') : typeof v === 'object' ? JSON.stringify(v) : String(v);
      if (text) lines.push(`${k}: ${text}`);
    }
    return lines;
  } catch {
    return [];
  }
}
