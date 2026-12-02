import { prisma } from '@/lib/db';
import { parseNegotiation } from '@/lib/stepPlan';
import type { SeenNegotiation } from '@/lib/carrierPlan';

// What the extension said on its last plan fetch (interpreter, steps, capabilities), kept so the scheduler can choose
// between a plan and an older command for it. App-wide (Setting with no user), one row.
const KEY = 'extension.negotiation';

/** Called by the plan route after it answered 200 or 304. `etag` is set only on a 304: the extension sent it back, so it holds that plan file. */
export async function noteNegotiation(search: string, etag: string | null, now = new Date()): Promise<void> {
  const n = parseNegotiation(search);
  if (n.interp == null) return;
  const value = JSON.stringify({ interp: n.interp, steps: n.steps, caps: n.caps, at: now.getTime(), etag } satisfies SeenNegotiation);
  const row = await prisma.setting.findFirst({ where: { userId: null, key: KEY }, select: { id: true } });
  if (row) await prisma.setting.update({ where: { id: row.id }, data: { value } });
  else await prisma.setting.create({ data: { userId: null, key: KEY, value } });
}

export async function loadNegotiation(): Promise<SeenNegotiation | null> {
  const row = await prisma.setting.findFirst({ where: { userId: null, key: KEY }, select: { value: true } });
  if (!row) return null;
  try {
    const v = JSON.parse(row.value) as Partial<SeenNegotiation>;
    const list = (x: unknown) => (Array.isArray(x) ? x.filter((s): s is string => typeof s === 'string').slice(0, 40) : []);
    return {
      interp: typeof v.interp === 'number' ? v.interp : null, steps: list(v.steps), caps: list(v.caps),
      at: typeof v.at === 'number' ? v.at : 0, etag: typeof v.etag === 'string' ? v.etag : null,
    };
  } catch { return null; }
}
