// Cross-group payout comparison. Pure (no imports), unit tested.
//
// Each buying group lists deals with a per-unit payout. When the same product
// (exact UPC, else exact model or part number) is bought by another group for
// more, the deal gets a flag. Title similarity is never a match.

export type GroupId = 'bfmr' | 'bg' | 'bigsky';

export const GROUP_LABEL: Record<GroupId, string> = { bfmr: 'BFMR', bg: 'BG', bigsky: 'BigSky' };

export const DEFAULT_THRESHOLD = 1;

export type GroupEntry = {
  group: GroupId;
  id: string;          // BFMR slug, BG deal key
  title: string;
  payout: number;      // per-unit dollars
  upcs: string[];      // raw, normalized on index
  models: string[];    // raw, normalized on index
  href: string;        // in-app page that shows this deal
};

export type CrossGroupFlag = {
  group: GroupId;
  id: string;
  title: string;
  payout: number;
  diff: number;        // other group's payout minus this deal's payout
  href: string;
  matchedBy: 'upc' | 'model';
  /** Set by annotateDismissed: the (this deal, other deal) pair this flag is about. */
  pair?: string;
  /** Set by annotateDismissed: the user dismissed this pair and the gap has not grown past the threshold since. */
  dismissed?: boolean;
};

export type SkippedGroup = { group: GroupId; reason: string };

/**
 * UPC-A (12), EAN-13 and GTIN-14 spell the same code with leading zeros, so
 * compare on the digits with leading zeros dropped. Fewer than 8 significant
 * digits is not a usable code; all zeros is a placeholder.
 */
export function normalizeUpc(raw: unknown): string | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const digits = String(raw).replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 14) return null;
  const sig = digits.replace(/^0+/, '');
  return sig.length >= 8 ? sig : null;
}

const MODEL_SPEC = /^\d+(GB|TB|MM|IN|PK|PACK|CT)$/;
const MODEL_PLACEHOLDERS = new Set(['NA', 'N/A', 'NONE', 'NULL', 'UNKNOWN', 'TBD']);

/**
 * An exact model or part number: case and surrounding whitespace do not matter
 * (a value with internal spaces is a phrase and never matches), nothing
 * else is loosened ("MJED4LS/A" is not "MJED4LS"). It must have both a letter
 * and a digit and at least 5 characters, so "Black" or "2024" never match.
 */
export function normalizeModel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const m = raw.trim().toUpperCase();
  if (/\s/.test(m)) return null; // "iPhone 15" is a phrase, not a part number
  if (m.length < 5 || MODEL_PLACEHOLDERS.has(m)) return null;
  if (!/[A-Z]/.test(m) || !/\d/.test(m)) return null;
  if (MODEL_SPEC.test(m)) return null; // "128GB", "2PACK": a spec, not a model
  return m;
}

export type CrossGroupIndex = {
  entries: GroupEntry[];
  byUpc: Map<string, GroupEntry[]>;
  byModel: Map<string, GroupEntry[]>;
};

function push<K, V>(m: Map<K, V[]>, k: K, v: V) {
  const a = m.get(k);
  if (a) { if (!a.includes(v)) a.push(v); } else m.set(k, [v]);
}

const usable = (e: GroupEntry) => Number.isFinite(e.payout) && e.payout > 0;

export function buildIndex(entries: GroupEntry[]): CrossGroupIndex {
  const byUpc = new Map<string, GroupEntry[]>();
  const byModel = new Map<string, GroupEntry[]>();
  for (const e of entries) {
    if (!usable(e)) continue;
    for (const u of e.upcs) { const n = normalizeUpc(u); if (n) push(byUpc, n, e); }
    for (const m of e.models) { const n = normalizeModel(m); if (n) push(byModel, n, e); }
  }
  // A model key is only trusted when it names exactly one deal per group.
  for (const [k, list] of byModel) {
    const perGroup = new Set<GroupId>();
    for (const e of list) { if (perGroup.has(e.group)) { byModel.delete(k); break; } perGroup.add(e.group); }
  }
  return { entries, byUpc, byModel };
}

/**
 * The best-paying match in another group, when it beats this deal by more than
 * `threshold`. A UPC match wins over a model match; model is tried only when
 * no other group matched on UPC.
 */
/** Higher payout wins; on a tie the smaller group:id wins, so the pick never depends on load order. */
const beats = (a: GroupEntry, b: GroupEntry) => a.payout > b.payout || (a.payout === b.payout && flagKey(a.group, a.id) < flagKey(b.group, b.id));

/** Entries in a fixed order (group, then id), whatever order the groups finished loading in. */
export const byStableId = (a: GroupEntry, b: GroupEntry) => {
  const x = flagKey(a.group, a.id), y = flagKey(b.group, b.id);
  return x < y ? -1 : x > y ? 1 : 0;
};

export function flagFor(entry: GroupEntry, index: CrossGroupIndex, threshold = DEFAULT_THRESHOLD): CrossGroupFlag | null {
  const others = (list: GroupEntry[] | undefined) => (list ?? []).filter(o => o.group !== entry.group);
  const hits = new Set<GroupEntry>();
  for (const u of entry.upcs) { const n = normalizeUpc(u); if (n) for (const o of others(index.byUpc.get(n))) hits.add(o); }
  let matchedBy: 'upc' | 'model' = 'upc';
  if (hits.size === 0) {
    matchedBy = 'model';
    for (const m of entry.models) { const n = normalizeModel(m); if (n) for (const o of others(index.byModel.get(n))) hits.add(o); }
  }
  let best: GroupEntry | null = null;
  for (const o of hits) if (!best || beats(o, best)) best = o;
  if (!best) return null;
  const diff = best.payout - entry.payout;
  if (!(diff > threshold)) return null;
  return { group: best.group, id: best.id, title: best.title, payout: best.payout, diff: Math.round(diff * 100) / 100, href: best.href, matchedBy };
}

export const flagKey = (group: GroupId, id: string) => `${group}:${id}`;

/** Dismissed flags on a group's own page: keys are `<page group>:<id>`, so the other group's dismissals are not counted. */
export function dismissedOnPage(flags: Record<string, CrossGroupFlag>, group: GroupId): number {
  return Object.entries(flags).filter(([k, f]) => f.dismissed && k.startsWith(`${group}:`)).length;
}

export function computeFlags(entries: GroupEntry[], threshold = DEFAULT_THRESHOLD): Record<string, CrossGroupFlag> {
  const index = buildIndex(entries);
  const out: Record<string, CrossGroupFlag> = {};
  for (const e of entries) {
    if (!usable(e)) continue;
    const f = flagFor(e, index, threshold);
    if (f) out[flagKey(e.group, e.id)] = f;
  }
  return out;
}

export function badgeText(f: Pick<CrossGroupFlag, 'group' | 'diff'>): string {
  return `${GROUP_LABEL[f.group]} pays $${f.diff.toFixed(2)} more`;
}

/** Threshold setting text to dollars; blank, junk or negative falls back to the default. */
export function parseThreshold(v: string | null | undefined): number {
  const n = Number(v);
  return v != null && v.trim() !== '' && Number.isFinite(n) && n >= 0 ? n : DEFAULT_THRESHOLD;
}

export type GroupLoad = GroupEntry[] | { entries: GroupEntry[]; failed: number };
export type GroupLoader = { group: GroupId; load: () => Promise<GroupLoad> };

/**
 * One load per group; a group that throws is skipped and noted, never fatal.
 * A loader may report `failed` per-deal reads; those are noted too, and the
 * entries that did load are still used.
 */
export async function collectGroups(loaders: GroupLoader[]): Promise<{ entries: GroupEntry[]; skipped: SkippedGroup[] }> {
  const results = await Promise.all(loaders.map(async l => {
    try {
      const r = await l.load();
      return Array.isArray(r) ? { ok: true as const, group: l.group, entries: r, failed: 0 } : { ok: true as const, group: l.group, entries: r.entries, failed: r.failed };
    }
    catch (e) { return { ok: false as const, group: l.group, reason: e instanceof Error ? e.message : String(e) }; }
  }));
  const entries: GroupEntry[] = [];
  const skipped: SkippedGroup[] = [];
  for (const r of results) {
    if (r.ok) {
      entries.push(...r.entries);
      if (r.failed > 0) skipped.push({ group: r.group, reason: `${r.failed} deal(s) could not be read` });
    }
    else skipped.push({ group: r.group, reason: r.reason.slice(0, 200) });
  }
  return { entries, skipped };
}

/** Small TTL cache that shares one in-flight load between callers. */
export class TtlCache<T> {
  private hit: { at: number; value: T } | null = null;
  private inflight: Promise<T> | null = null;
  private ttlMs: number;
  private now: () => number;
  constructor(ttlMs: number, now: () => number = Date.now) { this.ttlMs = ttlMs; this.now = now; }
  async get(load: () => Promise<T>): Promise<T> {
    if (this.hit && this.now() - this.hit.at < this.ttlMs) return this.hit.value;
    if (this.inflight) return this.inflight;
    this.inflight = load()
      .then(value => { this.hit = { at: this.now(), value }; return value; })
      .finally(() => { this.inflight = null; });
    return this.inflight;
  }
}
