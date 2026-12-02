// Which tracking numbers the extension should look up on the FedEx / UPS public pages next (group-bound orders only). Pure: the caller
// loads the candidates and the CarrierDelivery rows and hands them in.
//
// The extension runs TRACK_CARRIER commands (payload { userId, items }) and, like the Amazon ones, only the
// real browser extension can run them, so they are always targeted at it.
import { AMAZON_EXTENSION_TARGET } from './amazonSync.ts';

export const TRACK_CARRIER = 'TRACK_CARRIER';
export const CARRIER_EXTENSION_TARGET = AMAZON_EXTENSION_TARGET;

export const CARRIER_RECHECK_MS = 6 * 60 * 60 * 1000;
/** Gap after try 1, 2, 3, ...; the last one repeats. They grow so the 8 tries span the 14-day window (about 13.75 days). */
export const CARRIER_RECHECK_GAPS_MS = [6, 12, 24, 48, 72, 72, 96].map(h => h * 60 * 60 * 1000);
export const CARRIER_MAX_ATTEMPTS = 8;
export const CARRIER_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
export const CARRIER_MAX_PER_RUN = 5;
export const CARRIER_MAX_PER_DAY = 20;

export type CarrierItem = { carrier: 'fedex' | 'ups'; trackingNumber: string };
/** statusWords: the page words that mean a tracking result has rendered (lib/carrierPage.ts), so the extension and the parser agree. */
export type CarrierCommandPayload = { userId: number; items: CarrierItem[]; statusWords: readonly string[] };

/** How far back from now an order is looked at for a ship date inside the window (a late shipment of an old order still counts). */
export const CARRIER_ORDER_SCAN_MS = 90 * 24 * 60 * 60 * 1000;

/** The ship date for the 14-day window: the shipping email's date when known, else the order date. */
export function shipDateFor(emailShippedAt: Date | null | undefined, orderDate: Date | null | undefined): Date | null {
  const ok = (d: Date | null | undefined): d is Date => !!d && Number.isFinite(d.getTime());
  return ok(emailShippedAt) ? emailShippedAt : ok(orderDate) ? orderDate : null;
}

/** Numbers handed to the extension, counted from the payloads of the TRACK_CARRIER commands created in the last 24 hours. */
export function countQueuedItems(payloads: readonly (string | null)[]): number {
  let n = 0;
  for (const raw of payloads) {
    try {
      const p = JSON.parse(raw ?? 'null') as { items?: unknown; plan?: unknown } | null;
      if (Array.isArray(p?.items)) n += p.items.length;
      // One RUN_PLAN trackCarrier command is one number.
      else if (p?.plan === CARRIER_PLAN) n += 1;
    } catch { /* an unreadable payload counts as nothing */ }
  }
  return n;
}

// ---- Track Carrier as a signed plan (config/plans.json, plan trackCarrier) ----
// An extension that advertises the capabilities below gets one RUN_PLAN command per number instead of the single
// TRACK_CARRIER command, so the carrier words and checks live in plans.json and a wording change is not an extension release.

export const CARRIER_PLAN = 'trackCarrier';
export const RUN_PLAN = 'RUN_PLAN';
/** What the plan needs from the extension: interpreter, step and capability (see the plan's minInterpreter and needs). */
export const CARRIER_PLAN_NEEDS = { interp: 3, steps: ['pause'], caps: ['pageWindow'] } as const;
/** A negotiation older than this is not trusted (the extension may have been downgraded since). */
export const NEGOTIATION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** What an extension said on its last plan fetch, and the plan file it confirmed holding (the ETag it sent back). */
export type SeenNegotiation = { interp: number | null; steps: readonly string[]; caps: readonly string[]; at: number; etag: string | null };

/**
 * True when this extension can run the trackCarrier plan: it advertised the interpreter, step and capability the
 * plan needs recently, and it holds the plan file the tracker serves now (confirmed by sending its ETag back).
 * Anything else falls back to the TRACK_CARRIER command.
 */
export function supportsTrackCarrierPlan(seen: SeenNegotiation | null | undefined, servedEtag: string | null | undefined, now: Date): boolean {
  if (!seen || !servedEtag || seen.etag !== servedEtag) return false;
  if (!Number.isFinite(seen.at) || now.getTime() - seen.at > NEGOTIATION_MAX_AGE_MS || seen.at > now.getTime() + 60_000) return false;
  if (seen.interp == null || seen.interp < CARRIER_PLAN_NEEDS.interp) return false;
  return CARRIER_PLAN_NEEDS.steps.every(x => seen.steps.includes(x)) && CARRIER_PLAN_NEEDS.caps.every(x => seen.caps.includes(x));
}

/** The public tracking page for a number (also the plan's pageUrl input). */
export function carrierPageUrl(item: CarrierItem): string {
  const n = encodeURIComponent(item.trackingNumber);
  return item.carrier === 'fedex' ? `https://www.fedex.com/fedextrack/?trknbr=${n}` : `https://www.ups.com/track?tracknum=${n}`;
}

/** The RUN_PLAN payload for one number. The key order is fixed: the queue finds these commands by their text. */
export function carrierPlanPayload(item: CarrierItem): string {
  return JSON.stringify({ plan: CARRIER_PLAN, inputs: { carrier: item.carrier, trackingNumber: item.trackingNumber, pageUrl: carrierPageUrl(item) } });
}

/** The text that marks a trackCarrier RUN_PLAN payload (for a database `contains`). */
export const CARRIER_PLAN_PAYLOAD_MARK = `"plan":"${CARRIER_PLAN}"`;

/**
 * The checks a plan result must pass before it is saved: the command it claims is a running RUN_PLAN for trackCarrier,
 * and the carrier, number and url it reports are the ones that command asked for. Returns an error text, or null.
 */
export function checkCarrierPlanCommand(row: { type: string; payload: string | null; status: string } | null, data: Record<string, unknown>): string | null {
  if (!row) return 'unknown command';
  if (row.status !== 'running') return 'command is not running';
  if (row.type !== RUN_PLAN) return 'command is not a plan command';
  let p: unknown = null;
  try { p = row.payload ? JSON.parse(row.payload) : null; } catch { return 'command payload is not valid'; }
  const o = (p ?? {}) as { plan?: unknown; inputs?: Record<string, unknown> | null };
  if (o.plan !== CARRIER_PLAN || !o.inputs || typeof o.inputs !== 'object') return 'command is for another plan';
  const i = o.inputs;
  if (i.carrier !== 'fedex' && i.carrier !== 'ups') return 'carrier is not valid';
  if (typeof i.trackingNumber !== 'string' || !/^[A-Z0-9]{8,40}$/.test(i.trackingNumber)) return 'trackingNumber is not valid';
  if (data.carrier !== i.carrier) return 'carrier does not match the command';
  if (data.trackingNumber !== i.trackingNumber) return 'trackingNumber does not match the command';
  if (typeof data.text !== 'string' || !data.text) return 'text required';
  return null;
}

export type CarrierCandidate = {
  carrier: string;
  trackingNumber: string;
  /** When the package shipped (see shipDateFor); null when unknown. */
  shippedAt: Date | null;
  /** The order is bound for a buying group: linked to a BuyingGroup commitment, a BFMR reservation or a BigSky commitment, or assigned to one of them. */
  groupBound: boolean;
};

export type CarrierRowState = {
  trackingNumber: string;
  status: string;
  deliveredAt: Date | null;
  checkedAt: Date | null;
  attempts: number;
};

export type CarrierPlanInput = {
  candidates: readonly CarrierCandidate[];
  rows: readonly CarrierRowState[];
  /** Lookups handed to the extension in the last 24 hours, rechecks included (see countQueuedItems). */
  sentLast24h: number;
  now: Date;
};

const key = (s: string) => String(s ?? '').trim().replace(/\s+/g, '').toUpperCase();

/** The status to store after a page read: a page that reads 'unknown' does not undo an 'in_transit' already seen. */
export function nextCarrierStatus(newStatus: string, storedStatus: string | null | undefined): string {
  return newStatus === 'unknown' && storedStatus === 'in_transit' ? 'in_transit' : newStatus;
}

export function planCarrierChecks(input: CarrierPlanInput): CarrierItem[] {
  const { candidates, rows, sentLast24h, now } = input;
  const room = Math.min(CARRIER_MAX_PER_RUN, CARRIER_MAX_PER_DAY - sentLast24h);
  if (room <= 0) return [];
  const byNumber = new Map(rows.map(r => [key(r.trackingNumber), r]));
  const seen = new Set<string>();
  const due: { item: CarrierItem; checkedAt: number }[] = [];
  for (const c of candidates) {
    if (!c.groupBound || (c.carrier !== 'fedex' && c.carrier !== 'ups')) continue;
    const k = key(c.trackingNumber);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    // No ship date means the 14-day window cannot be shown, so leave it alone.
    if (!c.shippedAt || now.getTime() - c.shippedAt.getTime() > CARRIER_WINDOW_MS) continue;
    const row = byNumber.get(k);
    if (row) {
      if (row.status === 'delivered' || row.deliveredAt) continue;
      if (row.attempts >= CARRIER_MAX_ATTEMPTS) continue;
      const gap = CARRIER_RECHECK_GAPS_MS[Math.min(Math.max(row.attempts - 1, 0), CARRIER_RECHECK_GAPS_MS.length - 1)];
      if (row.checkedAt && now.getTime() - row.checkedAt.getTime() < gap) continue;
    }
    due.push({ item: { carrier: c.carrier, trackingNumber: c.trackingNumber.trim() }, checkedAt: row?.checkedAt?.getTime() ?? 0 });
  }
  // Never-checked numbers first, then the one checked longest ago.
  due.sort((a, b) => a.checkedAt - b.checkedAt);
  return due.slice(0, room).map(d => d.item);
}
