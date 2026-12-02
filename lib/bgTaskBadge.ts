export type BgTaskBadgeInput = { status: string; effect: string | null; damaged: boolean; discount: number | null };

function units(n: number): string {
  return n + ' unit' + (n === 1 ? '' : 's');
}

/**
 * Orders-list badge for an order's BG tasks (the API sends accepted and damaged ones). One task = one unit.
 * A unit still under BG's review shows its issue. Once BG accepts it, the Processed status already says so,
 * so an accepted unit shows nothing unless BG took a discount (it changes the payout). BG's discount has no
 * known unit (see parseTask), so it is shown as given, not as a percentage.
 */
export function bgTaskBadge(tasks: BgTaskBadgeInput[]): { text: string; parts: string[]; title: string; issue: boolean } | null {
  if (tasks.length === 0) return null;
  const title = tasks.map(t => t.effect ?? t.status + (t.damaged ? ' (damaged)' : '')).join('\n');
  // parts: the list's Status column is too narrow for the one-line text, so the table stacks them one per line.
  const open = tasks.filter(t => t.effect == null);
  let parts: string[];
  if (open.length > 0) {
    parts = [open.some(t => t.damaged) ? 'BG: damaged' : 'BG review', units(open.length)];
  } else {
    const discounted = tasks.filter(t => (t.discount ?? 0) > 0);
    if (discounted.length === 0) return null;
    parts = ['BG discount ' + Math.max(...discounted.map(t => t.discount ?? 0)), units(discounted.length)];
  }
  return { text: parts.join(' · '), parts, title, issue: open.length > 0 };
}
