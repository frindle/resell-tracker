import { confirmReservation, activeListGrew, ReserveNotSentError } from '@/lib/bfmrReservationHealth';
import { getActiveReservations } from '@/lib/bfmr';
import { getSetting, upsertSetting } from '@/lib/db';
import { loggedFetch } from '@/lib/apiCallLog';
import { conflictingOrderNumber } from '@/lib/bfmrOrderGuard';
import { type TrackerRow, buildOrderIdTrackerRow } from '@/lib/bfmrJoin';
import { ALL_WEB_STATUSES, WEB_BACKFILL_FETCH, verifySubmission, type TrackerFetchOptions } from '@/lib/bfmrVerify';

// Re-exported so existing importers (the bfmr API routes) keep working; the
// definitions live in bfmrVerify.ts because that module is pure and testable.
export { ALL_WEB_STATUSES, WEB_BACKFILL_FETCH };
export type { TrackerFetchOptions };

// Re-exported so callers keep importing BFMR's Web-App surface from one
// place; the definitions live in bfmrJoin.ts because they are pure.
export { normalizeBfmrTimestamp, bfmrJoinKey, buildOrderIdTrackerRow } from '@/lib/bfmrJoin';
export type { TrackerRow } from '@/lib/bfmrJoin';

const BASE = 'https://www.bfmr.com/api';

// Session TTL: refresh 5 minutes before we expect it to expire.
// BFMR JWTs appear to be valid for ~60 minutes; we cache for 50.
const SESSION_TTL_MS = 50 * 60 * 1000;

// Safety margin applied on top of the JWT's own exp claim when deciding a
// cached session is still usable (and when seeding one manually): never trust
// the last minutes before BFMR actually rejects the token.
const JWT_EXPIRY_MARGIN_MS = 5 * 60 * 1000;

type BfmrWebSession = { token: string; xsrf: string; cookieStr: string };

/**
 * Decode a JWT's `exp` claim (unix seconds) and return it as unix-ms.
 * Returns null — never throws — when the input is not exactly a three-segment
 * JWT, the payload segment is not valid base64url JSON, or exp is missing /
 * non-numeric / non-finite. Callers use null to mean "trust whatever else we
 * have" (the stored bfmr_session_expires timestamp).
 */
export function decodeJwtExpiry(token: string): number | null {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  let payloadJson: string;
  try {
    payloadJson = Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
  } catch {
    return null;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(payloadJson);
  } catch {
    return null;
  }
  const exp = (payload as { exp?: unknown })?.exp;
  if (typeof exp !== 'number' || !Number.isFinite(exp)) return null;
  return Math.floor(exp * 1000);
}

/**
 * Manual session seed: store a token captured from a real browser login
 * (BFMR's POST /api/login is now reCAPTCHA v3-gated, so server-side login()
 * gets 403). Upserts the same settings keys getSession() reads; expires comes
 * from the JWT's own exp claim minus the safety margin, falling back to
 * now + SESSION_TTL_MS when the token isn't a decodable JWT.
 */
export async function seedBfmrWebSession(
  userId: number | null,
  token: string,
  xsrf = '',
  cookieStr = '',
): Promise<{ expires: number }> {
  const jwtExpMs = decodeJwtExpiry(token);
  const expires = jwtExpMs != null ? jwtExpMs - JWT_EXPIRY_MARGIN_MS : Date.now() + SESSION_TTL_MS;

  await Promise.all([
    upsertSetting(userId, 'bfmr_session_token', token),
    upsertSetting(userId, 'bfmr_session_xsrf', xsrf),
    upsertSetting(userId, 'bfmr_session_cookies', cookieStr),
    upsertSetting(userId, 'bfmr_session_expires', String(expires)),
  ]);

  return { expires };
}

async function login(email: string, password: string): Promise<BfmrWebSession> {
  const res = await loggedFetch({ group: 'BFMR', userId: null }, `${BASE}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ email, password, remember: false }),
  });
  if (!res.ok) {
    // A WAF block answers with an HTML error page; keep only real text bodies.
    const body = (await res.text()).trim();
    throw new Error(`BFMR web login ${res.status}${body && !body.startsWith('<') ? `: ${body.slice(0, 200)}` : ''}`);
  }
  const data = await res.json() as { access_token?: string; token?: string; data?: { access_token?: string; token?: string } };
  const payload = data.data ?? data;
  const token = payload.access_token ?? payload.token;
  if (!token) throw new Error(`BFMR web login: no token — data keys: ${Object.keys(data.data ?? data).join(', ')}`);

  const rawCookies: string[] = [];
  // Node 18+ fetch exposes getSetCookie(); fall back to parsing set-cookie header
  if (typeof (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie === 'function') {
    rawCookies.push(...(res.headers as unknown as { getSetCookie: () => string[] }).getSetCookie());
  } else {
    const h = res.headers.get('set-cookie');
    if (h) rawCookies.push(...h.split(/,(?=[^ ])/));
  }

  const cookieStr = rawCookies.map(c => c.split(';')[0]).join('; ');
  const xsrfRaw = rawCookies.find(c => c.trimStart().startsWith('XSRF-TOKEN='));
  const xsrf = xsrfRaw ? decodeURIComponent(xsrfRaw.split('=').slice(1).join('=').split(';')[0]) : '';

  return { token, xsrf, cookieStr };
}

async function getSession(email: string, password: string, userId: number | null): Promise<BfmrWebSession> {
  const [tokenRow, xsrfRow, cookiesRow, expiresRow] = await Promise.all([
    getSetting(userId, 'bfmr_session_token'),
    getSetting(userId, 'bfmr_session_xsrf'),
    getSetting(userId, 'bfmr_session_cookies'),
    getSetting(userId, 'bfmr_session_expires'),
  ]);

  const token = tokenRow?.value;
  const xsrf = xsrfRow?.value ?? '';
  const cookieStr = cookiesRow?.value ?? '';
  const expires = expiresRow ? parseInt(expiresRow.value, 10) : 0;

  // Prefer the JWT's own exp claim over the stored bfmr_session_expires: BFMR
  // now issues ~30-day tokens (captured live), so a stale stored expiry must not
  // force a reCAPTCHA-gated login() for a token that is still valid. Undecodable
  // tokens fall back to the stored timestamp, exactly like before.
  if (token) {
    const jwtExpMs = decodeJwtExpiry(token);
    // Prefer the JWT's own exp claim over the stored bfmr_session_expires: BFMR
    // now issues ~30-day tokens (captured live), so a stale stored expiry must
    // not force a reCAPTCHA-gated login() for a token that is still valid.
    // Undecodable tokens fall back to the stored timestamp, exactly like before.
    const effectiveExpires = jwtExpMs != null ? jwtExpMs - JWT_EXPIRY_MARGIN_MS : expires;
    if (Date.now() < effectiveExpires) {
      return { token, xsrf, cookieStr };
    }
  }

  const session = await login(email, password);
  const expiresAt = Date.now() + SESSION_TTL_MS;

  await Promise.all([
    upsertSetting(userId, 'bfmr_session_token', session.token),
    upsertSetting(userId, 'bfmr_session_xsrf', session.xsrf),
    upsertSetting(userId, 'bfmr_session_cookies', session.cookieStr),
    upsertSetting(userId, 'bfmr_session_expires', String(expiresAt)),
  ]);

  return session;
}

function dateWindow(months = 3): { start: string; end: string } {
  const end = new Date();
  const start = new Date(end);
  // Clamp the day first so Aug 31 minus 6 months is Feb 28, not Mar 3.
  const day = start.getDate();
  start.setDate(1);
  start.setMonth(start.getMonth() - months);
  start.setDate(Math.min(day, new Date(start.getFullYear(), start.getMonth() + 1, 0).getDate()));
  const fmt = (d: Date) => d.toISOString().split('T')[0];
  return { start: fmt(start), end: fmt(end) };
}

// ALL_WEB_STATUSES / TrackerFetchOptions now live in bfmrVerify.ts (pure,
// testable without this file's DB/session imports); imported and re-exported
// at the top of this file.

// Hard timeouts for the submit path. The verify read-back MUST be bounded:
// BFMR's read API has been observed lagging badly (10s+ syncs), and an
// unbounded fetch here is exactly what left the UI stuck on "Submitting…" /
// "0 of 1 already submitted" after BFMR had ALREADY accepted the POST and
// sent its confirmation email (order 111-3026367-4750648). The submit POST
// itself gets a generous bound too, so a hung write can't hang the UI
// forever either — a timeout there surfaces as the existing ambiguous-502
// "may have reached BFMR" path, which is strictly better than an infinite
// spinner.
const SUBMIT_POST_TIMEOUT_MS = 30_000;
const VERIFY_FETCH_TIMEOUT_MS = 8_000;

function timedLoggedFetch(
  meta: { group: string; userId: number | null },
  url: string,
  opts: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  return loggedFetch(meta, url, { ...opts, signal: ctrl.signal })
    .catch((e) => {
      if (ctrl.signal.aborted) throw new Error(`BFMR request timed out after ${timeoutMs}ms`);
      throw e;
    })
    .finally(() => clearTimeout(timer));
}

async function fetchTrackerRows(session: BfmrWebSession, opts: TrackerFetchOptions = {}, timeoutMs?: number): Promise<TrackerRow[]> {
  // Defaults match BFMR's own UI request exactly (captured live via browser
  // API spy 2026-07-31) -- 'all' was never a value BFMR's own frontend sends
  // for the action-needed view, and silently returned nothing.
  //
  // But 'action_needed' is a genuinely narrow slice: measured live 2026-08-25
  // it returns 2 rows where filter_tab 'all' over the same window returns 453.
  // That is correct for tracking submission (only awaiting-action rows can
  // take a tracking number) and wrong for the myTrackerId backfill, which
  // needs every row BFMR knows about. Hence the option.
  const { start, end } = dateWindow(opts.months ?? 3);
  const out: TrackerRow[] = [];
  const pageSize = 500;

  for (let page = 1; page <= 10; page++) {
    const params = new URLSearchParams({
      page_size: String(pageSize), page_no: String(page), start_date: start, end_date: end,
      filter_tab: opts.tab ?? 'action_needed',
      filter_status: opts.statuses ?? 'reserved,purchased,payment_error,return',
    });

    const trackerHeaders = {
      Accept: 'application/json',
      Authorization: `Bearer ${session.token}`,
      Cookie: session.cookieStr,
    };
    // timeoutMs is set only on the post-submit verify read-back (see
    // reconcileReservationSubmission): a lagging BFMR read must abort instead
    // of hanging. The pre-submit lookup keeps its existing unbounded behavior.
    const res = timeoutMs != null
      ? await timedLoggedFetch({ group: 'BFMR', userId: null }, `${BASE}/my-tracker?${params}`, { headers: trackerHeaders }, timeoutMs)
      : await loggedFetch({ group: 'BFMR', userId: null }, `${BASE}/my-tracker?${params}`, { headers: trackerHeaders });
    if (!res.ok) throw new Error(`BFMR fetch tracker ${res.status}`);
    const data = await res.json();
    // Real shape (captured live): { data: { my_tracker: [...] } } -- the rows
    // are nested under data.data.my_tracker, NOT data.data itself. The old
    // `data.data ?? data.tracker ?? data.my_tracker ?? ...` chain stopped at
    // `data.data` (a truthy object, not an array), so Array.isArray() always
    // failed and this silently returned [] on every single call -- this was
    // never actually about pagination, date windows, or filters.
    const rows = data.data?.my_tracker ?? data.my_tracker ?? data.data ?? data.tracker ?? data.items ?? data.results ?? [];
    if (!Array.isArray(rows)) break;
    out.push(...rows);
    if (rows.length < pageSize) break;
  }

  return out;
}

// Public wrapper for sync-reservations' myTrackerId backfill fallback: the
// REST surface (api.bfmr.com) never attaches my_tracker_id to ANY
// reservation (confirmed live 2026-08-25: 708/708 null, and a direct
// GET /api/bfmr/tracker shows the key is simply absent from the REST
// payload) -- exposing this lets the sync route cross-reference the two
// surfaces instead of leaving myTrackerId permanently null.
export async function getWebTrackerRows(
  email: string,
  password: string,
  userId: number | null = null,
  opts: TrackerFetchOptions = {},
): Promise<TrackerRow[]> {
  const session = await getSession(email, password, userId);
  return fetchTrackerRows(session, opts);
}

export async function getProfile(email: string, password: string, userId: number | null = null): Promise<{ apiKey: string; apiSecret: string; extToken: string }> {
  const session = await getSession(email, password, userId);

  const [profileRes, extTokenRes] = await Promise.all([
    loggedFetch({ group: 'BFMR', userId }, `${BASE}/user/profile?_ts=${Date.now()}`, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${session.token}`, Cookie: session.cookieStr },
    }),
    loggedFetch({ group: 'BFMR', userId }, `${BASE}/get-amazon-extensions-token?_ts=${Date.now()}`, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${session.token}`, Cookie: session.cookieStr },
    }),
  ]);

  if (!profileRes.ok) throw new Error(`BFMR profile ${profileRes.status}`);
  const data = await profileRes.json();
  const user = data.data?.user ?? data.data ?? data.user ?? data;
  const apiAccess = user.api_access ?? user;
  const apiKey = apiAccess.api_key ?? apiAccess.apiKey;
  const apiSecret = apiAccess.api_secret ?? apiAccess.apiSecret;
  if (!apiKey || !apiSecret) throw new Error('BFMR profile: api_key/api_secret not found in response');

  let extToken = '';
  if (extTokenRes.ok) {
    const extData = await extTokenRes.json();
    extToken = extData.data?.token ?? '';
  }

  return { apiKey, apiSecret, extToken };
}

export type BfmrDeal = {
  id: number;
  title: string;
  slug: string;
  value: string;
  retail_type: string;
  retail_price: string | null;
  above_retail_amount: string | null;
  is_reservation_closed: number;
  other_retailers: number;
  status: string;
};

export async function getDeals(email: string, password: string, userId: number | null = null): Promise<BfmrDeal[]> {
  const session = await getSession(email, password, userId);
  const all: BfmrDeal[] = [];
  const perPage = 50;

  for (let page = 1; page <= 20; page++) {
    const params = new URLSearchParams({ source: 'deals', tag: 'all', page: String(page), per_page: String(perPage), _ts: String(Date.now()) });
    const res = await loggedFetch({ group: 'BFMR', userId }, `${BASE}/deals?${params}`, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${session.token}`, Cookie: session.cookieStr },
    });
    if (!res.ok) throw new Error(`GET /api/deals page ${page}: ${res.status}`);
    const data = await res.json();
    const deals: BfmrDeal[] = data.data?.deals ?? data.deals ?? [];
    all.push(...deals);
    if (deals.length < perPage) break;
  }

  return all;
}

export type DealItemLink = {
  vendor_name: string;
  in_stock: boolean;
  link_url: string;
  identifier: string;
};

export type DealItem = {
  item_id: number;
  item_name?: string;
  max_can_reserve: number;
  is_reservation_closed: number;
  remaining_reservations: number;
  links?: DealItemLink[];
};

export async function getDealItems(email: string, password: string, dealSlug: string, userId: number | null = null): Promise<{ dealTitle: string; items: DealItem[] }> {
  const session = await getSession(email, password, userId);
  const res = await loggedFetch({ group: 'BFMR', userId }, `${BASE}/deals/${dealSlug}/items-reservations?isTracker=0&_ts=${Date.now()}`, {
    headers: { Accept: 'application/json', Authorization: `Bearer ${session.token}`, Cookie: session.cookieStr },
  });
  if (!res.ok) throw new Error(`items-reservations ${res.status}`);
  const data = await res.json();
  const deal = data.data?.deal;
  if (!deal) throw new Error('Deal not found');

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const items: DealItem[] = (deal.items ?? []).map((item: any) => ({
    ...item,
    links: (item.links ?? []).map((l: any) => ({
      vendor_name: l.vendor?.name ?? '',
      in_stock: l.in_stock === true || l.in_stock === 1,
      link_url: l.item_link?.link_url ?? '',
      identifier: l.item_link?.identifier ?? '',
    })).filter((l: DealItemLink) => l.link_url),
  }));

  return { dealTitle: deal.title ?? dealSlug, items };
}

async function activeReservationSnapshot(userId: number | null): Promise<unknown[] | null> {
  try {
    const [k, sec] = await Promise.all([getSetting(userId, 'bfmr_api_key'), getSetting(userId, 'bfmr_api_secret')]);
    if (!k?.value || !sec?.value) return null;
    return await getActiveReservations({ apiKey: k.value, apiSecret: sec.value });
  } catch {
    return null;
  }
}

export async function checkAndReserve(
  email: string,
  password: string,
  dealSlug: string,
  itemId: number,
  qty: number,
  userId: number | null = null,
): Promise<{ reserved: boolean; available: boolean; qtyReserved: number; unconfirmed?: boolean }> {
  const session = await getSession(email, password, userId).catch((e) => { throw new ReserveNotSentError(String(e instanceof Error ? e.message : e)); });

  const readItem = async (): Promise<DealItem | null> => {
    const r = await loggedFetch({ group: 'BFMR', userId }, `${BASE}/deals/${dealSlug}/items-reservations?isTracker=0&_ts=${Date.now()}`, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${session.token}`, Cookie: session.cookieStr },
    });
    if (!r.ok) return null;
    const d = await r.json();
    return ((d.data?.deal?.items ?? []) as DealItem[]).find(i => i.item_id === itemId) ?? null;
  };

  const notSent = (e: unknown): never => { throw new ReserveNotSentError(String(e instanceof Error ? e.message : e)); };
  const checkRes = await loggedFetch({ group: 'BFMR', userId }, `${BASE}/deals/${dealSlug}/items-reservations?isTracker=0&_ts=${Date.now()}`, {
    headers: { Accept: 'application/json', Authorization: `Bearer ${session.token}`, Cookie: session.cookieStr },
  }).catch(notSent);
  if (!checkRes.ok) throw new ReserveNotSentError(`Availability check ${checkRes.status}`);
  const checkData = await checkRes.json().catch(notSent);
  const items: DealItem[] = checkData.data?.deal?.items ?? [];
  const item = items.find(i => i.item_id === itemId);
  if (!item) throw new ReserveNotSentError(`Item ${itemId} not found in deal ${dealSlug}`);

  if (item.is_reservation_closed === 1 || item.max_can_reserve <= 0) {
    return { reserved: false, available: false, qtyReserved: 0 };
  }

  const qtyToReserve = Math.min(qty, Number(item.max_can_reserve));

  // Snapshot of BFMR's active reservations BEFORE the POST: the fallback read-back when the
  // item is missing from the deal list afterwards. Null (no REST creds / failed) disables it.
  const activeBefore = await activeReservationSnapshot(userId);

  const body = new URLSearchParams();
  body.set('deal_slug', dealSlug);
  body.set('reservations[0][item_id]', String(itemId));
  body.set('reservations[0][item_qty]', String(qtyToReserve));

  const res = await loggedFetch({ group: 'BFMR', userId }, `${BASE}/deals/reserve`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      Authorization: `Bearer ${session.token}`,
      Cookie: session.cookieStr,
      ...(session.xsrf ? { 'X-XSRF-TOKEN': session.xsrf } : {}),
    },
    body: body.toString(),
  });
  if (!res.ok) throw new Error(`Reserve POST ${res.status}: ${await res.text()}`);

  // A 2xx is not proof BFMR created the reservation (it has answered 2xx and made none,
  // which left the tracker saying "reserved" while the slot never existed). Read the item
  // back and count it reserved only when BFMR's own capacity dropped by what we asked for.
  // Three looks, 1.5s apart, to ride out read lag. An item missing from the read-back is
  // 'unknown' (not a failure): fall through to the active-reservation list.
  const verdict = await confirmReservation({ before: item, qty: qtyToReserve, readItem });
  if (verdict === 'confirmed') return { reserved: true, available: true, qtyReserved: qtyToReserve };
  if (verdict === 'unknown' && activeBefore) {
    const activeAfter = await activeReservationSnapshot(userId);
    if (activeAfter && activeListGrew(activeBefore, activeAfter, itemId)) {
      return { reserved: true, available: true, qtyReserved: qtyToReserve };
    }
  }
  return { reserved: false, available: true, qtyReserved: 0, unconfirmed: true };
}

// One submitted row, as actually accepted by BFMR — qty comes from BFMR's
// own tracker row (ground truth for how much that shipment covers), not
// from anything the caller guessed.
export type SubmittedTrackingRow = {
  orderId: string;
  myTrackerId: number;
  qty: number;
  trackingNumber: string;
};

// trackingMap: { [orderNumber]: trackingNumber | trackingNumber[] }
// Accepts a single string for backwards compatibility OR an array for
// split-shipment orders. When N tracking numbers are supplied for an order
// and BFMR exposes N rows with the same order_id (one per shipment), each
// row gets a different tracking number assigned in order. Rows that already
// have a tracking number set in BFMR are skipped.
export async function submitTracking(
  email: string,
  password: string,
  trackingMap: Record<string, string | string[]>,
  userId: number | null = null,
): Promise<SubmittedTrackingRow[]> {
  if (Object.keys(trackingMap).length === 0) return [];

  const session = await getSession(email, password, userId);
  const rows = await fetchTrackerRows(session);

  // Normalize the map values into mutable arrays we can pop from.
  const pendingPerOrder: Record<string, string[]> = {};
  for (const [orderId, val] of Object.entries(trackingMap)) {
    pendingPerOrder[orderId] = Array.isArray(val) ? [...val] : [val];
  }

  const toSubmit: TrackerRow[] = [];
  for (const row of rows) {
    if (!row.order_id) continue;
    const pending = pendingPerOrder[row.order_id];
    if (!pending || pending.length === 0) continue;
    if (row.tracking_number && row.tracking_number.trim()) continue; // already has tracking
    const next = pending.shift();
    if (!next) continue;
    toSubmit.push({ ...row, tracking_number: next });
  }

  if (toSubmit.length === 0) return [];

  const window = dateWindow();
  const res = await loggedFetch({ group: 'BFMR', userId }, `${BASE}/my-tracker`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${session.token}`,
      Cookie: session.cookieStr,
      ...(session.xsrf ? { 'X-XSRF-TOKEN': session.xsrf } : {}),
    },
    body: JSON.stringify({ tracker_data: toSubmit, dateRange: window }),
  });
  if (!res.ok) throw new Error(`BFMR submit tracking ${res.status}: ${await res.text()}`);

  return toSubmit.map(row => ({
    // Non-null by construction: rows without an order_id are skipped above.
    orderId: String(row.order_id),
    myTrackerId: row.my_tracker_id,
    qty: Number(row.qty) || 1,
    trackingNumber: row.tracking_number,
  }));
}

// Submit explicit (qty, tracking) rows for a single reservation. Unlike
// submitTracking() above — which fetches BFMR's current tracker rows and
// pops one tracking per existing row — this builds the tracker_data array
// directly from caller-supplied rows. Used by the per-order review UI so
// the user can split a multi-qty reservation across shipments before BFMR
// has split it server-side.
//
// Captured shape (per the 2026-06-28 spy of a qty=2 split-shipment submit):
//   { qty, id: PID, my_tracker_id, deal_id, item_id, type, status,
//     rowIndex, order_id, tracking_number }
//
// IMPORTANT (found live 2026-07-31): BFMR has two completely separate ID
// spaces for the same records. The api-key/api-secret REST API (used by
// sync-reservations to populate BfmrReservation.purchaseId/myTrackerId/
// dealId/itemId in our DB) returns opaque encrypted-string IDs. The
// session-cookie web API this function posts to expects BFMR's real
// internal *numeric* IDs — a genuinely different value, not just a
// different encoding of the same one. Passing our DB-stored IDs here
// silently submitted the wrong identifiers. Fixed by fetching fresh
// numeric tracker rows via the session (same as submitTracking() above)
// and matching by order_id, instead of trusting caller-supplied IDs at
// all — order_id is confirmed identical across both ID spaces.
export type ReservationSubmitRow = { qty: number; trackingNumber: string };

/**
 * Thrown when submitTrackingForReservation() fails BEFORE its POST
 * /my-tracker submission call is ever made (session lookup, tracker-row
 * fetch, or the my_tracker_id match). BFMR was never asked to record the
 * tracking number, so the failure is safe to retry blindly — unlike a
 * failure of the submission itself or of the post-submit verification,
 * where the request may have landed and a blind retry double-submits.
 * Callers use is() to pick the error's status/message apart from the
 * genuinely ambiguous 502 case.
 */
export class BfmrNotSubmittedError extends Error {
  static is(e: unknown): e is BfmrNotSubmittedError {
    return e instanceof BfmrNotSubmittedError;
  }
}

export async function submitTrackingForReservation(
  email: string,
  password: string,
  bfmrOrderId: string,
  myTrackerId: number,
  rows: ReservationSubmitRow[],
  userId: number | null = null,
): Promise<void> {
  if (rows.length === 0) return;

  // Everything up to and including the row lookup happens BEFORE the
  // POST /my-tracker submission call. If any of it fails, BFMR was never
  // asked to record this tracking number, so the failure is safe to retry
  // blindly. Re-throw it as BfmrNotSubmittedError so the caller can tell
  // it apart from a failure of the submission itself (or of the post-submit
  // verification below), where the request may have landed.
  let session: BfmrWebSession;
  let match: TrackerRow;
  try {
    session = await getSession(email, password, userId);
    const trackerRows = await fetchTrackerRows(session);
    // Match by my_tracker_id, NOT order_id -- a single BFMR order can be split
    // across multiple reservations sharing one bfmrOrderId (e.g. a 3-way split
    // shipment), and order_id alone can't tell them apart. Matching on the
    // shared order_id let one reservation's submission silently land on a
    // DIFFERENT reservation's tracker row instead: confirmed live on order 880
    // — BFMR's own portal showed "Enter tracking." for a reservation
    // resell-tracker believed was fully submitted, while a sibling reservation
    // under the same order ended up holding that tracking number instead.
    const found = trackerRows.find(r => r.my_tracker_id === myTrackerId);
    if (!found) {
      throw new Error(`No BFMR tracker row found for my_tracker_id ${myTrackerId} (order ${bfmrOrderId}) — sync reservations from BFMR first`);
    }
    match = found;
  } catch (e) {
    throw new BfmrNotSubmittedError(e instanceof Error ? e.message : String(e));
  }
  const window = dateWindow();

  const tracker_data = rows.map((r, idx) => ({
    qty: r.qty,
    id: match.PID ?? match.id,
    my_tracker_id: match.my_tracker_id,
    deal_id: match.deal_id,
    item_id: match.item_id,
    type: 'purchased',
    status: 'purchased',
    rowIndex: idx,
    order_id: match.order_id,
    tracking_number: r.trackingNumber,
  }));

  // Bounded on purpose: a hung write must surface (as the route's existing
  // ambiguous-502 "may have reached BFMR" path) instead of holding the UI in
  // "Submitting…" forever.
  const res = await timedLoggedFetch({ group: 'BFMR', userId }, `${BASE}/my-tracker`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${session.token}`,
      Cookie: session.cookieStr,
      ...(session.xsrf ? { 'X-XSRF-TOKEN': session.xsrf } : {}),
    },
    body: JSON.stringify({ tracker_data, dateRange: window }),
  }, SUBMIT_POST_TIMEOUT_MS);
  if (!res.ok) throw new Error(`BFMR submit reservation tracking ${res.status}: ${await res.text()}`);

  // ACCEPT is the contract of this function — and it ends here. The old code
  // then blocked on a post-submit VERIFY read-back (verifySubmission below,
  // inlined) before returning, so a lagging BFMR read API hung the whole
  // submit: order 111-3026367-4750648 got BFMR's confirmation email while our
  // UI sat on "Submitting…" / "0 of 1 already submitted" forever, because the
  // local BfmrSubmittedShipment record was only written after verify resolved.
  //
  // Verify is now a NON-BLOCKING reconciliation: reconcileReservationSubmission()
  // below runs detached (via submitAndReconcile in lib/bfmrSubmitFlow.ts) with
  // bounded, hard-timeout fetches, and its only job is to FLAG a mismatch
  // later — it can never hang the UI or revert a recorded submission. The
  // read-back semantics are unchanged: WEB_BACKFILL_FETCH breadth (a row that
  // moved to a shipped-type status on submit stays visible), bounded retry for
  // genuine read-after-write lag ('not-found' / 'pending'), and a mismatch —
  // the order-880 guard, where the row holds a DIFFERENT non-empty number — is
  // still never retried into success. Only its consequence changed: it logs
  // instead of throwing away an accepted submit.
}

/**
 * Non-blocking post-submit reconciliation (the old inline verify, decoupled).
 * Bounded by construction: every read-back fetch carries a hard timeout
 * (VERIFY_FETCH_TIMEOUT_MS) and the retry loop is small (2 attempts), so even
 * a fully hung BFMR read API terminates. Returns a verdict instead of
 * throwing — 'ok' / 'pending' / 'mismatch' / 'not-found' are all outcomes the
 * caller may log; only network/session failures propagate, and the caller
 * treats those as "unverifiable", never as grounds to revert a recorded
 * submission. The order-880 mismatch guard lives in classifyVerify/
 * verifySubmission (bfmrVerify.ts) and is preserved exactly: a different
 * non-empty tracking number on the row is reported, never retried into ok.
 */
export async function reconcileReservationSubmission(
  email: string,
  password: string,
  myTrackerId: number,
  expected: string,
  userId: number | null = null,
): Promise<{ verdict: 'ok' | 'pending' | 'mismatch' | 'not-found'; actual: string | null }> {
  const session = await getSession(email, password, userId);
  return verifySubmission(
    (opts) => fetchTrackerRows(session, opts, VERIFY_FETCH_TIMEOUT_MS),
    myTrackerId,
    expected,
    { attempts: 2, delayMs: 1500 },
  );
}

/**
 * Push an order number onto a BFMR reservation — and, when the order covers
 * only part of it, split it in the same POST.
 *
 * Captured from BFMR's own "Multiple Order No." flow on 2026-08-25, because the
 * mechanism is not what it looks like. There is no split endpoint and no SID
 * manipulation: **reducing `qty` on the reservation row IS the split.** BFMR
 * splits off the assigned units, flips that row to `Purchased`, and creates the
 * remainder as a new reservation row on its own side, awaiting its own order
 * number. Posting the row's CURRENT qty just sets the order number. One shape
 * covers both, so there is one function.
 *
 * Observed request/response, verbatim:
 *   POST /my-tracker
 *   { tracker_data: [{ qty: 3, id: 1841666, RID: 1841666, PID: null, SID: null,
 *                      deal_id: 9645, item_id: 9042, my_tracker_id: 4901929,
 *                      type: "reservation", status: "reserved",
 *                      retail_price: 97, rowIndex: 0,
 *                      order_id: "111-4675771-1713018" }],
 *     dateRange: { start: "2026-05-25", end: "2026-08-25" } }
 *   -> 200 { success: true, message: "Data updated successfully!" }
 * A qty-5 reservation became a 3 (Purchased, with the order number) and a 2
 * (Reserved, blank order number).
 *
 * WHY THIS TAKES ONLY my_tracker_id: BFMR has two completely separate ID spaces
 * for the same records, and this endpoint speaks the numeric one. The REST API
 * that populates BfmrReservation returns opaque base64 for reserve_id /
 * purchase_id / deal_id / item_id, and never returns RID/PID/my_tracker_id at
 * all. The previous version of this code took our stored REST ids and did
 * `parseInt(reserveId, 10)` on them; measured live 2026-08-25 that is NaN on
 * 708/708 rows, and `JSON.stringify(NaN)` is `null`, so every identity in the
 * payload would have been null — and deal_id/item_id would have gone out as
 * base64 strings where BFMR wants 9645 and 9042. So: resolve the live Web row
 * by my_tracker_id (unique — verified across all 453 rows BFMR returns) and
 * take every numeric identity from BFMR's own current row, exactly as
 * submitTrackingForReservation already does.
 *
 * `tracking_number` is echoed back from that same live row rather than omitted:
 * the captured payload omits it, but only on a row whose tracking was blank, so
 * omission proves nothing about whether BFMR preserves or clears it. Echoing
 * BFMR's own current value is correct under either behaviour.
 *
 * IMPORTANT for the caller: after a SPLIT the LOCAL reservation record is
 * stale. BFMR now has two rows where we recorded one, and the remainder carries
 * a RID we have never seen. Linking the remaining units to a second order
 * requires a reservation re-sync first — there is no way to derive it from the
 * response, which returns no identifiers.
 */
export type OrderNumberPushResult = {
  /** The exact tracker_data[0] object sent (or that would be sent on a dry run). */
  payload: Record<string, unknown>;
  /** True when qty was reduced, i.e. BFMR split the reservation. */
  split: boolean;
  /** BFMR's current qty on that row, before this POST. */
  bfmrQty: number;
  dryRun: boolean;
};


export async function pushReservationOrderNumber(
  email: string,
  password: string,
  myTrackerId: number,
  qty: number,
  orderNumber: string,
  userId: number | null = null,
  opts: { dryRun?: boolean } = {},
): Promise<OrderNumberPushResult> {
  const session = await getSession(email, password, userId);
  // Look the row up in the widest view BFMR serves, not just action_needed —
  // this must not fail merely because the row sits in a tab we didn't ask for.
  const rows = await fetchTrackerRows(session, WEB_BACKFILL_FETCH);
  const matches = rows.filter(r => Number(r.my_tracker_id) === Number(myTrackerId));
  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly 1 BFMR tracker row for my_tracker_id ${myTrackerId}, found ${matches.length} ` +
      `— refusing to push order number ${orderNumber}. Re-sync reservations from BFMR first.`,
    );
  }
  const match = matches[0];

  const bfmrQty = parseInt(String(match.qty ?? '0'), 10) || 0;
  if (qty > bfmrQty) {
    throw new Error(
      `Refusing to push order number ${orderNumber}: qty ${qty} exceeds BFMR's current qty ${bfmrQty} ` +
      `on my_tracker_id ${myTrackerId}. Increasing qty is not a split and would not mean what it looks like.`,
    );
  }

  const trackerRow = buildOrderIdTrackerRow(match, qty, orderNumber);
  const result: OrderNumberPushResult = {
    payload: trackerRow,
    split: qty < bfmrQty,
    bfmrQty,
    dryRun: opts.dryRun === true,
  };
  if (opts.dryRun) return result;

  // Never overwrite an order number BFMR already holds on THIS row (my_tracker_id is unique,
  // so the two halves of a split are never confused). Retry must not clobber another order.
  const held = conflictingOrderNumber(match.order_id, orderNumber);
  if (held !== null) {
    throw new Error(`BFMR already has a different order number (${held}) on this reservation — not overwritten`);
  }

  const window = dateWindow();
  const res = await loggedFetch({ group: 'BFMR', userId }, `${BASE}/my-tracker`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${session.token}`,
      Cookie: session.cookieStr,
      ...(session.xsrf ? { 'X-XSRF-TOKEN': session.xsrf } : {}),
    },
    body: JSON.stringify({ tracker_data: [trackerRow], dateRange: window }),
  });
  if (!res.ok) throw new Error(`BFMR push order_id ${res.status}: ${await res.text()}`);

  return result;
}

export async function cancelReservation(
  email: string,
  password: string,
  trackerRow: Record<string, unknown>,
  userId: number | null = null,
): Promise<void> {
  const session = await getSession(email, password, userId);
  const res = await loggedFetch({ group: 'BFMR', userId }, `${BASE}/my-tracker/action`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${session.token}`,
      Cookie: session.cookieStr,
      ...(session.xsrf ? { 'X-XSRF-TOKEN': session.xsrf } : {}),
    },
    body: JSON.stringify({ action: 'cancel', tracker_data: [trackerRow] }),
  });
  if (!res.ok) throw new Error(`BFMR cancel reservation ${res.status}: ${await res.text()}`);
}
