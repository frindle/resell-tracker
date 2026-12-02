export type BgTaskBadgeInput = { status: string; effect: string | null; damaged: boolean; discount: number | null };

function units(n: number): string {
  return n + ' unit' + (n === 1 ? '' : 's');
}

/**
 * Orders-list badge for an order's BG tasks that are accepted (effect set) or damaged. One task = one unit.
 * BG's discount has no known unit (see parseTask), so it is shown as given, not as a percentage.
 */
export function bgTaskBadge(tasks: BgTaskBadgeInput[]): { text: string; title: string } | null {
  if (tasks.length === 0) return null;
  const accepted = tasks.filter(t => t.effect != null);
  const maxDiscount = accepted.reduce((m, t) => Math.max(m, t.discount ?? 0), 0);
  let text = accepted.length > 0
    ? (maxDiscount > 0 ? 'BG accepted (discount ' + maxDiscount + ') · ' + units(accepted.length) : 'BG accepted · ' + units(accepted.length))
    : 'BG flagged · ' + units(tasks.length);
  if (tasks.some(t => t.damaged)) text += ' · damaged';
  const title = tasks.map(t => t.effect ?? t.status + (t.damaged ? ' (damaged)' : '')).join('\n');
  return { text, title };
}
