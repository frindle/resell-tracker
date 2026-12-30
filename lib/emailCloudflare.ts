import { parseRawOrderEmail, type ParsedEmailOrder, type UnparsedGroupMail } from './emailMessage.ts';

// Cloudflare Email Routing source: the order-inbox worker (workers/order-inbox)
// stores raw mail in KV and serves it over an authenticated HTTP API.

export type CloudflareCreds = { url: string; token: string };
type FetchFn = typeof fetch;
/** The worker's live inbox, or its 7-day archive of processed mail. */
export type InboxArea = '/messages' | '/archive';

export type ListedMessage = { id: string; to: string; from: string; size: number; receivedAt: string };
type ListPage = { messages?: ListedMessage[]; cursor?: string | null; complete?: boolean; unchanged?: boolean; rev?: string };

const MAX_PAGES = 50; // 5000 messages at 100 per page

// Cloudflare KV's free plan allows 1,000 lists a day, and the worker is polled every few minutes by
// several callers. The worker stamps each listing with a change marker (`rev`) and answers "unchanged"
// (one cheap KV read) when a caller sends the marker it last saw. The last full listing is kept per
// worker and area; it is trusted for an hour at most, since mail that expires from KV changes no
// marker. A worker without the marker never sends `rev`, so nothing is cached and every call lists.
const REV_MAX_AGE_MS = 60 * 60 * 1000;
const listCache = new Map<string, { rev: string; at: number; messages: ListedMessage[] }>();
// Right after new mail both the marker and the list can still be the old ones for a minute (KV is
// eventually consistent). A new marker kept with an old list would hide the mail for an hour, so
// after a ping nothing is kept for two minutes and the next calls list in full.
const PING_SETTLE_MS = 2 * 60 * 1000;
let settleUntil = 0;

/** New mail was announced: the next listing is a full one. */
export function forgetListings(): void {
  listCache.clear();
  settleUntil = Date.now() + PING_SETTLE_MS;
}

function endpoint(creds: CloudflareCreds, path: string): string {
  return creds.url.replace(/\/+$/, '') + path;
}

function headers(creds: CloudflareCreds): HeadersInit {
  return { Authorization: `Bearer ${creds.token}` };
}

async function listPage(creds: CloudflareCreds, fetchFn: FetchFn, cursor: string | null, limit: number, area: InboxArea = '/messages', rev?: string): Promise<ListPage> {
  const qs = new URLSearchParams({ limit: String(limit) });
  if (cursor) qs.set('cursor', cursor);
  if (rev && !cursor) qs.set('rev', rev);
  const res = await fetchFn(endpoint(creds, `${area}?${qs}`), { headers: headers(creds) });
  if (!res.ok) throw new Error(`Cloudflare inbox list failed: HTTP ${res.status}`);
  return (await res.json()) as ListPage;
}

/** Throws when the worker URL or pull token is wrong. */
export async function testCloudflare(creds: CloudflareCreds, fetchFn: FetchFn = fetch): Promise<void> {
  await listPage(creds, fetchFn, null, 1);
}

/**
 * Parsed messages by id. A message stays in the inbox until it is imported or
 * deleted, so a caller that polls passes the same cache each time and every
 * message is downloaded and parsed once. Null marks a message that is not an
 * order email. Ids no longer in the inbox are dropped from it.
 */
export type ParsedCache = Map<string, ParsedEmailOrder | null>;

/** Every message in the inbox (metadata only), following the worker's cursor. Unchanged since the last call: no KV list. */
export async function listCloudflareMessages(creds: CloudflareCreds, fetchFn: FetchFn = fetch, area: InboxArea = '/messages'): Promise<ListedMessage[]> {
  const cacheKey = `${endpoint(creds, '')}|${area}`;
  const cached = listCache.get(cacheKey);
  const fresh = cached && Date.now() - cached.at < REV_MAX_AGE_MS ? cached : undefined;
  const all: ListedMessage[] = [];
  let cursor: string | null = null;
  let rev: string | undefined;
  for (let i = 0; i < MAX_PAGES; i++) {
    const page: ListPage = await listPage(creds, fetchFn, cursor, 100, area, i === 0 ? fresh?.rev : undefined);
    if (i === 0) {
      if (page.unchanged && fresh) return [...fresh.messages];
      rev = typeof page.rev === 'string' && page.rev ? page.rev : undefined;
    }
    all.push(...(page.messages ?? []));
    if (page.complete || !page.cursor) break;
    cursor = page.cursor;
  }
  if (rev && Date.now() >= settleUntil) listCache.set(cacheKey, { rev, at: Date.now(), messages: all });
  else listCache.delete(cacheKey);
  return [...all];
}

/** One message's raw MIME, or null when it is gone or unreadable. */
export async function fetchCloudflareRaw(creds: CloudflareCreds, id: string, fetchFn: FetchFn = fetch, area: InboxArea = '/messages'): Promise<Buffer | null> {
  const res = await fetchFn(endpoint(creds, `${area}/${encodeURIComponent(id)}`), { headers: headers(creds) });
  if (!res.ok) return null;
  return Buffer.from(await res.arrayBuffer());
}

/**
 * Like fetchCloudflareRaw, but a failed response is told apart: null only for 404 (the message is gone); any other
 * failure throws an error with the HTTP status, so a caller can tell a busy worker (429, 5xx) from a missing mail.
 */
export async function fetchCloudflareRawChecked(creds: CloudflareCreds, id: string, fetchFn: FetchFn = fetch, area: InboxArea = '/messages'): Promise<Buffer | null> {
  const res = await fetchFn(endpoint(creds, `${area}/${encodeURIComponent(id)}`), { headers: headers(creds) });
  if (res.status === 404) return null;
  if (!res.ok) throw Object.assign(new Error(`Cloudflare inbox fetch failed: HTTP ${res.status}`), { status: res.status });
  return Buffer.from(await res.arrayBuffer());
}

export async function fetchCloudflareOrderEmails(
  creds: CloudflareCreds,
  since?: Date,
  opts: { limit?: number; fetchFn?: FetchFn; cache?: ParsedCache; bgReceipts?: boolean; noise?: boolean; area?: InboxArea; onUnparsed?: (id: string, m: UnparsedGroupMail) => void } = {},
): Promise<ParsedEmailOrder[]> {
  const fetchFn = opts.fetchFn ?? fetch;
  const area = opts.area ?? '/messages';
  const all = await listCloudflareMessages(creds, fetchFn, area);

  const sinceMs = since ? since.getTime() : -Infinity;
  const inWindow = all
    .filter(m => !m.receivedAt || new Date(m.receivedAt).getTime() >= sinceMs)
    .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
  // Newest `limit` messages (200 unless a caller says otherwise). Infinity keeps all of them: the auto-import
  // must see every message left in the inbox, or old held mail pushes newer mail out of its sight.
  const cap = opts.limit ?? 200;
  const wanted = Number.isFinite(cap) ? inWindow.slice(-cap) : inWindow;

  const cache = opts.cache;
  if (cache) {
    const listed = new Set(all.map(m => m.id));
    for (const id of cache.keys()) if (!listed.has(id)) cache.delete(id);
  }

  const results: ParsedEmailOrder[] = [];
  const queue: ListedMessage[] = [];
  for (const m of wanted) {
    if (cache?.has(m.id)) {
      const row = cache.get(m.id);
      if (row) results.push(row);
    } else {
      queue.push(m);
    }
  }
  const worker = async () => {
    for (let m = queue.shift(); m; m = queue.shift()) {
      try {
        const raw = await fetchCloudflareRaw(creds, m.id, fetchFn, area);
        if (!raw) continue;
        const mid = m.id;
        const report = opts.onUnparsed;
        const onUnparsed = report ? (u: UnparsedGroupMail) => report(mid, u) : undefined;
        const row = await parseRawOrderEmail(raw, m.id, { shared: true, envelopeTo: m.to, bgReceipts: opts.bgReceipts, noise: opts.noise, onUnparsed });
        cache?.set(m.id, row);
        if (row) results.push(row);
      } catch {
        // skip malformed or unreachable messages
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(5, queue.length) }, worker));

  return results.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
}

/** Deleting moves a message to the 7-day archive; `purge` removes it for good (mail holding a code nobody wants stored). */
export async function deleteCloudflareMessages(creds: CloudflareCreds, ids: string[], fetchFn: FetchFn = fetch, opts: { purge?: boolean } = {}): Promise<void> {
  for (const id of ids) {
    const res = await fetchFn(endpoint(creds, `/messages/${encodeURIComponent(id)}${opts.purge ? '?purge=1' : ''}`), { method: 'DELETE', headers: headers(creds) });
    if (!res.ok && res.status !== 404) throw new Error(`Cloudflare inbox delete failed: HTTP ${res.status}`);
  }
}
