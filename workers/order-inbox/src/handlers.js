// Pure handler logic for the order-inbox worker. Everything takes its
// dependencies (KV namespace, secrets) as arguments so it can be tested with a
// fake KV object.

export const MAX_RAW_BYTES = 24 * 1024 * 1024;
export const TTL_SECONDS = 30 * 24 * 60 * 60;
export const KEY_PREFIX = 'm:';
export const MAX_LIMIT = 100;
// Processed mail is kept this long under ARCHIVE_PREFIX, in case an import
// went wrong and the email is needed again.
export const ARCHIVE_TTL_SECONDS = 7 * 24 * 60 * 60;
export const ARCHIVE_PREFIX = 'a:';
// One small key, rewritten on every change to the inbox or archive (new mail,
// archive copy, delete). A poller that sends the value it last saw gets
// "unchanged" for one KV read instead of a KV list (lists are capped at
// 1,000/day on the free plan, reads at 100,000/day). Outside both prefixes, so
// no listing ever returns it. No TTL: it must outlive quiet periods.
export const REV_KEY = 'meta:rev';

/** The current change marker, or '' when nothing has been written yet. */
export async function readRev(env) {
  return (await env.ORDER_MAIL.get(REV_KEY, 'text')) ?? '';
}

/**
 * Record that the inbox or archive changed. Best effort: a failed write (KV
 * limits one key to one write per second) must not lose the mail, and the
 * tracker re-lists at least hourly regardless of the marker.
 */
export async function bumpRev(env, now = new Date(), uuid = () => crypto.randomUUID()) {
  try {
    await env.ORDER_MAIL.put(REV_KEY, `${now.getTime().toString(36)}-${uuid().slice(0, 8)}`);
  } catch { /* the hourly full list covers it */ }
}

/** Read a ReadableStream fully; null when it exceeds `max` bytes. */
export async function readStream(stream, max) {
  const reader = stream.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

/** Email Routing entry point. */
export async function handleEmail(message, env, now = new Date(), uuid = () => crypto.randomUUID()) {
  // The declared size is a cheap early reject; the streamed read is the real cap.
  if (typeof message.rawSize === 'number' && message.rawSize > MAX_RAW_BYTES) {
    message.setReject('message too large');
    return null;
  }
  const raw = await readStream(message.raw, MAX_RAW_BYTES);
  if (!raw) {
    message.setReject('message too large');
    return null;
  }
  const receivedAt = now.toISOString();
  const key = `${KEY_PREFIX}${receivedAt}:${uuid()}`;
  await env.ORDER_MAIL.put(key, raw, {
    expirationTtl: TTL_SECONDS,
    metadata: { to: message.to, from: message.from, size: raw.byteLength, receivedAt },
  });
  await bumpRev(env, now, uuid);
  return key;
}

/**
 * Tell the tracker that mail arrived, so it looks now instead of at its next poll. APP is an optional
 * Workers VPC binding: a private link through a Cloudflare Tunnel, so the tracker needs no public
 * address. Sends no mail content, only the hash of the pull token. Best effort: polling still finds
 * the mail when the tracker is down.
 */
export async function announce(env) {
  if (!env.APP || !env.PULL_TOKEN) return;
  const hash = hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(env.PULL_TOKEN)));
  try {
    const res = await env.APP.fetch('http://tracker/api/email/ping', { method: 'POST', headers: { authorization: `Bearer ${hash}` } });
    if (!res.ok) console.log(`ping: HTTP ${res.status}`);
  } catch (e) {
    console.log(`ping failed: ${String(e).slice(0, 120)}`);
  }
}

/** Constant-time string compare (digests both sides so length does not leak). */
export async function safeEqual(a, b) {
  const enc = new TextEncoder();
  const [da, db] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  const x = new Uint8Array(da);
  const y = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

export async function authorized(request, env) {
  const token = env.PULL_TOKEN;
  if (!token) return false;
  const header = request.headers.get('Authorization') ?? '';
  const m = /^Bearer (.+)$/.exec(header);
  if (!m) return false;
  return safeEqual(m[1], token);
}

// ---------------------------------------------------------------------------
// addy.io rule webhooks
//
// addy.io Rules (Lite and Pro) can POST each accepted email to an https URL.
// Pointing a rule at /addy/<local> stores the mail as if it had arrived at
// <local>@<orders domain>, so the tracker routes it like routed mail. The
// payload carries the original From, subject, text/html bodies and headers
// (never attachments); the tracker's parser needs nothing else.
// ---------------------------------------------------------------------------

export const ADDY_PATH = '/addy/';
// addy caps bodies and headers at 1 MiB each; leave room for JSON overhead.
export const MAX_WEBHOOK_BYTES = 4 * 1024 * 1024;
// Structural headers describe the original MIME tree, which the payload no
// longer has; the rebuilt message supplies its own.
const DROP_HEADERS = new Set([
  'content-type', 'content-transfer-encoding', 'mime-version', 'content-length',
  'content-disposition', 'content-id', 'content-description', 'bcc',
]);
// Trace and authentication headers are the receiving MX's to write. A payload copy is the sender's claim, and the
// app reads these to decide whom to believe, so none is carried into the stored message.
const DROP_PREFIXES = ['arc-', 'x-anonaddy-'];
const DROP_TRACE = new Set(['received', 'received-spf', 'authentication-results', 'dkim-signature']);
const dropped = name => DROP_HEADERS.has(name) || DROP_TRACE.has(name) || DROP_PREFIXES.some(x => name.startsWith(x));

function hex(buf) {
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

/** HMAC-SHA256 of `body` keyed by the secret string, as lowercase hex. */
export async function hmacHex(secret, body) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, typeof body === 'string' ? enc.encode(body) : body));
}

/** The orders address for a webhook path segment, or null when unknown. */
export function addyRecipient(env, local) {
  const want = String(local ?? '').toLowerCase();
  if (!/^[a-z0-9._-]+$/.test(want)) return null;
  for (const a of String(env.ADDY_RECIPIENTS ?? '').split(',')) {
    const addr = a.trim().toLowerCase();
    if (addr && addr.split('@')[0] === want) return addr;
  }
  return null;
}

function b64(s) {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin).replace(/.{1,76}/g, '$&\r\n');
}

/** One header line, unfolded, with CR/LF removed (values may be UTF-8). */
function headerLine(name, value) {
  return `${name}: ${String(value).replace(/[\r\n]+/g, ' ').trim()}`;
}

/**
 * Rebuild a MIME message from an addy payload: its original headers (minus the
 * structural ones) over a fresh text/html body.
 */
export function addyMime(p, recipient, boundary = `addy-${crypto.randomUUID()}`) {
  const lines = [];
  const seen = new Set();
  for (const h of Array.isArray(p.headers) ? p.headers : []) {
    const name = String(h?.name ?? '').toLowerCase();
    if (!/^[!-9;-~]+$/.test(name) || dropped(name)) continue;
    seen.add(name);
    lines.push(headerLine(name, h.value ?? ''));
  }
  if (!seen.has('from') && p.from) lines.push(headerLine('from', p.from));
  if (!seen.has('subject')) lines.push(headerLine('subject', p.subject ?? ''));
  if (!seen.has('message-id') && p.message_id) lines.push(headerLine('message-id', `<${p.message_id}>`));
  if (!seen.has('date') && p.received_at) lines.push(headerLine('date', new Date(p.received_at).toUTCString()));
  lines.push(headerLine('delivered-to', recipient));
  if (p.alias?.email) lines.push(headerLine('x-addy-alias', p.alias.email));
  lines.push('MIME-Version: 1.0');

  const text = typeof p.text === 'string' ? p.text : '';
  const html = typeof p.html === 'string' ? p.html : '';
  const part = (type, body) => [`Content-Type: ${type}; charset=utf-8`, 'Content-Transfer-Encoding: base64', '', b64(body)].join('\r\n');
  if (text && html) {
    lines.push(`Content-Type: multipart/alternative; boundary="${boundary}"`, '',
      `--${boundary}`, part('text/plain', text), `--${boundary}`, part('text/html', html), `--${boundary}--`, '');
  } else {
    lines.push(html && !text ? part('text/html', html) : part('text/plain', text));
  }
  return lines.join('\r\n');
}

/**
 * POST /addy/<local>: verify X-Addy-Signature, store forwarded mail. 4xx is
 * final for addy (no retry); a thrown KV error becomes a 5xx, which it retries.
 */
export async function handleAddyWebhook(request, env, now = new Date()) {
  const url = new URL(request.url);
  let local;
  try { local = decodeURIComponent(url.pathname.slice(ADDY_PATH.length)); } catch { return new Response('Not found', { status: 404 }); }
  const recipient = addyRecipient(env, local);
  if (!recipient) return new Response('Not found', { status: 404 });
  const secret = env[`ADDY_WEBHOOK_SECRET_${local.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`] || env.ADDY_WEBHOOK_SECRET;
  if (!secret) return new Response('Not configured', { status: 404 });

  const declared = Number(request.headers.get('content-length') ?? 0);
  if (declared > MAX_WEBHOOK_BYTES) return new Response('Too large', { status: 413 });
  const body = request.body ? await readStream(request.body, MAX_WEBHOOK_BYTES) : new Uint8Array();
  if (!body) return new Response('Too large', { status: 413 });

  const sig = (request.headers.get('x-addy-signature') ?? '').trim().toLowerCase();
  if (!sig || !(await safeEqual(sig, await hmacHex(secret, body)))) {
    return new Response('Bad signature', { status: 401 });
  }

  let p;
  try { p = JSON.parse(new TextDecoder().decode(body)); } catch { return new Response('Bad JSON', { status: 400 }); }
  if (!p || typeof p !== 'object') return new Response('Bad JSON', { status: 400 });
  // Only mail arriving at an alias; replies/sends from an alias are outbound.
  if (p.event !== 'alias.email.received' || p.email_type !== 'forward') return new Response(null, { status: 204 });

  // addy retries a delivery with the same payload, so key on its id and
  // received_at: a retry overwrites instead of duplicating.
  const at = new Date(p.received_at ?? '');
  const receivedAt = Number.isNaN(at.getTime()) ? now.toISOString() : at.toISOString();
  const id = /^[a-f0-9]{16,128}$/i.test(String(p.id ?? '')) ? String(p.id).toLowerCase() : crypto.randomUUID();
  const raw = new TextEncoder().encode(addyMime(p, recipient));
  const key = `${KEY_PREFIX}${receivedAt}:addy-${id}`;
  await env.ORDER_MAIL.put(key, raw, {
    expirationTtl: TTL_SECONDS,
    metadata: { to: recipient, from: typeof p.from === 'string' ? p.from : '', size: raw.byteLength, receivedAt },
  });
  await bumpRev(env, now);
  return new Response(null, { status: 204 });
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** HTTP pull API. */
export async function handleFetch(request, env) {
  // addy.io cannot send a bearer token; its webhooks are HMAC-signed instead.
  if (request.method === 'POST' && new URL(request.url).pathname.startsWith(ADDY_PATH)) {
    return handleAddyWebhook(request, env);
  }
  if (!(await authorized(request, env))) {
    return new Response('Unauthorized', { status: 401, headers: { 'www-authenticate': 'Bearer' } });
  }
  const url = new URL(request.url);

  // /messages is the inbox; /archive holds processed mail for 7 days.
  for (const [base, prefix] of [['/messages', KEY_PREFIX], ['/archive', ARCHIVE_PREFIX]]) {
    if (url.pathname === base) {
      if (request.method !== 'GET') return new Response('Not found', { status: 404 });
      const n = Number.parseInt(url.searchParams.get('limit') ?? '', 10);
      const limit = Number.isFinite(n) && n > 0 ? Math.min(n, MAX_LIMIT) : MAX_LIMIT;
      const cursor = url.searchParams.get('cursor') || undefined;
      // Read before listing: a write that lands during the list leaves the marker ahead of
      // what the caller stores, so the next poll lists again instead of missing it.
      const rev = await readRev(env);
      const seen = url.searchParams.get('rev');
      if (!cursor && seen && rev && seen === rev) return json({ unchanged: true, rev });
      const res = await env.ORDER_MAIL.list({ prefix, limit, cursor });
      const messages = res.keys.map(k => ({
        id: k.name,
        to: k.metadata?.to ?? '',
        from: k.metadata?.from ?? '',
        size: k.metadata?.size ?? 0,
        receivedAt: k.metadata?.receivedAt ?? '',
        ...(k.metadata?.processedAt ? { processedAt: k.metadata.processedAt } : {}),
      }));
      return json({ messages, cursor: res.list_complete ? null : (res.cursor ?? null), complete: Boolean(res.list_complete), rev });
    }

    if (url.pathname.startsWith(`${base}/`)) {
      let id;
      try { id = decodeURIComponent(url.pathname.slice(base.length + 1)); } catch { return new Response('Not found', { status: 404 }); }
      if (!id.startsWith(prefix)) return new Response('Not found', { status: 404 });

      if (request.method === 'GET') {
        const raw = await env.ORDER_MAIL.get(id, 'arrayBuffer');
        if (!raw) return new Response('Not found', { status: 404 });
        return new Response(raw, { status: 200, headers: { 'content-type': 'message/rfc822' } });
      }
      if (request.method === 'DELETE') {
        if (prefix === KEY_PREFIX && url.searchParams.get('purge') !== '1') await archive(env, id);
        await env.ORDER_MAIL.delete(id);
        await bumpRev(env);
        return new Response(null, { status: 204 });
      }
    }
  }
  return new Response('Not found', { status: 404 });
}

/** Copy an inbox message to the 7-day archive before it is removed from the inbox. */
export async function archive(env, id, now = new Date()) {
  const { value, metadata } = await env.ORDER_MAIL.getWithMetadata(id, 'arrayBuffer');
  if (!value) return null;
  const key = `${ARCHIVE_PREFIX}${id.slice(KEY_PREFIX.length)}`;
  await env.ORDER_MAIL.put(key, value, {
    expirationTtl: ARCHIVE_TTL_SECONDS,
    metadata: { ...(metadata ?? {}), processedAt: now.toISOString() },
  });
  return key;
}
