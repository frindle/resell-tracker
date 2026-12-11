const BASE = 'https://api.bfmr.com/api/v2';

export type BfmrCredentials = { apiKey: string; apiSecret: string };

export type TrackerItem = {
  reserve_id?: string;
  purchase_id?: string;
  shipment_id?: string;
  order_id?: string;
  tracking_number?: string;
  status: string;
  qty?: number;
  qty_received?: number;
  retail_price?: number;
  sub_total?: number;
  amount_paid?: number;
  total_payout?: number;
  reserved_at?: string;
  date_processed?: string;
  date_paid?: string;
  insurance_status?: string;
  [key: string]: unknown;
};

// BFMR package lifecycle, least → most advanced:
//   (reserved/purchased) → shipped → pkg received → processed → paid
// BFMR's `status` string lags behind reality (an item can be "processed"
// on their site while status still reads "shipped"), but the timestamp/
// count fields are authoritative. Derive the real status from those and
// only fall back to the string when no field has fired yet.
export const BFMR_STATUS_RANK: Record<string, number> = {
  paid: 5,
  payment_sent: 5,
  complete: 5,
  completed: 5,
  processed: 4,
  'pkg received': 3,
  pkg_received: 3,
  received: 3,
  shipped: 2,
  purchased: 1,
  reserved: 1,
};

// Terminal/inactive statuses where the status STRING is authoritative and
// must win over lifecycle fields: a returned or cancelled item can still
// carry date_processed/date_paid from before the return, and deriving
// "processed" from those would resurrect it as an active order.
export const BFMR_TERMINAL_STATUSES = new Set(['cancelled', 'returned', 'return', 'set_aside', 'closed']);

export function deriveBfmrStatus(item: Record<string, unknown>): string {
  const rawString = String(item.status ?? 'unknown').toLowerCase().trim();
  if (BFMR_TERMINAL_STATUSES.has(rawString)) return rawString;

  // Field-derived status (authoritative).
  const qtyReceived = Number(item.qty_received ?? 0);
  let fromFields: string | null = null;
  if (item.date_paid) fromFields = 'paid';
  else if (item.date_processed) fromFields = 'processed';
  else if (qtyReceived > 0) fromFields = 'pkg received';
  else if (item.tracking_number) fromFields = 'shipped';

  const fromString = String(item.status ?? 'unknown').toLowerCase().trim();

  // Take whichever is more advanced — the string can legitimately be ahead
  // in rare cases (e.g. status='paid' before date_paid is written), and the
  // fields are ahead in the common lagging case.
  if (fromFields === null) return fromString;
  const rankField = BFMR_STATUS_RANK[fromFields] ?? 0;
  const rankString = BFMR_STATUS_RANK[fromString] ?? 0;
  return rankString > rankField ? fromString : fromFields;
}

// Paid-rollup for split shipments: an order's legs pay independently, so the
// "paid" money fields must reflect only the legs actually paid. Order 900
// regressed on this — one paid leg ($1893) + one still-shipped leg ($631) read
// as fully paid and locked the order at the full $2524 sum.
export function computeBfmrPaidRollup<T>(
  activeItems: T[],
  isPaid: (item: T) => boolean,
  payoutOf: (item: T) => number | null,
): { allPaid: boolean; paidPayout: number | null; totalPayout: number | null } {
  if (activeItems.length === 0) return { allPaid: false, paidPayout: null, totalPayout: null };
  let paid = 0;
  let total = 0;
  for (const item of activeItems) {
    const p = payoutOf(item) ?? 0; // a null payout counts as 0, never poisons the sum
    total += p;
    if (isPaid(item)) paid += p;
  }
  return { allPaid: activeItems.every(isPaid), paidPayout: paid, totalPayout: total };
}

export type Deal = {
  deal_id: string;
  deal_code: string;
  retail_price: number;
  title: string;
  slug: string;
  closing_at: string;
  is_reservation_closed: boolean;
  retailers: string;
  retail_type: string;
  payout_price: number;
  deal_information: string;
  is_bundle: boolean;
  is_exclusive_deal: boolean;
  /** A list of items, or one item object (see restDealItems). */
  items: unknown;
};

export type InsuredShipment = {
  shipment: Record<string, unknown>;
};

// BFMR rate-limits with an HTML 429 page. Retry those (the request was rejected,
// so replaying even a POST is safe) honouring Retry-After, else exponential
// backoff; and never put the whole HTML page in the error text.
const BFMR_MAX_TRIES = 5;
const sleepMs = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

export function bfmrRetryDelayMs(attempt: number, retryAfter: string | null): number {
  const ra = retryAfter ? Number(retryAfter) : NaN;
  if (Number.isFinite(ra) && ra >= 0) return Math.min(ra, 30) * 1000;
  return Math.min(1500 * 2 ** attempt, 20_000);
}

export function bfmrErrorText(status: number, body: string): string {
  const t = body.replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return `BFMR ${status}: ${t.slice(0, 200)}`;
}

async function bfmrFetch(path: string, creds: BfmrCredentials, options?: RequestInit) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${BASE}${path}`, {
      ...options,
      signal: AbortSignal.timeout(30_000),
      headers: {
        'API-KEY': creds.apiKey,
        'API-SECRET': creds.apiSecret,
        'Content-Type': 'application/json',
        ...(options?.headers ?? {}),
      },
    });
    if (res.status === 429 && attempt < BFMR_MAX_TRIES - 1) {
      await sleepMs(bfmrRetryDelayMs(attempt, res.headers.get('retry-after')));
      continue;
    }
    if (!res.ok) throw new Error(bfmrErrorText(res.status, await res.text()));
    return res.json();
  }
}

export async function testConnection(creds: BfmrCredentials): Promise<boolean> {
  try {
    await bfmrFetch('/deals?page_size=1', creds);
    return true;
  } catch {
    return false;
  }
}

// My Tracker
export type TrackerFilter = {
  page_size?: number;
  page_no?: number;
  quick_filter?: 'all' | 'pending' | 'action_needed' | 'paid' | 'closed';
  status?: string;
  search?: string;
  start_date?: string;
  end_date?: string;
  order_by?: string;
  order?: 'asc' | 'desc';
  insurance_status?: string;
  trackings?: string[];
  orders?: string[];
};

export async function getMyTracker(creds: BfmrCredentials, filters: TrackerFilter = {}): Promise<TrackerItem[]> {
  const params = new URLSearchParams();
  // Handle trackings[] and orders[] arrays with repeated bracketed keys
  if (filters.trackings) {
    for (const t of filters.trackings) {
      const trimmed = String(t).trim();
      if (trimmed) params.append('trackings[]', trimmed);
    }
  }
  if (filters.orders) {
    for (const o of filters.orders) {
      const trimmed = String(o).trim();
      if (trimmed) params.append('orders[]', trimmed);
    }
  }
  // All other filter keys: skip null/undefined, stringify the rest
  for (const [k, v] of Object.entries(filters)) {
    if (k === 'trackings' || k === 'orders') continue;
    if (v != null) params.set(k, String(v));
  }
  const qs = params.toString() ? `?${params}` : '';
  const data = await bfmrFetch(`/my-tracker${qs}`, creds);
  // Return whichever key has the array
  const arr = data.my_tracker ?? data.tracker ?? data.data ?? data.items ?? data.results ?? [];
  return Array.isArray(arr) ? arr : [];
}

// Pages through /my-tracker until BFMR stops returning full pages.
//
// getMyTracker sends whatever page_size it is given and returns page 1 only.
// TrackerFilter has always declared page_no, and nothing ever passed it, so
// every caller silently saw at most `page_size` rows. With 400+ reservations
// on the account that quietly truncates the tail of any large filter --
// reservations simply never appear locally, with no error and no log line.
// Confirmed live 2026-08-22: order 111-9307122-7640241 has three reservations
// on BFMR (qty 1, 2, 3) and only two ever synced, leaving 2 units unsubmittable
// and the order's payout short by one unit ($3,650 vs the correct $4,380).
//
// Stops on a short page, an empty page, or MAX_PAGES as a runaway guard.
export async function getMyTrackerAll(
  creds: BfmrCredentials,
  filters: TrackerFilter = {},
): Promise<TrackerItem[]> {
  const pageSize = filters.page_size ?? 200;
  const MAX_PAGES = 25; // 5000 rows; far beyond current scale, bounds a bad response
  const out: TrackerItem[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const batch = await getMyTracker(creds, { ...filters, page_size: pageSize, page_no: page });
    out.push(...batch);
    if (batch.length < pageSize) break;
  }
  return out;
}

export async function updateTracker(creds: BfmrCredentials, trackerData: object[]): Promise<unknown> {
  return bfmrFetch('/my-tracker', creds, {
    method: 'POST',
    body: JSON.stringify({ tracker_data: trackerData }),
  });
}

// Deals
export async function getDeals(creds: BfmrCredentials, params?: {
  page_size?: number; page_no?: number; retailer?: string;
  retail_type?: string; exclusive_deals_only?: '0' | '1'; in_stock?: '0' | '1';
}): Promise<Deal[]> {
  const qs = params ? `?${new URLSearchParams(Object.entries(params ?? {}).map(([k, v]) => [k, String(v)]))}` : '';
  const data = await bfmrFetch(`/deals${qs}`, creds);
  const deals = data.deals;
  return Array.isArray(deals) ? deals : deals ? [deals] : [];
}

export async function getDeal(creds: BfmrCredentials, slug: string): Promise<Deal> {
  const data = await bfmrFetch(`/deals/${encodeURIComponent(slug)}`, creds);
  return data.deal;
}

// Cancel reserved (not yet purchased) tracker rows by reserve_id.
export async function cancelReservations(creds: BfmrCredentials, reserveIds: string[]): Promise<{ message?: string; invalid_reservations?: unknown[] }> {
  return bfmrFetch('/my-tracker/reservation/cancel', creds, {
    method: 'POST',
    body: JSON.stringify({ reserve_id: reserveIds }),
  });
}

/** null = BFMR's reply carried no list (unknown), which is not the same as an empty list. */
export async function getActiveReservations(creds: BfmrCredentials): Promise<unknown[] | null> {
  const data = await bfmrFetch('/deal/reservations/active', creds);
  return Array.isArray(data?.reservation_list) ? data.reservation_list : null;
}

// Shipments
export async function getShipmentStatus(creds: BfmrCredentials, trackingNumber: string): Promise<unknown[]> {
  const data = await bfmrFetch(`/shipments/status?tracking_number=${encodeURIComponent(trackingNumber)}`, creds);
  return data.tracker_data ?? [];
}

// Insurance
export async function getInsuredShipments(creds: BfmrCredentials, params?: {
  page?: number; per_page?: number; tracking_numbers?: string;
}): Promise<{ shipments: unknown[]; paging: unknown }> {
  const qs = params ? `?${new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]))}` : '';
  const data = await bfmrFetch(`/insurance/shipments${qs}`, creds);
  return { shipments: data.insurance?.shipments ?? [], paging: data.paging };
}

export async function fileInsurance(creds: BfmrCredentials, trackingNumber: string, packageValue?: number): Promise<string> {
  const body = new URLSearchParams({ tracking_number: trackingNumber });
  if (packageValue != null) body.set('package_value', String(packageValue));
  const data = await bfmrFetch('/insurance/file', creds, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  return data.message;
}

// Look-ups
export async function getRetailers(creds: BfmrCredentials): Promise<unknown[]> {
  const data = await bfmrFetch('/look-ups/retailers?page_size=1000', creds);
  const retailers = data.retailers;
  return Array.isArray(retailers) ? retailers : retailers ? [retailers] : [];
}
