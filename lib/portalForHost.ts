// Best current portal rate for a retailer hostname (GET /api/portal-rates/for-host).
// Pure, unit tested. Reuses lib/portalPicker.ts, so the pick matches the /go page.
import { goHref, merchantForHost, portalOptions, type PortalRateRow } from './portalPicker.ts';

export type ForHost = {
  merchant: string;
  best: { portal: string; rate: string; clickUrl: string | null };
  /** Relative /go link; open it on the tracker's own origin. */
  goUrl: string;
  /** Newest updatedAt among the merchant's rate rows (ISO). */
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
  rates: readonly (PortalRateRow & { updatedAt?: Date | string | null })[],
  ignored: readonly string[] = [],
): ForHost | null {
  const merchant = merchantForHost(host, [...new Set(rates.map(r => r.merchant))]);
  if (!merchant) return null;
  const options = portalOptions(rates, { merchant, ignored });
  const best = options.find(o => !o.excluded);
  if (!best) return null;
  const times = rates
    .filter(r => r.merchant === best.merchant && r.updatedAt != null)
    .map(r => (r.updatedAt instanceof Date ? r.updatedAt.getTime() : Date.parse(String(r.updatedAt))))
    .filter(Number.isFinite);
  return {
    merchant: best.merchant,
    best: { portal: best.portal, rate: best.rate, clickUrl: best.clickUrl },
    goUrl: goHref({ url: `https://${host}/`, src: 'ext', merchant: best.merchant }),
    asOf: times.length ? new Date(Math.max(...times)).toISOString() : null,
  };
}
