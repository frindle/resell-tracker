import { prisma, getSetting, upsertSetting } from '@/lib/db';
import { withKeyedLock } from '@/lib/keyedLock';
import { FETCH_AMAZON_EGIFT, scrubEgiftPayload } from '@/lib/amazonEgift';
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

/** A capture ended on the block page. 'wait': the link stays pending and its next command is held by the gate. 'give-up': the sixth block. */
export async function recordEgiftBlock(now = Date.now()): Promise<'wait' | 'give-up'> {
  return locked(async () => {
    const r = onBlock(await load(), now);
    await save(r.state);
    return r.giveUp ? 'give-up' : 'wait';
  });
}

export async function resetEgiftBlocks(): Promise<void> {
  await locked(async () => { const s = await load(); const n = onSuccess(s); if (n !== s) await save(n); });
}

/** Gives up on every capture still waiting: their links become failed (a person retries them), the commands end failed and lose their link text. */
export async function failWaitingEgiftCaptures(): Promise<number> {
  const rows = await prisma.extensionCommand.findMany({ where: { type: FETCH_AMAZON_EGIFT, status: 'pending' } });
  for (const c of rows) {
    await prisma.extensionCommand.update({ where: { id: c.id }, data: { status: 'failed', payload: scrubEgiftPayload(c.payload), result: JSON.stringify({ error: 'site-blocked gave-up' }) } });
    try {
      const p = JSON.parse(c.payload ?? '{}') as { orderId?: unknown; linkId?: unknown };
      if (typeof p.orderId === 'number' && typeof p.linkId === 'number') await prisma.orderMgcpLink.updateMany({ where: { id: p.linkId, orderId: p.orderId, status: 'pending' }, data: { status: 'failed' } });
    } catch { /* nothing to mark */ }
  }
  return rows.length;
}
