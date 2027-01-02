// Every failure the tracker or its browser extension records, as a safe report to the home lab queue
// (lib/escalation.ts has the report format, the shapes and the POST; this file decides WHAT is reported).
//
// A failure is turned into: a component (a fixed name, lib/escalationPointers.ts says which repo and files fix it),
// an error class, a signal, a code (a fixed string, or a shape of the text) and, when there is one, a sample: a
// page diagnostic the extension already shaped, or the shape of the text that failed. Same privacy rule as
// UnparsedTally: a word is kept only when it is in FAILURE_VOCAB, a digit never survives, hosts are kept only for
// Amazon, AWS and the carriers, everything else is a placeholder. The queue scans each report again.
//
// Classes: selector / parse / schema / logic are code a program can fix (they become one issue per fingerprint once
// seen often enough). auth / captcha / rate-limit / account / money / policy need a person: the queue notifies, it
// never files an issue. Transient trouble (a tab closed, a run already going, the database down) is not reported.
import {
  FIXTURE_LEGEND, MAX_FIELD_CHARS, VOCAB, fingerprint, kindOf, postEscalation, escalationEnv,
  type EscalationClass, type EscalationEnv, type EscalationReport, type CodePointer,
} from './escalation.ts';
import { COMPONENTS, pointerFor, repoFor } from './escalationPointers.ts';

/** Words the failure shapes may keep: the notice words plus common error and page words. Lowercase letters only. */
export const FAILURE_VOCAB: ReadonlySet<string> = new Set([...VOCAB, ...`
add additional alert allowed answer answered argument arguments attempt attempted attribute authorization automation
back bad block blocked body bot browser button buttons bytes cancelled captcha cart cell chrome class clear click
code codes column commitment commitments connection constraint content continue cookie could count create
credit css data database delete delivery destination dispatch document download drop dropoff duplicate element
elements empty end ended enter error errors exception exist exists expected extension fedex fetch field fields file
find first foreign form format found function gift go gp great header heading headings home host hosts http https
id identifier illegal image images in info input internal json key keys lang last left length line links list loading
locate lookup matched mismatch missing mobile modal name network next nothing null object option options orders
overflow page pages parse parsed parsing password path pdf permission position print production property qr range
read reading ready record refused reject rejected relation render request reset resource response result results
retry returns route row rows rule run save saved scan search section select selected selector server session set
settings shipped sign signed signin socket something sorry source status step steps string submit success table tag
target timed timeout title token tracker type typeerror ups usps undefined unexpected unique unknown url used user
value values view viewed visible wait waiting warning web welcome which while window words write wrong xml yes
`.split(/\s+/).filter(Boolean)]);

const PLACEHOLDER_RE = /^<(?:w|n|money|date|url|email|id|host)>\+?$/;
const PASS_PLACEHOLDER: Record<string, string> = { '<id>': '<w>', '<host>': '<w>' };
const SPLIT_RE = /[{}[\]",;=()]+/g;

/** A line as a shape under the failure vocabulary. Placeholders a sender already wrote pass through; a run of one placeholder is written once with "+". */
export function shapeFailureLine(line: string, maxTokens = 24): string {
  const out: string[] = [];
  for (const token of String(line ?? '').replace(SPLIT_RE, ' ').split(/\s+/)) {
    let k: string;
    if (PLACEHOLDER_RE.test(token)) k = PASS_PLACEHOLDER[token.replace(/\+$/, '')] ?? token.replace(/\+$/, '');
    else k = kindOf(token, FAILURE_VOCAB);
    if (!k) continue;
    const last = out[out.length - 1];
    if (k.startsWith('<') && last && (last === k || last === `${k}+`)) out[out.length - 1] = `${k}+`;
    else out.push(k);
    if (out.length >= maxTokens) break;
  }
  return out.join(' ');
}

export function shapeFailureText(text: string, maxLines = 20): string {
  const lines: string[] = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const s = shapeFailureLine(raw);
    if (!s) continue;
    lines.push(s);
    if (lines.length >= maxLines) break;
  }
  return lines.join('\n');
}

// ---- the page diagnostic the extension sends with a failed run ----

const KEEP_HOST_RE = /(?:^|\.)(?:amazon\.com|amazonaws\.com|media-amazon\.com|ssl-images-amazon\.com|fedex\.com|ups\.com|usps\.com)$/;
const IMG_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'pdf', 'html']);

/** A host as it may leave: Amazon, AWS and carrier hosts verbatim (digits zeroed), anything else a placeholder. */
export function shapeHost(host: unknown): string {
  const h = String(host ?? '').toLowerCase();
  return /^[a-z0-9.-]{3,100}$/.test(h) && KEEP_HOST_RE.test(h) ? h.replace(/\d/g, '0') : '<host>';
}

/** A path with every segment that is not a plain known word replaced by <id>; the query and fragment are dropped. */
export function shapePath(path: unknown): string {
  const p = String(path ?? '').split(/[?#]/)[0];
  const segs = p.split('/').filter(Boolean).slice(0, 8).map(seg => {
    const m = /^([a-z][a-z-]{0,23})(?:\.([a-z]{2,4}))?$/.exec(seg.toLowerCase());
    if (!m) return '<id>';
    const words = m[1].split('-');
    if (!words.every(w => FAILURE_VOCAB.has(w) || PATH_WORDS.has(w))) return '<id>';
    return m[2] && IMG_EXT.has(m[2]) ? `${m[1]}.${m[2]}` : m[2] ? `${m[1]}.<w>` : m[1];
  });
  return '/' + segs.join('/');
}
const PATH_WORDS = new Set(`
account accounts address api asin bag buy cart checkout css css details dp gp history label labels order orders
progress receipt returns return rma shipment track tracking your yourorders ship status help ref handler widgets
images captcha ap signin product products print pdf qr media store stores
`.split(/\s+/).filter(Boolean));

const cap = (s: string, n = MAX_FIELD_CHARS) => s.slice(0, n);
const listOf = (v: unknown, n = 12): string[] => (Array.isArray(v) ? v : []).slice(0, n).map(x => shapeFailureLine(String(x ?? ''), 16)).filter(Boolean);

/** The diag the extension sent, written again from scratch under this repo's own rules. Unknown shapes give "". */
export function renderDiag(diag: unknown): string {
  if (!diag || typeof diag !== 'object') return '';
  const d = diag as Record<string, unknown>;
  const lines: string[] = [];
  if (typeof d.path === 'string') lines.push(`page path: ${shapePath(d.path)}`);
  if (typeof d.title === 'string') lines.push(`page title: ${shapeFailureLine(d.title)}`);
  for (const [key, label] of [['headings', 'headings'], ['buttons', 'buttons'], ['links', 'links'], ['labels', 'labels']] as const) {
    const items = listOf(d[key]);
    if (items.length) lines.push(`${label}:`, ...items.map(i => `  - ${i}`));
  }
  const imgs = (Array.isArray(d.images) ? d.images : []).slice(0, 10) as Record<string, unknown>[];
  if (imgs.length) {
    lines.push('images:');
    for (const im of imgs) {
      if (!im || typeof im !== 'object') continue;
      lines.push(`  - alt: ${shapeFailureLine(String(im.alt ?? ''), 12) || '(none)'} | host: ${shapeHost(im.host)} | path: ${shapePath(im.path)}`);
    }
  }
  return lines.join('\n').slice(0, 6000);
}

// ---- classification ----

export type Failure = {
  component: string;
  errorClass: EscalationClass;
  signal: string;
  /** A fixed code, or "text" when the failure only had free text. */
  code: string;
  /** Shape of the failing text, may be empty. */
  shape: string;
  fields: Record<string, string>;
  step?: string;
  routeFile?: string;
  /** What was expected, one fixed sentence. */
  sample: string;
  /** Reported once per key (a hash), however often it is seen again. */
  dedupKey?: string;
};

const HUMAN: ReadonlySet<string> = new Set(['auth', 'captcha', 'money', 'account', 'policy', 'rate-limit']);
export const isHumanClass = (c: string): boolean => HUMAN.has(c);

const COMMAND_COMPONENT: Record<string, string> = {
  FETCH_RETURN_LABEL: 'ext-fetch-return-label', FETCH_AMAZON_EGIFT: 'ext-fetch-amazon-egift', FETCH_CASHSTAR_EGIFT: 'ext-fetch-cashstar-egift', FETCH_UBER_EGIFT: 'ext-fetch-uber-egift', FETCH_COSTCO_EGIFT: 'ext-fetch-costco-egift', TRACK_AMAZON: 'ext-track-amazon', VISIT_AMAZON: 'ext-visit-amazon',
  SYNC_COSTCO: 'ext-sync-costco', SYNC_COSTCO_ORDER: 'ext-sync-costco', TRACK_CARRIER: 'ext-track-carrier', SCRAPE_EGIFT: 'ext-scrape-egift',
  SYNC_AMAZON: 'ext-sync-other', SYNC_AMAZON_ORDER: 'ext-sync-other', SYNC_AMAZON_PAGES: 'ext-sync-other', SYNC_WALMART: 'ext-sync-other',
  SYNC_WALMART_ORDER: 'ext-sync-other', SYNC_BIGSKY: 'ext-sync-other', SYNC_BFMR: 'ext-sync-other', SCRAPE_CBM: 'ext-sync-other', SCRAPE_MGCP: 'ext-sync-other',
};

/** The failure codes a step plan can produce (the extension's PLAN_FAILURE_CODES). */
const PLAN_CODES = new Set(['page-timeout', 'bot-check', 'email-rejected', 'email-no-response', 'no-open-button', 'out-of-sequence', 'total-mismatch',
  'ended-early', 'save-failed', 'link-rejected', 'click-denied', 'plan-failed']);
const CODE_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+){0,5}$/;

/** A fixed code as it may leave: a plan code verbatim; otherwise each part kept only when it is a known word, digits as 0, anything else <w>. */
export function shapeCode(raw: string): string {
  const lc = raw.toLowerCase();
  if (PLAN_CODES.has(lc)) return lc;
  return lc.split('-').map(p => (FAILURE_VOCAB.has(p) ? p : /^\d+$/.test(p) ? '0' : '<w>')).join('-');
}

type Verdict = { cls: EscalationClass | 'ignore'; component?: string };

/** Class of one failure text (a fixed code or free text). Order matters: people first, then noise, then code. */
export function classifyText(text: string): Verdict {
  const t = text.toLowerCase();
  if (/signed out|sign-?in\b|log ?in\b|not logged|unauthori[sz]ed|session expired|sessionexpired|forbidden|\b40[13]\b/.test(t)) return { cls: 'auth' };
  if (/captcha|bot-check|block page|\bblocked\b|robot/.test(t)) return { cls: 'captcha' };
  if (/rate.?limit|too many|\b429\b/.test(t)) return { cls: 'rate-limit' };
  if (/email-rejected|email-gate/.test(t)) return { cls: 'account' };
  if (/already (?:running|going)|is active|run-busy|tab closed|tab-gone|restarted|tab failed to open|chrome-error|error-page|permission|navigated|unknown command|econn|etimedout|enotfound|fetch failed|socket hang up|database|sqlite|p10\d\d/.test(t)) return { cls: 'ignore' };
  if (/bad payload|bad orderid|bad rmaid|bad labelurl|labelurl|store not supported|no usable items|no (?:amazon )?order numbers|command is for another user|no-link|dryrun needs|save-failed|tracker answered|info-http-\d+/.test(t)) return { cls: 'logic', component: 'cmd-payload' };
  if (/total-mismatch|out-of-sequence/.test(t)) return { cls: 'logic' };
  if (/no-open-button|page-timeout|ended-early|no-cards|link-rejected|email-no-response|click-denied|plan-failed|plan-error|^error-|label image not found|no page could be read|label fetch failed|timed out|no tracking|run failed/.test(t)) return { cls: 'selector' };
  return { cls: 'logic' };
}

/** A failed extension command (`result` is what the extension PATCHed). null = not worth reporting. */
export function classifyCommandFailure(type: string, result: unknown): Failure | null {
  let component = COMMAND_COMPONENT[type];
  if (!component) return null;
  const r = (result && typeof result === 'object' ? result : typeof result === 'string' ? { error: result } : {}) as Record<string, unknown>;
  const raw = typeof r.error === 'string' ? r.error : r.blocked === true ? 'blocked' : '';
  if (!raw) return null;
  const isCode = CODE_RE.test(raw.toLowerCase()) && raw.length <= 48;
  const v: Verdict = r.blocked === true ? { cls: 'captcha' } : classifyText(raw);
  if (v.cls === 'ignore') return null;
  if (v.component) component = v.component;
  // A plan run that failed on a step: the fix is the plan's data, in this repo.
  const step = typeof r.step === 'string' && /^[a-z][A-Za-z-]{0,23}$/.test(r.step) ? r.step : undefined;
  const planned = type === 'SCRAPE_EGIFT' && typeof r.runner === 'string' && /^plan v/.test(r.runner) && PLAN_CODES.has(raw);
  if (planned && !isHumanClass(v.cls)) component = 'plan-egift';
  const code = isCode ? shapeCode(raw) : 'text';
  const shape = isCode ? '' : shapeFailureLine(raw);
  const fields: Record<string, string> = { command: type, code };
  if (shape) fields.error_shape = cap(shape);
  if (step && planned) fields.step = step;
  if (typeof r.runner === 'string') fields.runner = cap(shapeFailureLine(r.runner, 4), 40);
  return {
    component, errorClass: v.cls, signal: 'command-failed', code, shape, fields, step: planned ? step : undefined,
    sample: COMPONENTS[component]?.expected ?? '',
  };
}

/** A non-2xx (or thrown) call to a buying-group integration, as logApiError records it. */
export function classifyApiError(i: { group: string; endpoint: string; status?: number; body?: string; context?: string }): Failure | null {
  const component = ({ BG: 'api-bg', BFMR: 'api-bfmr', CC: 'api-cc', Costco: 'api-costco', BigSky: 'api-bigsky' } as Record<string, string>)[i.group];
  if (!component) return null;
  const s = i.status ?? 0;
  let cls: EscalationClass | 'ignore';
  if (s === 401 || s === 403) cls = 'auth';
  else if (s === 429) cls = 'rate-limit';
  else if (s >= 500 || s === 408) cls = 'ignore';
  else if (s >= 400) cls = 'schema';
  else {
    const v = classifyText(`${i.context ?? ''} ${i.body ?? ''}`);
    cls = v.cls === 'selector' ? 'parse' : v.cls;
  }
  if (cls === 'ignore') return null;
  const endpoint = /^[A-Za-z][A-Za-z0-9_]{2,40}$/.test(i.endpoint) ? i.endpoint : endpointShape(i.endpoint);
  const code = s ? String(s) : 'thrown';
  const bodyShape = shapeFailureText(i.body ?? '', 8);
  const fields: Record<string, string> = { group: i.group, status: code, endpoint: cap(endpoint) };
  if (i.context) fields.context = cap(shapeFailureLine(i.context));
  return {
    component, errorClass: cls, signal: 'api-error', code, shape: `${endpoint} ${shapeFailureLine(i.context ?? '')}`.trim(), fields,
    sample: `Endpoint: ${endpoint}\nStatus: ${code}\n${bodyShape ? `Answer, shaped:\n${bodyShape}\n` : ''}${COMPONENTS[component].expected}`,
  };
}

function endpointShape(endpoint: string): string {
  let path = endpoint;
  try { path = new URL(endpoint).pathname; } catch { /* a bare path */ }
  return shapePath(path);
}

/** A caught exception, from a route (500) or a background job. null = infrastructure trouble, not reported. */
export function classifyThrown(component: string, signal: string, e: unknown, routeFile?: string): Failure | null {
  const err = (e && typeof e === 'object' ? e : { message: String(e) }) as { name?: unknown; message?: unknown; code?: unknown; stack?: unknown };
  const name = typeof err.name === 'string' && /^[A-Z][A-Za-z]{2,40}$/.test(err.name) ? err.name : 'Error';
  const prisma = typeof err.code === 'string' && /^P\d{4}$/.test(err.code) ? err.code : '';
  const msg = String(typeof err.message === 'string' ? err.message : e);
  const v = classifyText(`${name} ${prisma} ${msg}`);
  if (v.cls === 'ignore') return null;
  const cls: EscalationClass = isHumanClass(v.cls) ? v.cls as EscalationClass : 'logic';
  const shape = shapeFailureLine(msg);
  // [ \t]* rather than \s*: \s also matches newlines, which makes this regex quadratic on a stack of blank lines.
  const frame = typeof err.stack === 'string' ? /\n[ \t]*at (?:async )?([A-Za-z_$][A-Za-z0-9_$.]{1,59}) \(/.exec(err.stack.slice(0, 8000))?.[1] : undefined;
  const fields: Record<string, string> = { error_name: name };
  if (prisma) fields.db_code = prisma;
  if (shape) fields.message_shape = cap(shape);
  if (frame && !/\d/.test(frame)) fields.top_frame = frame;
  if (routeFile && /^app\/api\//.test(routeFile)) fields.route = cap(routeFile);
  return {
    component, errorClass: cls, signal, code: prisma || name, shape, fields, routeFile,
    sample: `Error: ${name}${prisma ? ` (${prisma})` : ''}\nMessage, shaped: ${shape || '(empty)'}${fields.top_frame ? `\nTop frame: ${fields.top_frame}` : ''}\n${COMPONENTS[component]?.expected ?? ''}`,
  };
}

/** A carrier page whose text was read but showed no delivery status. The sample is the shape of the page text. */
export function classifyCarrierPage(carrier: string, text: string): Failure {
  const c = carrier === 'fedex' || carrier === 'ups' ? carrier : 'other';
  const shape = shapeFailureText(text, 30);
  return {
    component: 'carrier-page', errorClass: 'parse', signal: 'no-status-found', code: c, shape, fields: { carrier: c },
    sample: `Carrier: ${c}\nPage text, shaped:\n${shape}\n\n${COMPONENTS['carrier-page'].expected}`,
  };
}

/** Amazon money fields amazonCompare compares (cost, taxAmount) plus subtotalAmount, which it would compare too. */
export const AMAZON_MONEY_FIELDS: ReadonlySet<string> = new Set(['cost', 'taxAmount', 'subtotalAmount']);
export const AMAZON_MONEY_SIGNAL = 'amazon-money-mismatch';

type MoneyOrder = { id: number; userEditedFields?: string | null; sourceUrl?: string | null };

/**
 * A stored Amazon order whose money field differs from the order page: the importer saved a confident wrong amount.
 * The report holds the field, both amounts and where the stored one came from; no order number, name or address.
 * One report per order and field (the key is a hash of the internal id). A field the user edited by hand is not a bug.
 */
export function classifyAmazonMoneyMismatch(order: MoneyOrder, d: { field: string; stored: unknown; page: unknown }): Failure | null {
  if (!AMAZON_MONEY_FIELDS.has(d.field) || typeof d.stored !== 'number' || typeof d.page !== 'number' || !Number.isFinite(d.stored) || !Number.isFinite(d.page)) return null;
  let edited: string[] = [];
  try { const v = JSON.parse(order.userEditedFields ?? '[]'); if (Array.isArray(v)) edited = v; } catch { /* unreadable: treat as not edited */ }
  if (edited.includes(d.field)) return null;
  let host = '';
  try { host = order.sourceUrl ? new URL(order.sourceUrl).hostname : ''; } catch { /* not a URL */ }
  const storedFrom = host === 'www.amazon.com' ? 'amazon-page-url' : 'no-amazon-page-url (email or other import)';
  const fields = { platform: 'Amazon', field: d.field, stored_value: d.stored.toFixed(2), page_value: d.page.toFixed(2), stored_from: storedFrom, user_edited: 'no' };
  return {
    component: 'amazon-importer', errorClass: 'logic', signal: AMAZON_MONEY_SIGNAL, code: d.field, shape: '', fields,
    dedupKey: fingerprint(['amazon-money', String(order.id), d.field]),
    sample: `Platform: Amazon\nField: ${d.field}\nStored value: ${fields.stored_value}\nOrder page value: ${fields.page_value}\nStored from: ${storedFrom}\n`
      + 'The order was saved with the stored value, then the order page showed the page value. Find why the importer read the wrong amount.\n' + COMPONENTS['amazon-importer'].expected,
  };
}

export function reportAmazonMoneyMismatch(order: MoneyOrder, discrepancies: readonly { field: string; stored: unknown; page: unknown }[]): void {
  try { for (const d of discrepancies) recordFailure(classifyAmazonMoneyMismatch(order, d)); } catch { /* never breaks a caller */ }
}

// ---- the report ----

export const FAILURE_LEGEND = `${FIXTURE_LEGEND} A page diagnostic keeps words the page showed that are plain words; ids and names are <id> or <w>.`;

export type FailureEvent = Failure & { diag?: unknown };

export function fixtureFor(f: Failure, diag?: unknown): string {
  const rendered = renderDiag(diag);
  return [
    FAILURE_LEGEND, `Component: ${f.component}`, `What failed: ${f.signal} (${f.code}), class ${f.errorClass}`,
    ...(f.step ? [`Plan step: ${f.step}`] : []),
    `Expected result: ${COMPONENTS[f.component]?.expected ?? 'the same step succeeds'}`, '',
    f.sample, ...(rendered ? ['', 'Page diagnostic at the moment of failure:', rendered] : []), '',
  ].join('\n').slice(0, 12_000);
}

type Row = { f: FailureEvent; fp: string; count: number; first: string; last: string; sentCount: number; fixture: string };

/** Counts failures per fingerprint for the life of the process; due() gives the reports whose count has grown since they were last sent. */
export class FailureTally {
  private readonly rows = new Map<string, Row>();
  private readonly maxRows: number;
  constructor(maxRows = 100) { this.maxRows = maxRows; }

  add(f: FailureEvent, day: string): void {
    const fp = fingerprint(['failure', f.component, f.signal, f.code, f.errorClass, f.step ?? '', f.shape.slice(0, 120), ...(f.dedupKey ? [f.dedupKey] : [])]);
    let row = this.rows.get(fp);
    if (row && f.dedupKey) return;
    if (!row) {
      if (this.rows.size >= this.maxRows) return;
      row = { f, fp, count: 0, first: day, last: day, sentCount: 0, fixture: isHumanClass(f.errorClass) ? '' : fixtureFor(f, f.diag) };
      this.rows.set(fp, row);
    }
    row.count += 1;
    if (day < row.first) row.first = day;
    if (day > row.last) row.last = day;
  }

  due(max = 5): EscalationReport[] {
    const out: EscalationReport[] = [];
    for (const row of this.rows.values()) {
      if (row.count <= row.sentCount) continue;
      const f = row.f;
      const repo = repoFor(f.component);
      if (!repo) continue;
      const pointer: CodePointer | undefined = isHumanClass(f.errorClass) ? undefined : pointerFor(f.component, { step: f.step, routeFile: f.routeFile });
      const report: EscalationReport = {
        repo, component: f.component, error_class: f.errorClass, signal: f.signal, fingerprint: row.fp,
        count: row.count, first_day: row.first, last_day: row.last, fields: f.fields,
      };
      if (pointer) report.pointer = pointer;
      if (row.fixture) report.fixture = { name: `fail-${f.component}-${row.fp.slice(0, 8)}.txt`.slice(0, 52), text: row.fixture };
      out.push(report);
      if (out.length >= max) break;
    }
    return out;
  }

  sent(report: EscalationReport): void {
    const row = this.rows.get(report.fingerprint);
    if (row) row.sentCount = Math.max(row.sentCount, report.count);
  }

  get size(): number { return this.rows.size; }
}

/** Sends what is due. One log line per report: fixed names and counts only. A rejected report counts as sent, so it is not repeated. */
export async function reportFailures(tally: FailureTally, env: EscalationEnv = escalationEnv(), fetchFn: typeof fetch = fetch): Promise<string[]> {
  if (!env.url || !env.token || !env.repo) return [];
  const lines: string[] = [];
  for (const report of tally.due()) {
    const r = await postEscalation(report, env, fetchFn);
    if (r.result === 'ok' || r.result === 'rejected') tally.sent(report);
    lines.push(`[escalation] component=${report.component} signal=${report.signal} class=${report.error_class} count=${report.count} result=${r.result}${r.status ? ` status=${r.status}` : ''}`);
    if (r.result === 'error') break;
  }
  return lines;
}

// ---- the process-wide tally and the hooks ----

const tally = new FailureTally();
let timer: ReturnType<typeof setTimeout> | null = null;
const laDay = (d: Date): string => d.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
const enabled = (env: EscalationEnv): boolean => !!(env.url && env.token && env.repo);

/** Records one failure and sends soon (a few seconds later, so a burst is one post). Never throws; does nothing when escalation is off. */
export function recordFailure(f: Failure | null, diag?: unknown, env: EscalationEnv = escalationEnv()): void {
  try {
    if (!f || !enabled(env)) return;
    tally.add({ ...f, diag }, laDay(new Date()));
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      void reportFailures(tally, env).then(lines => lines.forEach(l => console.log(l))).catch(() => { /* never breaks a caller */ });
    }, 3000);
    (timer as { unref?: () => void }).unref?.();
  } catch { /* never breaks a caller */ }
}

/** A command the extension reported as failed. Call once per command, when it first ends. */
export function reportCommandFailure(type: string, result: unknown): void {
  try {
    const diag = result && typeof result === 'object' ? (result as { diag?: unknown }).diag : undefined;
    recordFailure(classifyCommandFailure(type, result), diag);
  } catch { /* never breaks a caller */ }
}

export function reportApiFailure(i: { group: string; endpoint: string; status?: number; body?: string; context?: string }): void {
  try { recordFailure(classifyApiError(i)); } catch { /* never breaks a caller */ }
}

/** An unhandled error in a route, answered as 500. `routeFile` is the route's own path, a constant at the call site. */
export function reportRouteFailure(routeFile: string, e: unknown): void {
  try { recordFailure(classifyThrown('api-route', 'route-500', e, routeFile)); } catch { /* never breaks a caller */ }
}

/** A background job's pass failed. */
export function reportJobFailure(component: string, e: unknown): void {
  try { recordFailure(classifyThrown(component, 'job-failed', e)); } catch { /* never breaks a caller */ }
}

export function reportCarrierPageUnknown(carrier: string, text: string): void {
  try { recordFailure(classifyCarrierPage(carrier, text)); } catch { /* never breaks a caller */ }
}
