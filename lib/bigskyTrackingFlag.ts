import { normalizeTracking, trackingMatches } from './bigskyGroupSplit.ts';

/** BigSky lists `n`: the same number, or the same package with a USPS 420+ZIP prefix on one side. */
export function bigSkyKnows(known: Set<string>, n: string): boolean {
  if (known.has(n)) return true;
  for (const s of known) if (trackingMatches(s, n)) return true;
  return false;
}

/** An order's tracking numbers, normalized, empty ones dropped. */
export function orderTrackings(trackingNumbers: string | null | undefined): string[] {
  return (trackingNumbers ?? '').split(',').map(s => normalizeTracking(s.trim())).filter(Boolean);
}

/** The order has tracking numbers and the list holds every one of them. */
export function allTrackingsKnown(trackingNumbers: string | null | undefined, known: Set<string>): boolean {
  const nums = orderTrackings(trackingNumbers);
  return nums.length > 0 && nums.every(n => bigSkyKnows(known, n));
}

export interface FlagOrder {
  trackingNumbers: string | null;
  trackingSubmittedToBg: boolean;
  salePriceSynced: boolean;
  /** The order's buyer is BigSky. */
  bigSky: boolean;
}

/**
 * What a BigSky sync does with an order's "tracking submitted" flag, given every tracking number BigSky lists for the
 * user (scanned, or sent and waiting to be checked in).
 *  - 'confirm': the flag is off and BigSky lists every one of the order's numbers.
 *  - 'clear': the flag is on, the order is BigSky's and not yet paid, and BigSky lacks at least one of its numbers; the
 *    sweep then sends the order's numbers again. `canClear` false (BigSky's list could not be read) never clears.
 *  - null: leave the flag as it is.
 * One package BigSky has must not stand for the others: a second tracking number that arrives after the first was sent
 * would otherwise be marked sent and never reach BigSky.
 */
export function trackingFlagChange(o: FlagOrder, known: Set<string>, canClear: boolean): 'confirm' | 'clear' | null {
  const nums = orderTrackings(o.trackingNumbers);
  if (nums.length === 0) return null;
  const missing = nums.filter(n => !bigSkyKnows(known, n)).length;
  if (!o.trackingSubmittedToBg) return missing === 0 ? 'confirm' : null;
  if (canClear && o.bigSky && !o.salePriceSynced && missing > 0) return 'clear';
  return null;
}
