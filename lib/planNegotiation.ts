import { prisma } from '@/lib/db';
import { parseNegotiation } from '@/lib/stepPlan';

// The extension asks for its plans with ?interp=<interpreter version>&steps=<step names it can run>. The tracker
// remembers the newest answer so a person can see why a plan is unavailable. Best effort: never blocks or fails the plan route.
export const NEGOTIATION_KEY = 'extension.interpreter';

export async function recordNegotiation(url: string): Promise<void> {
  try {
    const neg = parseNegotiation(new URL(url).search);
    if (neg.interp == null) return;
    const value = JSON.stringify({ interp: neg.interp, steps: neg.steps, at: new Date().toISOString() });
    const row = await prisma.setting.findFirst({ where: { userId: null, key: NEGOTIATION_KEY }, select: { id: true } });
    if (row) await prisma.setting.update({ where: { id: row.id }, data: { value } });
    else await prisma.setting.create({ data: { userId: null, key: NEGOTIATION_KEY, value } });
  } catch { /* best effort */ }
}
