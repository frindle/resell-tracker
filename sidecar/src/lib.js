'use strict';

// Shared helpers for the headless sidecar: talking to the existing
// resell-tracker API (same endpoints + header auth pattern the browser
// extension already uses — see /api/import, /api/extension/commands,
// /api/api-errors), session-file paths on the shared /data volume, and
// failure-debug capture.

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR || '/data';
const TRACKER_URL = (process.env.TRACKER_URL || '').replace(/\/$/, '');
const TRACKER_USER_ID = process.env.TRACKER_USER_ID || '';
const EXTENSION_SHARED_SECRET = process.env.EXTENSION_SHARED_SECRET || '';

if (!TRACKER_URL) throw new Error('TRACKER_URL env var is required');
if (!TRACKER_USER_ID) throw new Error('TRACKER_USER_ID env var is required (which tracker user this sidecar imports orders as)');

function sessionPath(site) {
  return path.join(DATA_DIR, 'sessions', `${site}-session.json`);
}

function hasSession(site) {
  return fs.existsSync(sessionPath(site));
}

function debugPath(site, label, ext) {
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join(DATA_DIR, 'debug', `${site}-${label}-${ts}.${ext}`);
}

// Screenshot + full page HTML on failure — there's no live DevTools
// access to an unattended run, so this is the only forensic trail.
async function captureFailure(page, site, label) {
  const out = { screenshot: null, html: null };
  try {
    const shotPath = debugPath(site, label, 'png');
    await page.screenshot({ path: shotPath, fullPage: true });
    out.screenshot = shotPath;
  } catch (e) {
    console.warn(`[${site}] screenshot capture failed:`, e.message);
  }
  try {
    const htmlPath = debugPath(site, label, 'html');
    const html = await page.content();
    await fsp.writeFile(htmlPath, html);
    out.html = htmlPath;
  } catch (e) {
    console.warn(`[${site}] html capture failed:`, e.message);
  }
  try { pruneDebugDir(); } catch (_) {}
  return out;
}

function authHeaders(extra) {
  const headers = { 'X-Extension-User-Id': TRACKER_USER_ID, 'Content-Type': 'application/json', ...extra };
  if (EXTENSION_SHARED_SECRET) headers['X-Extension-Secret'] = EXTENSION_SHARED_SECRET;
  return headers;
}

async function fetchJson(url, opts = {}) {
  const res = await fetch(`${TRACKER_URL}${url}`, opts);
  const text = await res.text();
  let body;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  if (!res.ok) {
    const err = new Error(`${opts.method || 'GET'} ${url} → HTTP ${res.status}: ${typeof body === 'string' ? body : JSON.stringify(body)}`);
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return body;
}

async function getSettings() {
  return fetchJson('/api/settings', { headers: authHeaders() });
}

async function setSettings(obj) {
  return fetchJson('/api/settings', { method: 'POST', headers: authHeaders(), body: JSON.stringify(obj) });
}

// The newest Walmart sign-in code the app's inbox received at or after `sinceMs`
// (app/api/extension/walmart-code). { code: null } when none has arrived yet.
async function fetchWalmartCode(sinceMs) {
  return fetchJson(`/api/extension/walmart-code?since=${encodeURIComponent(String(sinceMs))}`, { headers: authHeaders() });
}

// A store's account email derived from that store's own mail (app/api/extension/site-email).
// site: walmart | costco | amazon; the app answers 400 for anything else.
async function fetchSiteEmail(site) {
  return fetchJson(`/api/extension/site-email?site=${encodeURIComponent(String(site))}`, { headers: authHeaders() });
}

async function fetchCommands() {
  return fetchJson('/api/extension/commands', { headers: authHeaders({ 'X-Extension-Browser': 'sidecar' }) });
}

async function patchCommand(id, status, result) {
  // X-Extension-Browser was sent on the GET poll (fetchCommands, for the
  // target-browser filter) but never on this PATCH -- meaning nothing ever
  // recorded whether a given command actually ran via the sidecar or the
  // real browser extension. The extension itself already sends this same
  // header on its own PATCH calls; the sidecar was the one gap.
  return fetchJson(`/api/extension/commands/${id}`, { method: 'PATCH', headers: authHeaders({ 'X-Extension-Browser': 'sidecar' }), body: JSON.stringify({ status, result }) });
}

async function pushOrders(orders) {
  return fetchJson('/api/import', { method: 'POST', headers: authHeaders(), body: JSON.stringify(orders) });
}

// Same sink the extension's costco.ts used (PUSH_COSTCO_RECEIPTS ->
// POST /api/costco/receipts). The route accepts both a bare array and
// { receipts }; send the object form, which is the newer shape.
async function pushCostcoReceipts(receipts) {
  return fetchJson('/api/costco/receipts', {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ receipts }),
  });
}

// Same sink the extension's CBM_SCRAPE_DONE handler posted to. Payload is
// a bare array of { merchant, rates: [{ portal, rate, category }] }.
async function pushPortalRates(entries) {
  return fetchJson('/api/portal-rates/bulk', {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify(entries),
  });
}

// Merchant list for SCRAPE_CBM when the command carries no payload —
// identical fallback to the extension's runScrapeCbm().
async function fetchBfmrVendors() {
  const data = await fetchJson('/api/bfmr/vendors', { headers: authHeaders() });
  return Array.isArray(data) ? data : [];
}

// exceptCancelled: leave cancelled orders out (cancelOrder locks them, but the
// per-order read still fills their item, card and address).
async function fetchLockedOrderNumbers(platform, { exceptCancelled = false } = {}) {
  try {
    const data = await fetchJson(`/api/orders/locked-order-numbers?platform=${platform}${exceptCancelled ? '&exceptCancelled=1' : ''}`, { headers: authHeaders() });
    return new Set(data.orderNumbers || []);
  } catch (e) {
    console.warn(`[lib] locked-order-numbers fetch failed, proceeding without skip:`, e.message);
    return new Set();
  }
}

// Same sink the browser extension's API-spy uses for non-2xx responses —
// this also fires the existing Pushover-on-failure path server-side
// (lib/apiErrorLog.ts), so session-expired / scrape-failure alerts reuse
// the tracker's existing notification wiring, no new alerting code here.
async function logApiError({ group, endpoint, method, status, body, context }) {
  try {
    await fetchJson('/api/api-errors', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ group, endpoint, method, status, body, context }),
    });
  } catch (e) {
    console.error('[lib] logApiError itself failed:', e.message);
  }
}

const { chromium } = require('playwright-core');

// Always headed (headless:false) against the container's Xvfb display —
// see Dockerfile/entrypoint.sh comments for why. Used both for the
// interactive one-time login and the unattended poll-loop runs.
async function launchBrowser() {
  return chromium.launch({
    headless: false,
    executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome-stable',
    ignoreDefaultArgs: ['--enable-automation'],
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-blink-features=AutomationControlled',
      '--window-size=1280,900',
    ],
  });
}

async function newContextForSite(browser, site, { requireSession = true } = {}) {
  const statePath = sessionPath(site);
  if (requireSession && !fs.existsSync(statePath)) {
    throw new SessionExpiredError(site);
  }
  
  // Ensure the data directory exists before creating context
  try {
    await fsp.mkdir(path.dirname(statePath), { recursive: true });
  } catch (e) {
    console.warn(`[lib] failed to create session dir for ${site}:`, e.message);
  }
  
  return browser.newContext({
    storageState: fs.existsSync(statePath) ? statePath : undefined,
    viewport: { width: 1280, height: 900 },
  });
}

class SessionExpiredError extends Error {
  constructor(site) {
    super(`${site} session expired or not logged in`);
    this.name = 'SessionExpiredError';
    this.site = site;
  }
}

const SIDECAR_SHARED_SECRET = process.env.SIDECAR_SHARED_SECRET || '';

// Fetches the current set of user-configured VNC passwords and rewrites
// x11vnc's -passwdfile in place. x11vnc re-reads that file on each new
// connection attempt ONLY because entrypoint.sh launches it with
// `-passwdfile read:/tmp/.vnc/passwd` (the "read:" prefix, not cosmetic --
// per x11vnc's source, a plain -passwdfile is read once at startup and
// never again, silently authenticating forever against whatever was
// there at boot). So no restart/signal is needed for a change here to
// take effect -- called both by the boot-time entrypoint.sh retry loop
// and by refreshVncPasswordFile's own HTTP listener (pushed to
// immediately on save from the main app, see app/api/settings/route.ts)
// rather than relying on a slow poll interval alone.
//
// -passwdfile takes PLAIN TEXT passwords, one per line (first line =
// full-access, see x11vnc's own FAQ) -- it is NOT the same format as
// -storepasswd's obfuscated output, which is for the separate -rfbauth
// option. Piping -storepasswd's output into -passwdfile (the previous
// approach here) silently fails auth for every password regardless of
// length -- confirmed independently the same night on a second x11vnc
// deployment (ev-dashboard Pi / IPMIView) via a raw RFB client showing
// storepasswd-generated files failing server-side while the identical
// plaintext password succeeded. No obfuscation step needed at all.
async function refreshVncPasswordFile() {
  if (!SIDECAR_SHARED_SECRET) return { ok: false, reason: 'SIDECAR_SHARED_SECRET not set' };
  const res = await fetch(`${TRACKER_URL}/api/sidecar/vnc-passwords`, {
    headers: { 'X-Sidecar-Secret': SIDECAR_SHARED_SECRET },
  });
  if (!res.ok) return { ok: false, reason: `fetch failed: HTTP ${res.status}` };
  const { passwords } = await res.json();
  const fallback = process.env.VNC_PASSWORD;
  const all = (passwords && passwords.length > 0) ? passwords : (fallback ? [fallback] : []);
  if (all.length === 0) return { ok: false, reason: 'no passwords configured and no VNC_PASSWORD fallback' };

  fs.writeFileSync('/tmp/.vnc/passwd', all.join('\n') + '\n');
  return { ok: true, count: all.length };
}

const crypto = require('crypto');

// Login-diagnostics helpers: record console/network events from a page,
// sanitise sensitive data, save summaries for debugging failed logins.

/** Sanitize a string by redacting Bearer tokens and long base64-like sequences */
function sanitize(text) {
  if (typeof text !== 'string') return String(text);
  let result = text.replace(/Bearer\s+\S+/g, 'Bearer [redacted]');
  result = result.replace(/[A-Za-z0-9_\-+/=]{24,}/g, '[redacted]');
  return result;
}

/** Build a safe URL: origin + pathname only (no query, hash, credentials) */
function safeUrl(u) {
  try {
    const parsed = new URL(u);
    const cleanPath = parsed.pathname || '/';
    return parsed.origin + cleanPath;
  } catch (_) {
    return '[unparsable]';
  }
}

/**
 * createPageDiagnostics(page, site, {max=50}) -> object with summary() method.
 * Registers listeners on `page` via page.on to capture console errors/warnings,
 * pageerrors, request failures, HTTP error responses, and frame navigations.
 */
function createPageDiagnostics(page, site, options) {
  const max = (options && typeof options.max === 'number') ? options.max : 50;

  const counts = { console: 0, pageerror: 0, requestfailed: 0, http_error: 0, nav: 0 };
  const entries = [];

  function pushEntry(entry) {
    counts[entry.kind]++;
    if (entries.length < max) {
      entries.push(entry);
    }
    logEntry(entry.kind, entry);
  }

  function handleConsole(msg, pushEntryFn) {
    try {
      const type = msg.type();
      if (type === 'error' || type === 'warning') {
        let text = sanitize(String(msg.text()));
        if (text.length > 200) text = text.substring(0, 200);
        const entry = { kind: 'console', type, text };
        pushEntryFn(entry);
      }
    } catch (_) {}
  }

  function handlePageError(err, pushEntryFn) {
    try {
      let message = String((err && err.message) || '');
      const sanitized = sanitize(message).substring(0, 200);
      const entry = { kind: 'pageerror', text: sanitized };
      pushEntryFn(entry);
    } catch (_) {}
  }

  function handleRequestFailed(reqObj, pushEntryFn) {
    try {
      const entry = {
        kind: 'requestfailed',
        method: String((reqObj && reqObj.method ? reqObj.method() : '')),
        url: safeUrl(reqObj.url()),
        error: (reqObj.failure && typeof reqObj.failure === 'function') ? (reqObj.failure()?.errorText || '') : '',
      };
      pushEntryFn(entry);
    } catch (_) {}
  }

  function handleResponse(respObj, pushEntryFn) {
    try {
      const status = respObj.status();
      if (status >= 400) {
        const entry = {
          kind: 'http_error',
          status,
          method: String((respObj.request && typeof respObj.request === 'function') ? (respObj.request().method() || '') : ''),
          url: safeUrl(respObj.url()),
        };
        pushEntryFn(entry);
      }
    } catch (_) {}
  }

  function handleFrameNavigated(frame, pushEntryFn) {
    try {
      const pf = typeof frame.parentFrame === 'function' ? frame.parentFrame() : undefined;
      if (pf !== null) return;
      try { pushEntryFn({ kind: 'nav', url: safeUrl(String((typeof frame.url === 'function') ? frame.url() : '')) }); } catch (_) {}
    } catch (_) {}
  }

  function logEntry(kind, data) {
    let msg;
    switch (kind) {
      case 'console':
        msg = `[${site}/page:console] ${data.text}`;
        break;
      case 'pageerror':
        msg = `[${site}/page:pageerror] ${data.text}`;
        break;
      case 'requestfailed': {
        const safeUrlStr = typeof data.url === 'string' ? safeUrl(data.url || '') : '[unparsable]';
        msg = `[${site}/page:requestfailed] ${safeUrlStr}`;
        if (data.error && String(data.error).trim() !== '') {
          const errText = typeof data.error === 'string' ? sanitize(String(data.error)) : '';
          msg += ` ${errText}`;
        } else {
          break;
        }
      }
        break;
      case 'http_error': {
        const status = data.status || '';
        const rMethod = String(data.method || '');
        const rUrl = safeUrl(String((typeof data.url === 'string') ? data.url : ''));
        msg = `[${site}/page:response] ${status} ${rMethod} ${rUrl}`;
      }
        break;
      case 'nav': {
        const navUrl = typeof data === 'string' ? safeUrl(data || '') : ((data && data.url) ? safeUrl(String(data.url)) : '[unparsable]');
        msg = `[${site}/page:nav] ${navUrl}`;
      }
        break;
      default:
        return;
    }
    console.log(msg);
  }

  try { page.on('console', (msg) => handleConsole(msg, pushEntry)); } catch (_) {}
  try { page.on('pageerror', (err) => handlePageError(err, pushEntry)); } catch (_) {}
  try { page.on('requestfailed', (reqObj) => handleRequestFailed(reqObj, pushEntry)); } catch (_) {}
  try { page.on('response', (respObj) => handleResponse(respObj, pushEntry)); } catch (_) {}
  try { page.on('framenavigated', (frame) => handleFrameNavigated(frame, pushEntry)); } catch (_) {}

  return Object.freeze({
    summary() {
      let pageUrl;
      try { pageUrl = safeUrl(String((typeof page.url === 'function') ? page.url() : '')); } catch (_) { pageUrl = ''; }
      return Object.freeze({
        site, url: pageUrl || '', counts: Object.assign({}, counts), entries: Array.prototype.slice.call(entries) });
    },
  });
}

/**
 * saveDiagnostics(page, site, label, diag): async. Saves screenshot + HTML via captureFailure,
 * writes the diagnostics summary to DATA_DIR/debug as JSON. Returns {screenshot, html, diag}.
 */
async function saveDiagnostics(page, site, label, diag) {
  let shot = null;
  try {
    await fsp.mkdir(path.join(DATA_DIR, 'debug'), { recursive: true });

    shot = captureFailure ? await captureFailure(page, site, label).catch(() => ({ screenshot: null, html: null })) : { screenshot: null, html: null };
    
    const diagJson = JSON.stringify(
      (typeof diag === 'object' && typeof diag.summary === 'function') ? diag.summary() : {}, null, 2);

    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const diagFilePath = path.join(DATA_DIR, 'debug', `${site}-${label}-${ts}.diag.json`);

    await fsp.writeFile(diagFilePath, diagJson);

    return Object.assign({}, shot, { diag: diagFilePath });
  } catch (e) {
    console.warn(`[saveDiagnostics] failed for ${site}/${label}:`, e.message);
    try {
      await fsp.mkdir(path.join(DATA_DIR, 'debug'), { recursive: true });
    } catch (_) {}
    return Object.assign({}, shot || {}, { diag: null });
  }
}

function browserLockPath() {
  return path.join(DATA_DIR, 'browser.lock');
}

class BrowserBusyError extends Error {
  constructor(holder) {
    super(`${holder.kind} in progress (${holder.site})`);
    this.name = 'BrowserBusyError';
    this.holder = holder;
  }
}

function isPidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) {
    return e.code !== 'ESRCH'; // EPERM = alive, ESRCH = dead
  }
}

async function acquireBrowserLock(kind, { site, waitMs = 0, pollMs = 250, staleMs = 45 * 60 * 1000, heartbeatMs = 15000, heartbeatStaleMs = 90000 } = {}) {
  const lockFile = browserLockPath();
  const token = crypto.randomBytes(16).toString('hex');
  const startedAt = Date.now();
  let intervalId = null;

  const ensureDir = async () => {
    try { await fsp.mkdir(DATA_DIR, { recursive: true }); } catch {}
  };

  const writeLock = async (holder) => {
    await ensureDir();
    const data = JSON.stringify({ pid: process.pid, kind: holder.kind, site: holder.site, startedAt: startedAt, token });
    fs.writeFileSync(lockFile, data, { flag: 'wx' });
  };

  const readHolder = () => {
    const raw = fs.readFileSync(lockFile, 'utf8');
    return JSON.parse(raw);
  };

  const isStale = (holder) => {
    if (!holder || typeof holder !== 'object') return true;
    if (!isPidAlive(holder.pid)) return true;
    // No absolute startedAt cutoff: a long run (many pages, captcha waits) is
    // alive as long as its heartbeat keeps the file's mtime fresh.
    try {
      const stats = fs.statSync(lockFile);
      if (Date.now() - stats.mtimeMs > heartbeatStaleMs) return true;
    } catch {}
    return false;
  };

  // Reads the lock once. null = free; { stale, raw } = takeable; { holder } = busy.
  const inspect = () => {
    let raw;
    try { raw = fs.readFileSync(lockFile, 'utf8'); } catch { return null; }
    let holder = null;
    try { holder = JSON.parse(raw); } catch {}
    if (holder && typeof holder === 'object') {
      return isStale(holder) ? { stale: true, raw } : { holder };
    }
    // Unparsable: a writer may be mid-write, so it is stale only once old.
    try {
      if (Date.now() - fs.statSync(lockFile).mtimeMs > staleMs) return { stale: true, raw };
    } catch {}
    return { holder: { kind: 'unknown', site: 'unknown' } };
  };

  // rename() is atomic, so of several contenders only one moves a given file
  // away. If what we moved is not the stale content we judged (a live holder
  // wrote a fresh lock in between), put it back instead of destroying it.
  const takeOverStale = (staleRaw) => {
    const moved = `${lockFile}.stale-${token}`;
    try { fs.renameSync(lockFile, moved); } catch { return; }
    try {
      let movedRaw = null;
      try { movedRaw = fs.readFileSync(moved, 'utf8'); } catch {}
      if (movedRaw !== staleRaw) {
        try { fs.linkSync(moved, lockFile); } catch {}
      }
    } finally {
      try { fs.unlinkSync(moved); } catch {}
    }
  };

  const startHeartbeat = () => {
    intervalId = setInterval(() => {
      try {
        const raw = fs.readFileSync(lockFile, 'utf8');
        const data = JSON.parse(raw);
        if (data.token === token) {
          fs.utimesSync(lockFile, new Date(), new Date());
        }
      } catch {}
    }, heartbeatMs);
    intervalId.unref();
  };

  const release = async () => {
    try {
      if (intervalId) { clearInterval(intervalId); intervalId = null; }
      const raw = fs.readFileSync(lockFile, 'utf8');
      const data = JSON.parse(raw);
      if (data.token === token) fs.unlinkSync(lockFile);
    } catch {}
  };

  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      await writeLock({ kind, site });
      startHeartbeat();
      return release;
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
    }
    const current = inspect();
    if (!current) continue; // vanished between the write and the read: retry
    if (current.stale) { takeOverStale(current.raw); continue; }
    if (Date.now() >= deadline) throw new BrowserBusyError(current.holder);
    await new Promise(r => setTimeout(r, pollMs));
  }
}

// MGCP capture endpoints (app/api/extension/mgcp/route.ts). Links returned here
// are secrets: callers must never log them.
async function fetchMgcpLinks(orderId) {
  return fetchJson(`/api/extension/mgcp?orderId=${encodeURIComponent(orderId)}`, { headers: authHeaders() });
}

async function saveMgcpCapture(orderId, c) {
  const form = new FormData();
  form.set('orderId', String(orderId));
  form.set('linkId', String(c.linkId));
  form.set('merchant', c.merchant);
  form.set('value', String(c.value));
  form.set('cardNumber', c.cardNumber);
  if (c.pin) form.set('pin', c.pin);
  if (c.pdf) form.set('pdf', new Blob([c.pdf], { type: 'application/pdf' }), 'mgcp-card.pdf');
  if (c.barcode) form.set('barcode', new Blob([c.barcode], { type: 'image/png' }), 'mgcp-barcode.png');
  const headers = authHeaders();
  delete headers['Content-Type']; // let fetch set the multipart boundary
  return fetchJson('/api/extension/mgcp', { method: 'POST', headers, body: form });
}

async function setMgcpLinkStatus(orderId, linkId, status) {
  return fetchJson('/api/extension/mgcp', { method: 'PATCH', headers: authHeaders(), body: JSON.stringify({ orderId, linkId, status }) });
}

// Bot check on a card page: queue the same SCRAPE_MGCP for the Chrome extension
// (the server drops it if one is already pending for this order).
async function queueMgcpForExtension(orderId) {
  return fetchJson('/api/extension/commands', { method: 'POST', headers: authHeaders(), body: JSON.stringify({ type: 'SCRAPE_MGCP', targetBrowser: 'chrome', payload: { orderId } }) });
}

// eGift scrape input (app/api/extension/egift/route.ts): { link, email }. Both
// are secrets/personal data: callers must never log them.
async function fetchEgiftInput(orderId) {
  return fetchJson(`/api/extension/egift?orderId=${encodeURIComponent(orderId)}`, { headers: authHeaders() });
}

module.exports = {
  fetchEgiftInput,
  fetchMgcpLinks, saveMgcpCapture, setMgcpLinkStatus, queueMgcpForExtension,
  DATA_DIR, TRACKER_URL, TRACKER_USER_ID,
  sessionPath, hasSession, captureFailure,
  getSettings, setSettings, fetchWalmartCode, fetchSiteEmail, fetchCommands, patchCommand, pushOrders,
  pushCostcoReceipts, pushPortalRates, fetchBfmrVendors,
  fetchLockedOrderNumbers,
  logApiError, SessionExpiredError,
  launchBrowser, newContextForSite, refreshVncPasswordFile,
  createPageDiagnostics, saveDiagnostics,
  browserLockPath, BrowserBusyError, acquireBrowserLock,
};

function pruneDebugDir(now) {
  if (now === undefined) now = Date.now();
  const dir = path.join(DATA_DIR, 'debug');
  const raw = process.env.DEBUG_RETENTION_DAYS;
  let retentionDays = 7;
  if (raw !== undefined && raw !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) retentionDays = n;
  }
  let count = 0;
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const dirent of entries) {
      if (dirent.isFile()) {
        const filePath = path.join(dir, dirent.name);
        try {
          const st = fs.statSync(filePath);
          if (st.mtimeMs < now - retentionDays * 86400000) {
            fs.unlinkSync(filePath);
            count++;
          }
        } catch (_) {}
      }
    }
  } catch (_) {}
  return count;
}

Object.assign(module.exports, { pruneDebugDir });
try { pruneDebugDir(); } catch (_) {}
