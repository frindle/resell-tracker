// Best current portal rate for a retailer hostname (GET /api/portal-rates/for-host).
// Pure, unit tested. Reuses lib/portalPicker.ts, so the pick matches the /go page.
import { goHref, merchantForHost, portalOptions, type PortalRateRow } from './portalPicker.ts';

export type ForHost = {
  merchant: string;
  best: { portal: string; rate: string; clickUrl: string | null };
  /** Every usable (non-excluded, non-ignored) portal, best first; includes `best`. ratesAt is ISO, null when unknown. */
  rates: { portal: string; rate: string; clickUrl: string | null; ratesAt: string | null }[];
  /** Relative /go link; open it on the tracker's own origin. */
  goUrl: string;
  /** ratesAt of the best row itself (ISO); a link edit does not move it. */
  asOf: string | null;
};

/** A plain hostname: letters, digits, dots, hyphens only. No scheme, port, path or userinfo. */
export function cleanHost(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const h = raw.trim().toLowerCase().replace(/\.$/, '');
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(h) && h.length <= 253 ? h : null;
}

export function bestForHost(
  host: string,
  rates: readonly PortalRateRow[],
  ignored: readonly string[] = [],
): ForHost | null {
  const merchant = merchantForHost(host, [...new Set(rates.map(r => r.merchant))]);
  if (!merchant) return null;
  const options = portalOptions(rates, { merchant, ignored });
  const usable = options.filter(o => !o.excluded);
  const best = usable[0];
  if (!best) return null;
  return {
    merchant: best.merchant,
    best: { portal: best.portal, rate: best.rate, clickUrl: best.clickUrl },
    rates: usable.map(o => ({ portal: o.portal, rate: o.rate, clickUrl: o.clickUrl, ratesAt: o.ratesAt === null ? null : new Date(o.ratesAt).toISOString() })),
    goUrl: goHref({ url: `https://${host}/`, src: 'ext', merchant: best.merchant }),
    asOf: best.ratesAt === null ? null : new Date(best.ratesAt).toISOString(),
  };
}
