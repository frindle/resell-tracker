import { loggedFetch } from '@/lib/apiCallLog';
import { bgDealsForm, parseBgDeals, type BgDealsQuery } from '@/lib/bgDealsParse';
import { bgPageAll, bgListForm } from '@/lib/bgPaging';
import { replyShape } from '@/lib/bgDisputes';
import type { BGActivity } from '@/lib/bgPaymentLedger';
import { parseCommitmentsResponse } from '@/lib/bgCommitmentsResponse';
import { fetchAllCommitments } from '@/lib/bgCommitmentPaging';
import { BgAuthError, bgAuthReason, bgMaintenance, parseBgTokens, type BgTokenSet } from '@/lib/bgAuthTokens';
import { editCommitmentForm, bgEditError, pickCommitmentToEdit, countProblem } from '@/lib/bgCommitmentEdit';

const BASE = 'https://api.prod.buyinggroup.com/v1';

/** A 200's JSON, unless it is the maintenance notice: read as data, that is an empty list or a tracking "sent". */
async function bgJson(res: Response) {
  const raw = await res.json();
  const down = bgMaintenance(raw);
  if (down) throw new Error(down);
  return raw;
}

/** The tokens in a 200 auth reply (a login may send only the refresh one); without them it is a refusal, never a session. */
async function bgAuthTokens(kind: 'login' | 'refresh', res: Response): Promise<BgTokenSet> {
  const raw = await res.json();
  const tokens = parseBgTokens(raw);
  if (!tokens.access && !(kind === 'login' && tokens.refresh)) throw new BgAuthError(kind, res.status, bgMaintenance(raw) ?? bgAuthReason(JSON.stringify(raw)));
  return tokens;
}

export type BuyingGroupCredentials = {
  email: string;
  password: string;
};

// Token replies are read by parseBgTokens (lib/bgAuthTokens.ts).

export type BGReceipt = {
  id: number;
  order_number: string;
  store_name: string;
  status: string;
  total_amount: string;
  cashback_amount: string;
  created_at: string;
  updated_at: string;
  tracking_number?: string;
  tracking_url?: string;
  payment_date?: string;
  [key: string]: unknown;
};

export type BGDealItemStore = {
  store_slug: string;
  store_name: string;
  store_icon_new?: string;
  link?: string;
  [key: string]: unknown;
};

export type BGDealItem = {
  key?: string;
  item_stores?: BGDealItemStore[];
  [key: string]: unknown;
};

export type BGDealFlag = {
  slug: string;
  name: string;
  active: boolean;
};

export type BGDeal = {
  key: string;
  deal_id: string;
  title: string;
  image_new?: string;
  active: boolean;
  price: string;          // what BG pays per unit, before the commission
  commission: string;     // bonus on top of price; the payout is price + commission
  old_price?: string | null;
  commit_required: boolean;
  commit_locked: boolean;
  is_special: boolean;
  expiry_day?: string;    // MM-DD-YYYY
  flags?: BGDealFlag[];
  deal_item?: BGDealItem[];
  [key: string]: unknown;
};

export type BGCommitmentItem = {
  key: string;
  item_title: string;
  item_model: string;
  item_id: string;
  item_image_new?: string;
  upc?: string;
  limit_total: number | null;
  limit_user: number | null;
  enabled: boolean;
  in_stock: boolean;
  commission: string;
  current_cost: string;
  total: string;
  bg_points_reward: number;
  commitment_count: number | null;
  commitment_percentage: number | null;
};

export type BGCommitment = {
  key: string;
  commitment_id: string;                                    // e.g. "CM-264497594"
  deal: { key: string; title: string; deal_id: string };
  deal_id: string;                                          // e.g. "DL-06260061"
  item: { key: string; item_id: string; image_new?: string; image?: string | null };
  deal_status: boolean;
  status: string;                                           // "ACTIVE", etc.
  count: number;                                            // committed quantity
  fulfilled: number;                                        // delivered quantity per BG
  expiry_day: string;                                       // "MM-DD-YYYY"
  price: string;                                            // numeric string
  commission: string;                                       // numeric string
  total: string;                                            // numeric string
  bg_points_reward: number;
  created_dt: string;                                       // "MM-DD-YYYY, HH:MM:SS"
  editable: boolean;
  tracking_linked_required: boolean;
  tracking_link_expiry_date?: string | null;                // "MM-DD-YYYY, HH:MM:SS"; set when tracking is required
  tracking_link_state?: string;                             // "NOT_REQUIRED", "EXPIRED", ...
  [key: string]: unknown;
};

/**
 * /claim/get_claims, sent like the other list calls (POST, multipart form with page/page_size, see bgListForm). With a claim id it
 * filters by claim_id; without one it asks for one page of 100, newest first.
 */
export function bgClaimsForm(claimId: string | null): FormData {
  const f = bgListForm(1, 100);
  if (claimId) f.set('claim_id', claimId);
  else { f.set('order_by', 'created_dt'); f.set('direction', 'desc'); }
  return f;
}

export function getClaims(token: string, claimId: string | null) {
  return bgFetch('/claim/get_claims', token, { method: 'POST', body: bgClaimsForm(claimId) });
}

/** The list behind Orders > Order Price Dispute, newest page of 100. Read only. */
export function getDisputes(token: string) {
  return bgFetch('/receipt/get_disputes', token, { method: 'POST', body: bgListForm(1, 100) });
}

export async function bgFetch(path: string, token: string, options?: RequestInit) {
  // Retry once on transient upstream errors (502/503/504 or network failure).
  // BG's edge sporadically returns 502 even though the API is healthy.
  // A FormData body sets its own multipart Content-Type (with boundary).
  const isForm = options?.body instanceof FormData;
  const headers = {
    Authorization: `Bearer ${token}`,
    ...(isForm ? {} : { 'Content-Type': 'application/json' }),
    ...(options?.headers ?? {}),
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await loggedFetch({ group: 'BuyingGroup', userId: null }, `${BASE}${path}`, { ...options, headers });
      if (res.ok) return await bgJson(res);
      if (attempt === 0 && (res.status === 502 || res.status === 503 || res.status === 504)) {
        await new Promise(r => setTimeout(r, 750));
        continue;
      }
      const body = await res.text().catch(() => '');
      throw new Error(`BuyingGroup API ${res.status}: ${body}`);
    } catch (e) {
      if (attempt === 0 && e instanceof TypeError) {
        // network/DNS hiccup
        await new Promise(r => setTimeout(r, 750));
        continue;
      }
      throw e;
    }
  }
  throw new Error('BuyingGroup API: unreachable');
}

// ---------------------------------------------------------------------------
// Auth — Django simplejwt pattern
// ---------------------------------------------------------------------------

const AUTH_BASE = 'https://api.prod.buyinggroup.com/v2';
const LOGIN_ENDPOINT = '/token/get';
const REFRESH_ENDPOINT = '/token/refresh';

// Both throw BgAuthError with the status and BuyingGroup's own reason (lib/bgAuthTokens.ts), never a token.
export async function login(creds: BuyingGroupCredentials, userId: number | null = null): Promise<BgTokenSet> {
  const res = await loggedFetch({ group: 'BuyingGroup', userId }, `${AUTH_BASE}${LOGIN_ENDPOINT}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: creds.email, password: creds.password }),
  });
  if (!res.ok) throw new BgAuthError('login', res.status, bgAuthReason(await res.text().catch(() => '')));
  return bgAuthTokens('login', res);
}

/** The new access token and, when BuyingGroup rotates it, the new refresh token and its expiry. */
export async function refreshAccessToken(refresh: string, userId: number | null = null): Promise<BgTokenSet> {
  const res = await loggedFetch({ group: 'BuyingGroup', userId }, `${AUTH_BASE}${REFRESH_ENDPOINT}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refresh }),
  });
  if (!res.ok) throw new BgAuthError('refresh', res.status, bgAuthReason(await res.text().catch(() => '')));
  return bgAuthTokens('refresh', res);
}

// ---------------------------------------------------------------------------
// Payments
// ---------------------------------------------------------------------------

export type BGPayment = {
  key: string;
  payment_id: string;
  amount: string;
  type: string;
  status: string; // "PAID", "REQUESTED", "SENT"
  paid_dt: string | null;
  processed_dt: string | null;
  created_dt: string;
  [key: string]: unknown;
};

export async function getPayments(token: string): Promise<BGPayment[]> {
  // Paginate. The old single `{}` POST only returned page 1, so REQUESTED
  // payments beyond the server's default page size were silently dropped —
  // that undercounts `requestedCents` in bgSync and marks not-yet-disbursed
  // receipts as truly Paid. Page through until a short page, deduping by
  // payment_id in case the endpoint ignores the params and returns everything.
  return bgPageAll<BGPayment>(
    (page) => bgFetch('/payment/get_payments', token, { method: 'POST', body: bgListForm(page, 100) }),
    'payments',
    (p) => String(p.payment_id ?? p.key ?? JSON.stringify(p)),
  );
}

// The account's activity feed (credits per receipt, payments): lets the sync tell exactly which receipts each payment covers.
// Field names are inferred from BG's web app; the parser is tolerant and the first row's keys are logged once.
let activityKeysLogged = false;
// `signal` is one deadline for all the pages.
export async function getActivities(token: string, signal?: AbortSignal): Promise<BGActivity[]> {
  let reply: unknown;
  const rows = await bgPageAll<BGActivity>(
    async (page) => {
      const body = bgListForm(page, 100);
      body.set('mode', 'page'); // as BG's own page asks for it
      return (reply = await bgFetch('/activity/get_activities', token, { method: 'POST', body, signal }));
    },
    'activities',
    (a) => `${a.type ?? ''}|${a.reference_id ?? ''}|${a.created_dt ?? ''}|${a.amount ?? a.balance_delta ?? ''}`,
  );
  if (rows.length === 0) console.warn(`[bg/activities] no rows read; reply: ${replyShape(reply)}`); // a renamed list reads as an empty one
  if (!activityKeysLogged && rows.length > 0) {
    activityKeysLogged = true;
    console.log(`[bg/activities] first row keys: ${Object.keys(rows[0]).join(',')}`);
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Receipts / Tracker
// ---------------------------------------------------------------------------

export async function getReceipts(
  token: string,
  page = 1,
  pageSize = 50,
): Promise<{ results: BGReceipt[]; count: number }> {
  return bgFetch('/receipt/get_receipts', token, {
    method: 'POST',
    body: bgListForm(page, pageSize),
  });
}

// Every receipt, across all pages (see lib/bgPaging.ts for why not row counts).
export async function getAllReceipts(token: string): Promise<BGReceipt[]> {
  return bgPageAll<BGReceipt>((page) => getReceipts(token, page, 50), 'receipts',
    (r) => String((r as { receipt_id?: unknown }).receipt_id ?? JSON.stringify(r)));
}

// The Returns page's tasks (one per item BG flagged: ready, label, sent, support, accepted ...). The
// rows are parsed by lib/bgReturns.ts; the body is the multipart form the site's own list calls use.
export async function getAllReturnTasks(token: string): Promise<unknown[]> {
  return bgPageAll<unknown>(
    (page) => bgFetch('/task/get_tasks', token, { method: 'POST', body: bgListForm(page, 50) }),
    'tasks',
    (r) => String((r as { key?: unknown }).key ?? JSON.stringify(r)),
  );
}

export type BgChatMessage = { key?: string; type?: string; chat_message?: string; file_url_new?: string; user?: unknown; created_dt?: string };

// One page (10, newest first) of a support ticket's chat. Pass the last message's key as lastChat for the next page.
export async function getTicketChat(token: string, ticket: string, lastChat: string): Promise<BgChatMessage[]> {
  const f = new FormData();
  f.set('ticket', ticket);
  f.set('last_chat', lastChat);
  const data = await bgFetch('/ticket/get_ticket_chat', token, { method: 'POST', body: f });
  const msgs = data?.payload?.messages;
  return Array.isArray(msgs) ? msgs : [];
}

// Posts a chat message (with a file part) to a support ticket. Throws unless BG answers status SUCCESS.
export async function saveTicketMessage(token: string, body: FormData): Promise<void> {
  const data = await bgFetch('/ticket/save_message', token, { method: 'POST', body });
  if (data?.status !== 'SUCCESS') throw new Error('BuyingGroup save_message not successful');
}

export async function getReceiptDetails(token: string, receiptId: number): Promise<BGReceipt> {
  return bgFetch('/receipt/get_details', token, {
    method: 'POST',
    body: JSON.stringify({ receipt_id: receiptId }),
  });
}

// ---------------------------------------------------------------------------
// Orders (includes unprocessed/processing/shipped before receipt is created)
// ---------------------------------------------------------------------------

export type BGOrder = {
  id: number;
  order_number?: string;
  status: string;
  tracking_number?: string;
  tracking_url?: string;
  store_name?: string;
  total_amount?: string;
  created_at?: string;
  [key: string]: unknown;
};

export async function getOrders(
  token: string,
  page = 1,
  pageSize = 50,
): Promise<{ results: BGOrder[]; count: number }> {
  return bgFetch('/order/get_orders', token, {
    method: 'POST',
    body: bgListForm(page, pageSize),
  });
}

// Every BG order, across all pages.
export async function getAllOrders(token: string): Promise<BGOrder[]> {
  return bgPageAll<BGOrder>((page) => getOrders(token, page, 50), 'orders',
    (o) => String(o.id ?? JSON.stringify(o)));
}

// ---------------------------------------------------------------------------
// Submit tracking
// ---------------------------------------------------------------------------

export async function submitTracking(token: string, trackingNumbers: string[]): Promise<unknown> {
  // BG's edge sporadically returns 502/503/504 on add_trackings even when the
  // call is fine. Retry once with the same payload before giving up.
  for (let attempt = 0; attempt < 2; attempt++) {
    const form = new FormData();
    form.append('tracking_list', JSON.stringify(trackingNumbers));
    const res = await loggedFetch({ group: 'BuyingGroup', userId: null }, `${BASE}/order/add_trackings`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    if (res.ok) return await bgJson(res);
    if (attempt === 0 && (res.status === 502 || res.status === 503 || res.status === 504)) {
      console.warn(`[bg/submit-tracking] transient ${res.status}, retrying once`);
      await new Promise(r => setTimeout(r, 750));
      continue;
    }
    const body = await res.text().catch(() => '');
    throw new Error(`BuyingGroup submit tracking ${res.status}: ${body}`);
  }
  throw new Error('BuyingGroup submit tracking: unreachable');
}

// ---------------------------------------------------------------------------
// Deals
// ---------------------------------------------------------------------------

export async function getDeals(token: string, params: BgDealsQuery = {}): Promise<{ results: BGDeal[]; count: number }> {
  const form = new FormData();
  for (const [k, v] of Object.entries(bgDealsForm(params))) form.append(k, v);
  const raw = await bgFetch('/deal/get_deals', token, { method: 'POST', body: form });
  return parseBgDeals<BGDeal>(raw);
}

// ---------------------------------------------------------------------------
// Dashboard stats
// ---------------------------------------------------------------------------

export async function getStatistics(token: string): Promise<Record<string, unknown>> {
  return bgFetch('/dashboard/get_statistics', token, { method: 'POST', body: '{}' });
}

export async function getBalance(token: string): Promise<{ remaining_balance: number }> {
  const data = await bgFetch('/dashboard/get_statistics', token, { method: 'POST', body: '{}' }) as Record<string, unknown>;
  const payload = (data?.payload as Record<string, unknown> | undefined);
  const balance = payload?.balance as Record<string, unknown> | undefined;
  return { remaining_balance: parseFloat(String(balance?.remaining_balance ?? 0)) || 0 };
}

// ---------------------------------------------------------------------------
// Commitments
// ---------------------------------------------------------------------------

type BgPayload<T> = { payload: T };

export async function getCommitmentItems(token: string, dealKey: string): Promise<BGCommitmentItem[]> {
  const data = await bgFetch('/commitment/get_commitment_items', token, {
    method: 'POST',
    body: JSON.stringify({ deal_key: dealKey }),
  }) as BgPayload<{ commitment_items: BGCommitmentItem[] }>;
  return data.payload?.commitment_items ?? [];
}

export async function saveCommitment(token: string, dealKey: string, itemKey: string): Promise<unknown> {
  return bgFetch('/commitment/save_commitment', token, {
    method: 'POST',
    body: JSON.stringify({ deal_key: dealKey, item_key: itemKey }),
  });
}

/**
 * Sets a commitment's count on BG (0 voids an unfulfilled one). BG names the commitment by its record
 * `key`; pass it when the caller holds BG's live record, otherwise the one open commitment for the deal
 * item is looked up. Throws when BG refuses (it answers HTTP 200 with status FAIL), so a refusal is never
 * taken for an edit. See lib/bgCommitmentEdit.ts.
 */
export async function editCommitment(token: string, dealKey: string, itemKey: string, quantity: number, commitmentKey?: string): Promise<unknown> {
  let key = commitmentKey;
  if (!key) {
    const { commitments, complete } = await fetchAllCommitments(p => getCommitments(token, p, 100));
    const pick = pickCommitmentToEdit(commitments, dealKey, itemKey, complete);
    if ('error' in pick) throw new Error(`BuyingGroup edit_commitment: ${pick.error}`);
    const problem = countProblem(pick.rec, quantity);
    if (problem) throw new Error(`BuyingGroup edit_commitment: ${problem}`);
    key = pick.rec.key;
  }
  const res = await bgFetch('/commitment/edit_commitment', token, {
    method: 'POST',
    body: editCommitmentForm(key, quantity),
  });
  const err = bgEditError(res);
  if (err) throw new Error(err);
  return res;
}

export async function getCommitments(token: string, page = 1, pageSize = 100): Promise<{ commitments: BGCommitment[]; count: number | null }> {
  const data = await bgFetch('/commitment/get_commitments', token, {
    method: 'POST',
    body: bgListForm(page, pageSize),
  });
  return parseCommitmentsResponse<BGCommitment>(data);
}
