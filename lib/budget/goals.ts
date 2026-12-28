import { diffDays } from './dates.ts';

export function goalProgress(g: { targetCents: number; manualCents: number; dueDate: string | null }, balanceCents: number | null, today: string): { currentCents: number; pct: number; remainingCents: number; neededPerMonthCents: number | null; reached: boolean } {
  const currentCents = balanceCents != null ? Math.max(0, balanceCents) : g.manualCents;
  const remainingCents = Math.max(0, g.targetCents - currentCents);
  const monthsLeft = g.dueDate ? Math.max(1, Math.ceil(diffDays(today, g.dueDate) / 30.44)) : 1;
  return {
    currentCents, remainingCents,
    pct: Math.min(100, Math.floor((currentCents * 100) / g.targetCents)),
    neededPerMonthCents: g.dueDate && remainingCents > 0 ? Math.ceil(remainingCents / monthsLeft) : null,
    reached: currentCents >= g.targetCents,
  };
}
