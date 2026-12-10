// Backfill GiftCard.ccRate for submitted cards from Card Center rate history.
// A card's rate is the one in effect at ccSubmittedAt. Only rows with no rate,
// or a rate marked 'current' (today's rate stood in), are touched. A rate with
// source 'manual', 'reservation', or one with no source (written before this
// column existed) is never overwritten. Batched per brand: one history request
// per brand over that brand's min..max record time. Nothing secret is logged.
import { rateOn, type CcRateItem } from './ccRateOn.ts';

export type RateCard = {
  id: number;
  merchant: string;
  value: number;
  ccSubmittedAt: Date | null;
  ccRate: number | null;
  /** 'reservation' | 'history' | 'current' | 'manual' | null */
  ccRateSource: string | null;
};
export type RateAuth = { userId: number | null; email: string; password: string };

export interface RateBackfillDeps {
  /** Submitted cards of this user. */
  listCards(userId: number | null): Promise<RateCard[]>;
  getAuth(userId: number | null): Promise<RateAuth | null>;
  /** Lower-cased brand name -> Card Center brand id. One call for all brands. */
  brandIds(auth: RateAuth): Promise<Map<string, number>>;
  fetchHistory(auth: RateAuth, brandId: number, window: { start: string; end: string }): Promise<CcRateItem[]>;
  /** Writes only while the row still has no rate or a 'current' one. False = refused. */
  applyRate(cardId: number, rate: number): Promise<boolean>;
}

export type RateBackfillResult = {
  dryRun: boolean;
  candidates: number;
  wouldChange: number;
  alreadyRight: number;
  skippedHandEntered: number;
  noRateInEffect: number;
  unresolvedBrands: number;
  failedBrands: number;
  updated?: number;
  lostRace?: number;
  error?: string;
};

const normBrand = (s: string): string => s.trim().replace(/\s+/g, ' ').toLowerCase();

/** Can the backfill replace this card's rate? */
export function isFillable(c: Pick<RateCard, 'ccRate' | 'ccRateSource'>): boolean {
  return c.ccRate == null || c.ccRateSource === 'current';
}

/** Brand id for a merchant name, matched like pickCurrentRate (bidirectional substring). */
export function brandIdFor(merchant: string, ids: Map<string, number>): number | null {
  const m = normBrand(merchant);
  if (m === '') return null;
  const exact = ids.get(m);
  if (exact != null) return exact;
  for (const [name, id] of ids) if (name.includes(m) || m.includes(name)) return id;
  return null;
}

const isoSec = (ms: number): string => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');

export async function backfillRates(userId: number | null, opts: { dryRun?: boolean }, deps: RateBackfillDeps): Promise<RateBackfillResult> {
  const dryRun = opts.dryRun === true;
  const out: RateBackfillResult = {
    dryRun, candidates: 0, wouldChange: 0, alreadyRight: 0, skippedHandEntered: 0,
    noRateInEffect: 0, unresolvedBrands: 0, failedBrands: 0,
  };
  if (!dryRun) { out.updated = 0; out.lostRace = 0; }

  const all = (await deps.listCards(userId)).filter(c => c.ccSubmittedAt != null);
  const fillable: RateCard[] = [];
  const recheck: RateCard[] = []; // 'history' rows: re-read, CC may correct its history
  for (const c of all) {
    if (isFillable(c)) fillable.push(c);
    else if (c.ccRateSource === 'history') recheck.push(c);
    else if (c.ccRateSource === 'reservation') out.alreadyRight++; // stamped from the reservation itself
    else out.skippedHandEntered++; // manual, or written before the source column existed
  }
  out.candidates = fillable.length + recheck.length;
  if (!out.candidates) return out;

  const auth = await deps.getAuth(userId);
  if (!auth) { out.error = 'CardCenter credentials not configured'; return out; }

  let ids: Map<string, number>;
  try { ids = await deps.brandIds(auth); }
  catch { out.error = 'Could not read CardCenter brands'; return out; }

  const byBrand = new Map<number, RateCard[]>();
  const unresolved = new Set<string>();
  for (const c of [...fillable, ...recheck]) {
    const id = brandIdFor(c.merchant, ids);
    if (id == null) { unresolved.add(normBrand(c.merchant)); continue; }
    byBrand.set(id, [...(byBrand.get(id) ?? []), c]);
  }
  out.unresolvedBrands = unresolved.size;

  for (const [brandId, cards] of byBrand) {
    const times = cards.map(c => (c.ccSubmittedAt as Date).getTime());
    const window = { start: isoSec(Math.min(...times)), end: isoSec(Math.max(...times) + 1000) };
    let hist: CcRateItem[];
    try { hist = await deps.fetchHistory(auth, brandId, window); }
    catch (e) {
      out.failedBrands++;
      console.warn(`[cc-rate-backfill] brand ${brandId} failed: ${(e instanceof Error ? e.message : 'error').slice(0, 120)}`);
      continue;
    }
    for (const c of cards) {
      const rate = rateOn(hist, c.merchant, c.value, c.ccSubmittedAt as Date);
      if (rate == null) { out.noRateInEffect++; continue; }
      if (c.ccRate != null && Math.abs(c.ccRate - rate) < 1e-9 && c.ccRateSource === 'history') { out.alreadyRight++; continue; }
      out.wouldChange++;
      if (dryRun) continue;
      if (await deps.applyRate(c.id, rate)) out.updated = (out.updated ?? 0) + 1;
      else out.lostRace = (out.lostRace ?? 0) + 1;
    }
  }
  return out;
}

// On globalThis: Next can load this module twice (instrumentation and a route).
const lock = globalThis as unknown as { __ccRateBackfillRunning?: boolean };

/** Guarded so two applies never overlap. A dry run writes nothing and is never blocked. */
export async function runRateBackfillGuarded(
  userId: number | null,
  opts: { dryRun?: boolean },
  deps?: RateBackfillDeps,
): Promise<RateBackfillResult | { busy: true }> {
  if (!opts.dryRun) {
    if (lock.__ccRateBackfillRunning) return { busy: true };
    lock.__ccRateBackfillRunning = true;
  }
  try {
    const d = deps ?? (await import('./ccRateBackfillDeps.ts')).rateBackfillDeps;
    return await backfillRates(userId, opts, d);
  } finally { if (!opts.dryRun) lock.__ccRateBackfillRunning = false; }
}
