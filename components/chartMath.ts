// Pure geometry for components/charts.tsx, kept free of JSX so node can test it.

/** Smallest and largest non-null value; [0, 0] when there is none. */
export function extent(values: (number | null)[], includeZero: boolean): [number, number] {
  const v = values.filter((x): x is number => x != null);
  if (v.length === 0) return [0, 0];
  const lo = Math.min(...v);
  const hi = Math.max(...v);
  return includeZero ? [Math.min(lo, 0), Math.max(hi, 0)] : [lo, hi];
}

/** Round the range out to clean tick values (1, 2 or 5 times a power of ten, whole units). */
export function niceScale(lo: number, hi: number, target = 4): { ticks: number[]; lo: number; hi: number } {
  if (hi <= lo) hi = lo + 100;
  const raw = (hi - lo) / target;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const step = Math.max(1, (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag);
  const start = Math.floor(lo / step) * step;
  const end = Math.ceil(hi / step) * step;
  const ticks: number[] = [];
  for (let t = start; t <= end; t += step) ticks.push(t);
  return { ticks, lo: start, hi: end };
}

/** Position of v on the scale as a percentage from the low end. */
export function pos(v: number, lo: number, hi: number): number {
  return hi === lo ? 0 : ((v - lo) / (hi - lo)) * 100;
}

/** Whole-dollar axis text for cents: $800, $2k, $1.5k, -$20k, $1.2M. */
export function moneyAxis(cents: number): string {
  const d = Math.round(Math.abs(cents) / 100);
  const s = d >= 1e6 ? `${+(d / 1e6).toFixed(1)}M` : d >= 1000 ? `${+(d / 1000).toFixed(1)}k` : `${d}`;
  return `${cents < 0 && d > 0 ? '-' : ''}$${s}`;
}

/**
 * Which x labels to draw and where (left edge in px). Each label is centred on its position,
 * pushed inside [0, width]; the first and last always stay, the rest only with `gap` px to spare.
 */
export function placeLabels(items: { at: number; w: number }[], width: number, gap = 8): { i: number; left: number }[] {
  const n = items.length;
  if (n === 0 || width <= 0) return [];
  const left = items.map(l => Math.max(0, Math.min(width - l.w, (l.at / 100) * width - l.w / 2)));
  const out = [{ i: 0, left: left[0] }];
  let edge = left[0] + items[0].w;
  const stop = n > 1 ? left[n - 1] - gap : width;
  for (let i = 1; i < n - 1; i++) {
    if (left[i] >= edge + gap && left[i] + items[i].w <= stop) { out.push({ i, left: left[i] }); edge = left[i] + items[i].w; }
  }
  if (n > 1) out.push({ i: n - 1, left: left[n - 1] });
  return out;
}
