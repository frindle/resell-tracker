import { getSetting, upsertSetting } from '@/lib/db';
import { withKeyedLock } from '@/lib/keyedLock';
import { FETCH_AMAZON_EGIFT } from '@/lib/amazonEgift';
import { parseBackoff, onBlock, onSuccess, gateEgiftCommands, type EgiftBackoff } from '@/lib/amazonEgiftBackoff';

// Database side of lib/amazonEgiftBackoff.ts: one shared Setting row (no user), like the visit queue's state.
const KEY = 'amazon_egift_backoff';
const locked = <T>(work: () => Promise<T>) => withKeyedLock(KEY, work);
const load = async () => parseBackoff((await getSetting(null, KEY))?.value);
const save = (s: EgiftBackoff) => upsertSetting(null, KEY, JSON.stringify(s));

/** Poll-time gate: drops eGift commands during a cooldown, and hands out one per minimum gap. */
export async function gateEgiftClaims<T extends { type: string }>(cmds: T[], now = Date.now()): Promise<T[]> {
  if (!cmds.some(c => c.type === FETCH_AMAZON_EGIFT)) return cmds;
  return locked(async () => {
    const before = await load();
    const { cmds: out, state } = gateEgiftCommands(cmds, FETCH_AMAZON_EGIFT, before, now);
    if (state !== before) await save(state);
    return out;
  });
}

/** A capture ended on the block page: starts or extends the cooldown. True the one time it first reaches its cap (report it then). The link stays pending. */
export async function recordEgiftBlock(now = Date.now()): Promise<boolean> {
  return locked(async () => {
    const r = onBlock(await load(), now);
    await save(r.state);
    return r.capped;
  });
}

export async function resetEgiftBlocks(): Promise<void> {
  await locked(async () => { const s = await load(); const n = onSuccess(s); if (n !== s) await save(n); });
}
