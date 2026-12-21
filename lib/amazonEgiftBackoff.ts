// Backoff for Amazon eGift captures when the card site serves its block page (plan code `site-blocked`).
// Pure: the state is one shared row (lib/amazonEgiftBackoffDb.ts). This only waits the block out; it never works around it.

export const SITE_BLOCKED = 'site-blocked';
export const BACKOFF_BASE_MS = 60 * 60_000;
export const BACKOFF_CAP_MS = 12 * 3_600_000;
// The wait after each claim is drawn at random from this range, so captures do not run on a fixed beat.
export const CLAIM_GAP_MIN_MS = 3 * 60_000;
export const CLAIM_GAP_MAX_MS = 15 * 60_000;

export type EgiftBackoff = { blocks: number; until: number; lastClaim: number; gap: number };
export const EMPTY_BACKOFF: EgiftBackoff = { blocks: 0, until: 0, lastClaim: 0, gap: 0 };

export function parseBackoff(raw: string | null | undefined): EgiftBackoff {
  try {
    const o = JSON.parse(raw ?? '') as Record<string, unknown>;
    const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
    return { blocks: Math.floor(n(o.blocks)), until: n(o.until), lastClaim: n(o.lastClaim), gap: n(o.gap) };
  } catch { return EMPTY_BACKOFF; }
}

/** The extension's failure result for a run that ended on the block page ("site-blocked at <step>"). */
export function isSiteBlocked(result: unknown): boolean {
  const e = result && typeof result === 'object' ? (result as { error?: unknown }).error : null;
  return typeof e === 'string' && (e === SITE_BLOCKED || e.startsWith(`${SITE_BLOCKED} `));
}

/**
 * A block report. One that arrives inside a cooldown (a capture already running when it began) is not counted again.
 * `capped` is true once, on the block where the cooldown first reaches its cap: that is the one to report. Links are never given up.
 */
export function onBlock(s: EgiftBackoff, now: number): { state: EgiftBackoff; capped: boolean } {
  if (now < s.until) return { state: s, capped: false };
  const blocks = s.blocks + 1;
  const raw = BACKOFF_BASE_MS * 2 ** Math.min(blocks - 1, 30);
  return { state: { ...s, blocks, until: now + Math.min(raw, BACKOFF_CAP_MS) }, capped: raw >= BACKOFF_CAP_MS && raw / 2 < BACKOFF_CAP_MS };
}

/** The first successful capture clears the count and the cooldown. */
export const onSuccess = (s: EgiftBackoff): EgiftBackoff => (s.blocks || s.until ? { ...EMPTY_BACKOFF, lastClaim: s.lastClaim, gap: s.gap } : s);

/** Of the commands up for claim, keeps all but eGift ones, and at most one eGift one when no cooldown or gap holds it. A row saved before `gap` existed waits the minimum. */
export function gateEgiftCommands<T extends { type: string }>(cmds: T[], egiftType: string, s: EgiftBackoff, now: number, rnd: () => number = Math.random): { cmds: T[]; state: EgiftBackoff } {
  const rest = cmds.filter(c => c.type !== egiftType);
  const first = cmds.find(c => c.type === egiftType);
  if (!first || now < s.until || now - s.lastClaim < (s.gap || CLAIM_GAP_MIN_MS)) return { cmds: rest, state: s };
  const gap = Math.round(CLAIM_GAP_MIN_MS + rnd() * (CLAIM_GAP_MAX_MS - CLAIM_GAP_MIN_MS));
  return { cmds: cmds.filter(c => c.type !== egiftType || c === first), state: { ...s, lastClaim: now, gap } };
}
