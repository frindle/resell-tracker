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

/** Show every Nth x label so that labels at least minPx wide fit across widthPx. */
export function labelStep(count: number, widthPx: number, minPx: number): number {
  return Math.max(1, Math.ceil((count * minPx) / widthPx));
}
