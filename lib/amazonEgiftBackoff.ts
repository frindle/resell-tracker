// Backoff for Amazon eGift captures when the card site serves its block page (plan code `site-blocked`).
// Pure: the state is one shared row (lib/amazonEgiftBackoffDb.ts). This only waits the block out; it never works around it.

export const SITE_BLOCKED = 'site-blocked';
export const BACKOFF_BASE_MS = 15 * 60_000;
export const BACKOFF_CAP_MS = 4 * 3_600_000;
export const CLAIM_GAP_MS = 45_000;
export const GIVE_UP_BLOCKS = 6;

export type EgiftBackoff = { blocks: number; until: number; lastClaim: number };
export const EMPTY_BACKOFF: EgiftBackoff = { blocks: 0, until: 0, lastClaim: 0 };

export function parseBackoff(raw: string | null | undefined): EgiftBackoff {
  try {
    const o = JSON.parse(raw ?? '') as Record<string, unknown>;
    const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
    return { blocks: Math.floor(n(o.blocks)), until: n(o.until), lastClaim: n(o.lastClaim) };
  } catch { return EMPTY_BACKOFF; }
}

/** The extension's failure result for a run that ended on the block page ("site-blocked at <step>"). */
export function isSiteBlocked(result: unknown): boolean {
  const e = result && typeof result === 'object' ? (result as { error?: unknown }).error : null;
  return typeof e === 'string' && (e === SITE_BLOCKED || e.startsWith(`${SITE_BLOCKED} `));
}

/** A block report. One that arrives inside a cooldown (a capture already running when it began) is not counted again. */
export function onBlock(s: EgiftBackoff, now: number): { state: EgiftBackoff; giveUp: boolean } {
  if (now < s.until) return { state: s, giveUp: false };
  const blocks = s.blocks + 1;
  if (blocks >= GIVE_UP_BLOCKS) return { state: EMPTY_BACKOFF, giveUp: true };
  return { state: { ...s, blocks, until: now + Math.min(BACKOFF_BASE_MS * 2 ** (blocks - 1), BACKOFF_CAP_MS) }, giveUp: false };
}

/** The first successful capture clears the count and the cooldown. */
export const onSuccess = (s: EgiftBackoff): EgiftBackoff => (s.blocks || s.until ? { ...EMPTY_BACKOFF, lastClaim: s.lastClaim } : s);

/** Of the commands up for claim, keeps all but eGift ones, and at most one eGift one when no cooldown or gap holds it. */
export function gateEgiftCommands<T extends { type: string }>(cmds: T[], egiftType: string, s: EgiftBackoff, now: number): { cmds: T[]; state: EgiftBackoff } {
  const rest = cmds.filter(c => c.type !== egiftType);
  const first = cmds.find(c => c.type === egiftType);
  if (!first || now < s.until || now - s.lastClaim < CLAIM_GAP_MS) return { cmds: rest, state: s };
  return { cmds: cmds.filter(c => c.type !== egiftType || c === first), state: { ...s, lastClaim: now } };
}
