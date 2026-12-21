// Step plans, format 2 ("generic plans"): data the tracker signs and the extension interprets
// (src/lib/plan2Run.ts). A plan names its own hosts, typed inputs, steps and the tracker endpoints it
// posts to (by name), so a new merchant, flow or page format is an edit to the tracker's config/plans.json,
// not an extension release. MV3 rules still hold: no eval, no Function, no script strings; selectors and
// regexes are data compiled in try/catch.
//
// MIRROR of the extension's src/lib/plan2.ts (resell-tracker-extension): keep the two files identical.
// The tracker uses it to refuse a plan the extension would refuse, before it is signed and served.
//
// This file: types, bundled caps, the hard-deny rules no plan can override (click words, fill rules, the
// host denylist, the endpoint prefix), the typed inputs, template helpers and the pure validator. It
// imports nothing from stepPlan.ts (stepPlan.ts imports it).

/** Bumped when a step, condition or rule is added. A plan says what it needs; an older extension marks it unavailable. */
export const INTERPRETER_VERSION = 6;
/**
 * Interpreter 5 adds: `wait.show` (bring the page to the person for a hand-cleared check), `click.follow` (carry on in the
 * tab the click opened), `click.text` (a leaf element by its text), the `shoot` step (a photo from the page top down to
 * an element) and the click-only deny words (redeem, apply to balance). A plan that uses any of them must say
 * `minInterpreter: 5`; an older extension then marks it unavailable and never runs it.
 */
export const SHOW_FOLLOW_SHOOT_INTERPRETER = 5;
/** Interpreter 6 adds `click.front`: the page comes forward before the control is found, and `delayMs` then gives it time to settle. */
export const FRONT_INTERPRETER = 6;

/** Every step this interpreter runs. Sent to the tracker with each plan fetch. */
export const STEP_NAMES = [
  'open', 'navigate', 'wait', 'click', 'fill', 'select', 'key', 'scroll', 'read', 'image', 'pdf', 'fetch', 'download',
  'set', 'if', 'each', 'break', 'stop', 'post', 'fail', 'pause', 'shoot',
] as const;
export type StepName = typeof STEP_NAMES[number];

/** Browser abilities a plan may list in `needs` (a plan can also name steps a newer interpreter adds). */
/** `pageWindow`: every page a plan opens is in a minimized, unfocused window (a background tab where that fails), and a window left by a cut-short run is closed on worker start. */
export const CAPABILITIES = ['debugger', 'downloads', 'allFrames', 'pageWindow', 'showPage', 'followTab'] as const;

export const PLAN2_CAPS = {
  steps: 800, each: 200, runMs: 1_200_000, tabs: 4, files: 8,
  /** One image or download. */
  fileBytes: 15 * 1024 * 1024,
  /** A fetch step's response text. */
  fetchBytes: 4 * 1024 * 1024,
  /** All files in one result post. */
  postBytes: 24 * 1024 * 1024,
  /** The text of a post step's data (files are counted apart). */
  postData: 256 * 1024,
  /** The JSON body of a fetch step. */
  fetchBody: 64 * 1024,
} as const;
/** The longest a wait that shows the page to a person may run. */
export const SHOW_WAIT_MAX_MS = 600_000;
export const DEFAULT_IMAGE_BYTES = 5 * 1024 * 1024;

// ---- tracker endpoints: named by the plan, the path is fixed here ----

/**
 * A `post` step gives an endpoint NAME, never a path. The path is always ENDPOINT_PREFIX plus one lowercase
 * segment, so plan data cannot reach any other part of the tracker, and a new endpoint is a tracker route plus
 * a plan edit, not an extension release. `result` is the generic result endpoint (plan-result) and the only one
 * that carries files.
 */
export const ENDPOINT_PREFIX = '/api/extension/';
const ENDPOINT_ALIASES: Readonly<Record<string, string>> = { result: 'plan-result' };
/** The extension's own control endpoints (pairing, the command queue, the plan and scrape-config fetches) are never a post target. `plan-result` is spelled `result`. */
export const ENDPOINT_DENY: readonly string[] = ['pair', 'commands', 'plans', 'scrape-config', 'plan-result'];
const ENDPOINT_NAME_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
/** Names every interpreter since version 1 knows. A plan that posts anywhere else must say `minInterpreter: 4` or higher. */
export const LEGACY_ENDPOINTS: readonly string[] = ['result', 'egift'];
export const NAMED_ENDPOINTS_INTERPRETER = 4;
/** The tracker path for an endpoint name, or null when the name is not acceptable. */
export function endpointPath(name: unknown): string | null {
  if (typeof name !== 'string' || name.length > 40 || !ENDPOINT_NAME_RE.test(name) || ENDPOINT_DENY.includes(name)) return null;
  return `${ENDPOINT_PREFIX}${Object.prototype.hasOwnProperty.call(ENDPOINT_ALIASES, name) ? ENDPOINT_ALIASES[name] : name}`;
}

// ---- hard deny: bundled, a plan can add words but never remove any ----

/** Clicks refuse an element whose text, label or value matches these (money, destructive and auth controls). */
export const BASE_DENY_WORDS: readonly string[] = [
  'place order', 'place your order', 'buy now', 'buy', 'pay', 'pay now', 'checkout', 'check out', 'transfer', 'withdraw', 'send money',
  'delete', 'cancel order', 'sign out', 'sign off', 'log out', 'logout', 'log off', 'logoff', 'signout', 'sign-out',
];
const escapeWord = (w: string): string => w.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
/** The deny regex source for a plan: the bundled words plus the plan's own. */
export function denySource(extra: readonly string[] = []): string {
  return `\\b(?:${[...BASE_DENY_WORDS, ...extra].map(escapeWord).join('|')})\\b`;
}
/**
 * A URL a plan may not navigate to or fetch: its path and query, read as words (separators and camelCase split,
 * percent-escapes decoded), match the deny words (a GET sign-out or cancel link is as bad as a click on one).
 * The host is not read, so a host like pay.example.com is judged by what is asked of it. An empty or unparsable url is denied.
 */
export function urlDenied(url: string, extra: readonly string[] = []): boolean {
  let u: URL;
  try { u = new URL(url); } catch { return true; }
  return textDenied(`${u.pathname} ${u.search}`, extra);
}
/** Free text (a request body) read as words against the deny words. */
export function textDenied(text: string, extra: readonly string[] = []): boolean {
  let t = text;
  try { t = decodeURIComponent(text.replace(/\+/g, ' ')); } catch { /* use the raw text */ }
  t = t.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[-_/.=&?:;,{}[\]"'%]+/g, ' ');
  return new RegExp(denySource(extra), 'i').test(t);
}
/**
 * Words refused on a click or a fill, but not in a URL (an eGift link path can be /redeem): a plan must never click
 * Redeem or add a gift card to a balance. Bundled; a plan can add words, never remove these.
 */
export const CLICK_DENY_WORDS: readonly string[] = ['redeem', 'apply to your balance', 'apply to balance'];
/** The deny regex source for clicks and fills: the URL words plus the click-only words plus the plan's own. */
export function clickDenySource(extra: readonly string[] = []): string {
  return denySource([...CLICK_DENY_WORDS, ...extra]);
}
export function clickDenied2(text: string, extra: readonly string[] = []): boolean {
  // Deny words are all escaped by escapeWord (literal words only, no nested quantifiers): same form as textDenied on main.
  return new RegExp(clickDenySource(extra), 'i').test(text); // nosemgrep
}
/** A form control a plan may never fill: passwords and payment-card fields. Pure mirror of the check in plan2Page.ts. */
export function fillDenied(attrs: { type?: string; autocomplete?: string; name?: string; id?: string }): boolean {
  const t = (attrs.type ?? '').toLowerCase();
  const ac = (attrs.autocomplete ?? '').toLowerCase();
  const nm = `${attrs.name ?? ''} ${attrs.id ?? ''}`.toLowerCase();
  return t === 'password' || /(^|\s)cc-/.test(ac) || FILL_DENY_NAME.test(nm);
}
/** Field names that mean a payment card (number, code, expiry, holder, verification number). Repeated inline in plan2Page.ts. */
export const FILL_DENY_NAME = /(card.?n(um|o)|cc.?num|cvv|cvc|cvn|security.?code|verification.?(num|code)|credit.?card|card.?(ver|code|exp|holder))/;

// ---- host rules ----

const HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const LOCAL_SUFFIX = /\.(local|localhost|internal|lan|home|home\.arpa|corp|intranet)$/;
/** A public DNS hostname: not an IP literal, localhost or a LAN name. */
export function publicHost(h: string): boolean {
  return HOST_RE.test(h) && !/^\d+$/.test(h.split('.').pop() ?? '') && !LOCAL_SUFFIX.test(h) && h !== 'localhost';
}

/**
 * The host denylist: hosts no plan may name or reach, whatever the signed file says. Hosts are plan data, this
 * list is code, and only an extension release changes it. It errs on the side of refusing. A suffix covers the
 * host itself and every subdomain.
 */
export const HOST_DENY_SUFFIXES: readonly string[] = [
  // where the signed plans, the tracker's code and browser extensions come from
  'github.com', 'githubusercontent.com', 'github.io', 'githubassets.com', 'gitlab.com', 'bitbucket.org',
  'chromewebstore.google.com', 'chrome.google.com', 'addons.mozilla.org', 'microsoftedge.microsoft.com',
  // accounts and sign-in
  'accounts.google.com', 'myaccount.google.com', 'passwords.google.com', 'takeout.google.com', 'admin.google.com',
  'appleid.apple.com', 'account.apple.com', 'idmsa.apple.com', 'icloud.com',
  'microsoftonline.com', 'live.com', 'account.microsoft.com',
  'okta.com', 'auth0.com', 'duosecurity.com', 'onelogin.com', 'authy.com', 'id.me', 'login.gov',
  // email
  'gmail.com', 'mail.google.com', 'outlook.com', 'hotmail.com', 'office.com', 'office365.com', 'yahoo.com', 'aol.com',
  'proton.me', 'protonmail.com', 'fastmail.com', 'tutanota.com', 'tuta.com', 'zoho.com', 'gmx.com', 'mail.com', 'hey.com',
  // password managers
  'bitwarden.com', 'bitwarden.eu', '1password.com', '1password.ca', '1password.eu', 'lastpass.com', 'dashlane.com',
  'keepersecurity.com', 'nordpass.com', 'roboform.com', 'enpass.io',
  // payments, card issuers, brokers, crypto, tax
  'paypal.com', 'venmo.com', 'cash.app', 'zellepay.com', 'wise.com', 'stripe.com', 'squareup.com', 'plaid.com',
  'affirm.com', 'klarna.com', 'afterpay.com',
  'chase.com', 'wellsfargo.com', 'citi.com', 'capitalone.com', 'americanexpress.com', 'discover.com', 'synchrony.com',
  'barclaysus.com', 'usaa.com', 'navyfederal.org', 'ally.com', 'sofi.com', 'chime.com',
  'schwab.com', 'fidelity.com', 'vanguard.com', 'etrade.com', 'robinhood.com',
  'coinbase.com', 'binance.com', 'kraken.com', 'gemini.com', 'intuit.com',
];
/** A label equal to one of these is refused on any domain (sign-in, mail, money and government names). */
export const HOST_DENY_LABELS: readonly string[] = [
  'login', 'signin', 'signon', 'sso', 'auth', 'oauth', 'idp', 'accounts', 'mail', 'webmail', 'passwords', 'vault',
  'wallet', 'pay', 'payments', 'checkout', 'banking', 'gov', 'mil',
];
/** A label that contains one of these is refused on any domain. */
const HOST_DENY_WORDS = /bank|creditunion|paypal/;
/** True for a host on the denylist. Checked when a plan is validated and again on every URL when it runs. */
export function hostDenied(h: string): boolean {
  const host = h.toLowerCase();
  if (HOST_DENY_SUFFIXES.some(s => host === s || host.endsWith(`.${s}`))) return true;
  return host.split('.').some(l => HOST_DENY_LABELS.includes(l) || HOST_DENY_WORDS.test(l));
}
/** Same-site, by the last two labels (or three under a two-letter country code with a short second level). */
export function sameSite(a: string, b: string): boolean {
  const site = (h: string): string => {
    const p = h.toLowerCase().split('.');
    const n = p.length >= 3 && p[p.length - 1].length === 2 && p[p.length - 2].length <= 3 ? 3 : 2;
    return p.slice(-n).join('.');
  };
  return site(a) === site(b);
}
/** The tracker's own host, or a host on the same site as it. Only known when a plan runs, so it is a run-time rule. */
export function onTrackerSite(h: string, trackerHost?: string): boolean {
  return !!trackerHost && (h.toLowerCase() === trackerHost.toLowerCase() || sameSite(h, trackerHost));
}
/** https, no credentials, no port, a plan host, not on the denylist, and never the tracker or its site. */
export function urlOnHosts(url: unknown, hosts: readonly string[], trackerHost?: string): boolean {
  if (typeof url !== 'string' || url.length > 4000) return false;
  try {
    const u = new URL(url);
    const h = u.hostname.toLowerCase();
    return u.protocol === 'https:' && !u.username && !u.password && !u.port && hosts.includes(h) && !hostDenied(h) && !onTrackerSite(h, trackerHost);
  } catch { return false; }
}

// ---- types ----

export type InputSpec =
  | { type: 'url'; path?: string; optional?: boolean }
  | { type: 'id'; pattern: string; optional?: boolean }
  | { type: 'text'; max: number; optional?: boolean }
  | { type: 'number'; min?: number; max?: number; optional?: boolean };

/** A condition. Page conditions run in the tab; `var` and the combinators run in the interpreter. */
export interface Cond2 {
  exists?: string;
  count?: { selector: string; min?: number; max?: number };
  text?: string;
  url?: string;
  /** A regex over the tab's title (consent and bot walls often show only there). */
  title?: string;
  clickable?: string;
  var?: string;
  any?: Cond2[];
  all?: Cond2[];
  not?: Cond2;
}
/** The leaf conditions the page function can answer. */
export type PageCond = Pick<Cond2, 'exists' | 'count' | 'text' | 'url' | 'title' | 'clickable'>;

export interface FieldSpec2 { selector?: string; attr?: string; regex?: string; group?: number }
export interface ReadSpec2 {
  fields?: Record<string, FieldSpec2>;
  list?: { selector: string; max: number; fields: Record<string, FieldSpec2> };
  url?: true;
  allFrames?: boolean;
}
/** `text`: a regex over the text of leaf elements (no child elements) of any tag, for controls that are not buttons or links. */
export interface ClickSpec2 { selector?: string; clickable?: string; orText?: string; text?: string; allFrames?: boolean; follow?: boolean }
/** Where a `shoot` photo ends: the bottom of the lowest element found (by selector, by label text, or by an exact value). */
export interface ShootEnd { selector?: string; label?: string; text?: string }
export interface ShootSpec { selector: string; to: ShootEnd[] }
export interface ImageSpec { selector?: string; alt?: string; altRx?: string; srcRx?: string }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Step2 = { id: string; do: string } & Record<string, any>;

export interface Plan2 {
  format: 2;
  hosts: string[];
  inputs: Record<string, InputSpec>;
  needs?: string[];
  minInterpreter?: number;
  deny?: string[];
  limits?: { steps?: number; runMs?: number; tabs?: number };
  steps: Step2[];
}

// ---- values: templates ----

export const REF_RE = /\{([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)*)\}/g;
/** The variable paths a template string refers to. */
export function refsOf(s: string): string[] {
  return [...s.matchAll(REF_RE)].map(m => m[1]);
}
/** The text of a template that is exactly one reference, else null (then the value keeps its type). */
export function wholeRef(s: string): string | null {
  const m = /^\{([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)*)\}$/.exec(s);
  return m ? m[1] : null;
}
export function lookupPath(vars: Record<string, unknown>, path: string): unknown {
  let cur: unknown = vars;
  for (const seg of path.split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined;
    if (!Object.prototype.hasOwnProperty.call(cur, seg)) return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

// ---- inputs ----

export type InputsCheck = { ok: true; values: Record<string, unknown> } | { ok: false; detail: string };

/** Checks a command's inputs against the plan's typed declarations. Only declared inputs are kept. */
export function checkInputs(plan: Pick<Plan2, 'hosts' | 'inputs'>, raw: unknown, trackerHost?: string): InputsCheck {
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const values: Record<string, unknown> = {};
  for (const [name, spec] of Object.entries(plan.inputs)) {
    const v = src[name];
    if (v == null || v === '') {
      if (spec.optional) continue;
      return { ok: false, detail: `input ${name} is missing` };
    }
    if (spec.type === 'url') {
      if (!urlOnHosts(v, plan.hosts, trackerHost)) return { ok: false, detail: `input ${name} is not an https url on a plan host` };
      if (spec.path) {
        let ok = false;
        try { ok = new RegExp(spec.path).test(new URL(v as string).pathname); } catch { ok = false; }
        if (!ok) return { ok: false, detail: `input ${name} path is not allowed` };
      }
    } else if (spec.type === 'id') {
      let ok = false;
      try { ok = typeof v === 'string' && v.length <= 200 && new RegExp(spec.pattern).test(v); } catch { ok = false; }
      if (!ok) return { ok: false, detail: `input ${name} does not match` };
    } else if (spec.type === 'text') {
      if (typeof v !== 'string' || v.length > spec.max) return { ok: false, detail: `input ${name} is not text up to ${spec.max}` };
    } else {
      if (typeof v !== 'number' || !Number.isFinite(v) || (spec.min != null && v < spec.min) || (spec.max != null && v > spec.max)) return { ok: false, detail: `input ${name} is not an allowed number` };
    }
    values[name] = v;
  }
  return { ok: true, values };
}

// ---- reads from several frames ----

/** Merges the per-frame results of a read: fields take the first non-null per name, lists concatenate, a url is the first. */
export function mergeReads(spec: Pick<ReadSpec2, 'fields' | 'list' | 'url'>, results: unknown[]): unknown {
  const rs = results.filter(r => r != null);
  if (spec.url) return rs[0] ?? null;
  if (spec.list) return rs.flatMap(r => (Array.isArray(r) ? r : [])).slice(0, spec.list.max);
  const out: Record<string, unknown> = {};
  for (const name of Object.keys(spec.fields ?? {})) {
    out[name] = null;
    for (const r of rs) {
      const v = (r as Record<string, unknown>)?.[name];
      if (v != null) { out[name] = v; break; }
    }
  }
  return out;
}

// ---- validator ----

class Bad extends Error {}
const bad = (m: string): never => { throw new Bad(m); };
function isObj(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
}
const MAX_STR = 2000;
const MAX_RX = 500;
const ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,47}$/;
const NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,47}$/;
const CODE_RE = /^[a-z][a-z0-9-]{1,40}$/;
const ATTRS = ['text', 'href', 'src', 'value', 'alt', 'title', 'aria-label'];
const KEYS = ['Enter', 'Tab', 'Escape', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'PageDown', 'PageUp', 'Home', 'End', 'Space'];
const FORMATS = ['png', 'jpg', 'gif', 'webp', 'pdf'];

function onlyKeys(o: Record<string, unknown>, allowed: readonly string[], where: string) {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) bad(`${where}: unknown key "${k}"`);
}
function str(v: unknown, where: string, max = MAX_STR): string {
  if (typeof v !== 'string' || !v || v.length > max) return bad(`${where} must be a non-empty string up to ${max} characters`);
  return v;
}
function rx(v: unknown, where: string): string {
  const s = str(v, where, MAX_RX);
  try { new RegExp(s, 'i'); } catch { bad(`${where} is not a valid regex`); }
  return s;
}
function int(v: unknown, where: string, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) return bad(`${where} must be an integer ${min}..${max}`);
  return v;
}
function bool(v: unknown, where: string): boolean {
  if (typeof v !== 'boolean') return bad(`${where} must be true or false`);
  return v;
}
function code(v: unknown, where: string): void {
  if (typeof v !== 'string' || !CODE_RE.test(v)) bad(`${where} must be a failure code like image-not-found`);
}
function name(v: unknown, where: string): string {
  const s = str(v, where, 48);
  if (!NAME_RE.test(s)) bad(`${where} is not a valid name`);
  return s;
}

interface Ctx { ids: Set<string>; inputs: Set<string>; vars: Set<string>; hosts: string[]; used: Set<string>; count: number; posts: Set<string>; v5: Set<string>; v6: Set<string> }

/** Template: every {ref} must name an input or a variable an earlier step set. `onlyInputs`: a page read may not feed it. */
function tpl(v: unknown, where: string, ctx: Ctx, onlyInputs = false, max = MAX_STR): string {
  const s = str(v, where, max);
  for (const ref of refsOf(s)) {
    const root = ref.split('.')[0];
    if (onlyInputs ? !ctx.inputs.has(root) : !(ctx.inputs.has(root) || ctx.vars.has(root))) bad(`${where} uses {${root}}, which is ${onlyInputs ? 'not a declared input' : 'not set before this step'}`);
  }
  return s;
}

function cond(v: unknown, where: string, ctx: Ctx, depth = 0): void {
  if (!isObj(v)) return bad(`${where} must be an object`);
  if (depth > 4) bad(`${where} is nested too deep`);
  onlyKeys(v, ['exists', 'count', 'text', 'url', 'title', 'clickable', 'var', 'any', 'all', 'not'], where);
  if (Object.keys(v).length !== 1) bad(`${where} needs exactly one condition`);
  if ('exists' in v) str(v.exists, `${where}.exists`);
  if ('clickable' in v) str(v.clickable, `${where}.clickable`);
  if ('text' in v) rx(v.text, `${where}.text`);
  if ('url' in v) rx(v.url, `${where}.url`);
  if ('title' in v) rx(v.title, `${where}.title`);
  if ('count' in v) {
    const c = v.count;
    if (!isObj(c)) return bad(`${where}.count must be an object`);
    onlyKeys(c, ['selector', 'min', 'max'], `${where}.count`);
    str(c.selector, `${where}.count.selector`);
    if (!('min' in c) && !('max' in c)) bad(`${where}.count needs min or max`);
    if ('min' in c) int(c.min, `${where}.count.min`, 0, 100000);
    if ('max' in c) int(c.max, `${where}.count.max`, 0, 100000);
  }
  if ('var' in v) {
    const root = str(v.var, `${where}.var`, 100).split('.')[0];
    if (!ctx.inputs.has(root) && !ctx.vars.has(root)) bad(`${where}.var names "${root}", which is not set before this step`);
  }
  for (const k of ['any', 'all'] as const) {
    if (k in v) {
      const list = v[k];
      if (!Array.isArray(list) || !list.length || list.length > 8) return bad(`${where}.${k} must be 1..8 conditions`);
      for (const [i, c] of list.entries()) cond(c, `${where}.${k}[${i}]`, ctx, depth + 1);
    }
  }
  if ('not' in v) cond(v.not, `${where}.not`, ctx, depth + 1);
}

function field(f: unknown, where: string, relative: boolean): void {
  if (!isObj(f)) return bad(`${where} must be an object`);
  onlyKeys(f, ['selector', 'attr', 'regex', 'group'], where);
  if (!('selector' in f) && !('regex' in f) && !relative) bad(`${where} needs a selector or a regex`);
  if ('selector' in f) str(f.selector, `${where}.selector`);
  if ('attr' in f) {
    const a = str(f.attr, `${where}.attr`, 40);
    if (!ATTRS.includes(a) && !/^data-[a-z0-9-]{1,30}$/.test(a)) bad(`${where}.attr must be one of ${ATTRS.join(', ')} or data-*`);
  }
  if ('regex' in f) rx(f.regex, `${where}.regex`);
  if ('group' in f) int(f.group, `${where}.group`, 0, 9);
}
function fieldMap(v: unknown, where: string, relative: boolean): void {
  if (!isObj(v) || !Object.keys(v).length || Object.keys(v).length > 16) return bad(`${where} must hold 1..16 fields`);
  for (const [k, f] of Object.entries(v)) {
    name(k, `${where} field name`);
    field(f, `${where}.${k}`, relative);
  }
}

function step(raw: unknown, ctx: Ctx, depth: { each: number; loop: number }): void {
  if (!isObj(raw)) return bad('a step must be an object');
  if (++ctx.count > PLAN2_CAPS.steps) bad(`more than ${PLAN2_CAPS.steps} steps`);
  const id = str(raw.id, 'step id', 48);
  if (!ID_RE.test(id)) bad(`bad step id "${id}"`);
  if (ctx.ids.has(id)) bad(`duplicate step id "${id}"`);
  ctx.ids.add(id);
  const w = `step "${id}"`;
  const d = raw.do;
  if (typeof d !== 'string' || !(STEP_NAMES as readonly string[]).includes(d)) return bad(`${w}: unknown step "${String(d).slice(0, 40)}"`);
  ctx.used.add(d);
  const into = (k = 'into'): void => {
    const n = name(raw[k], `${w}.${k}`);
    // A page value must never take an input's name: fill and select values come from inputs only.
    if (ctx.inputs.has(n)) bad(`${w}.${k} "${n}" is also an input name`);
    ctx.vars.add(n);
  };
  const elseCode = (): void => { if ('else' in raw) code(raw.else, `${w}.else`); };
  const optional = (): void => { if ('optional' in raw) bool(raw.optional, `${w}.optional`); };
  switch (d) {
    case 'open':
      onlyKeys(raw, ['id', 'do', 'url'], w);
      urlTpl(raw.url, `${w}.url`, ctx);
      return;
    case 'navigate':
      onlyKeys(raw, ['id', 'do', 'url'], w);
      urlTpl(raw.url, `${w}.url`, ctx);
      return;
    case 'wait':
      onlyKeys(raw, ['id', 'do', 'until', 'timeoutMs', 'pollMs', 'optional', 'show', 'showAfterMs', 'else'], w);
      cond(raw.until, `${w}.until`, ctx);
      optional();
      if ('show' in raw) { bool(raw.show, `${w}.show`); ctx.v5.add('wait.show'); }
      if ('showAfterMs' in raw) {
        if (raw.show !== true) bad(`${w}.showAfterMs needs show: true`);
        int(raw.showAfterMs, `${w}.showAfterMs`, 0, 120_000);
      }
      // A wait that shows the page to a person may run up to ten minutes; any other wait up to five.
      if ('timeoutMs' in raw) int(raw.timeoutMs, `${w}.timeoutMs`, 100, raw.show === true ? SHOW_WAIT_MAX_MS : 300_000);
      if ('pollMs' in raw) int(raw.pollMs, `${w}.pollMs`, 100, 30_000);
      elseCode();
      return;
    case 'click':
      onlyKeys(raw, ['id', 'do', 'selector', 'clickable', 'orText', 'text', 'follow', 'front', 'allFrames', 'delayMs', 'optional', 'else'], w);
      if (!('selector' in raw || 'clickable' in raw || 'orText' in raw || 'text' in raw)) bad(`${w} needs selector, clickable, orText or text`);
      if ('text' in raw) { rx(raw.text, `${w}.text`); ctx.v5.add('click.text'); }
      if ('follow' in raw) { bool(raw.follow, `${w}.follow`); ctx.v5.add('click.follow'); }
      if ('front' in raw) { bool(raw.front, `${w}.front`); ctx.v6.add('click.front'); }
      if ('selector' in raw) str(raw.selector, `${w}.selector`);
      if ('clickable' in raw) str(raw.clickable, `${w}.clickable`);
      if ('orText' in raw) rx(raw.orText, `${w}.orText`);
      if ('allFrames' in raw) bool(raw.allFrames, `${w}.allFrames`);
      if ('delayMs' in raw) int(raw.delayMs, `${w}.delayMs`, 0, 60_000);
      optional(); elseCode();
      return;
    case 'fill':
      onlyKeys(raw, ['id', 'do', 'selector', 'value', 'submit', 'delayMs', 'else'], w);
      str(raw.selector, `${w}.selector`);
      // A value comes from a declared input or is literal: never from something read off a page.
      tpl(raw.value, `${w}.value`, ctx, true);
      if ('submit' in raw) bool(raw.submit, `${w}.submit`);
      if ('delayMs' in raw) int(raw.delayMs, `${w}.delayMs`, 0, 60_000);
      elseCode();
      return;
    case 'select':
      onlyKeys(raw, ['id', 'do', 'selector', 'value', 'else'], w);
      str(raw.selector, `${w}.selector`);
      tpl(raw.value, `${w}.value`, ctx, true);
      elseCode();
      return;
    case 'key':
      onlyKeys(raw, ['id', 'do', 'key', 'selector', 'else'], w);
      if (!KEYS.includes(raw.key as string)) bad(`${w}.key must be one of ${KEYS.join(', ')}`);
      if ('selector' in raw) str(raw.selector, `${w}.selector`);
      elseCode();
      return;
    case 'scroll':
      onlyKeys(raw, ['id', 'do', 'to'], w);
      if (raw.to !== 'top' && raw.to !== 'bottom') str(raw.to, `${w}.to`);
      return;
    case 'read': {
      onlyKeys(raw, ['id', 'do', 'into', 'fields', 'list', 'url', 'allFrames', 'required', 'else'], w);
      const kinds = ['fields', 'list', 'url'].filter(k => k in raw);
      if (kinds.length !== 1) bad(`${w} needs exactly one of fields, list, url`);
      if ('fields' in raw) fieldMap(raw.fields, `${w}.fields`, false);
      if ('list' in raw) {
        const l = raw.list;
        if (!isObj(l)) return bad(`${w}.list must be an object`);
        onlyKeys(l, ['selector', 'max', 'fields'], `${w}.list`);
        str(l.selector, `${w}.list.selector`);
        int(l.max, `${w}.list.max`, 1, PLAN2_CAPS.each);
        fieldMap(l.fields, `${w}.list.fields`, true);
      }
      if ('url' in raw && raw.url !== true) bad(`${w}.url must be true`);
      if ('allFrames' in raw) bool(raw.allFrames, `${w}.allFrames`);
      if ('required' in raw) bool(raw.required, `${w}.required`);
      elseCode();
      into();
      return;
    }
    case 'image': {
      onlyKeys(raw, ['id', 'do', 'selector', 'alt', 'altRx', 'srcRx', 'hosts', 'formats', 'maxBytes', 'optional', 'into', 'else'], w);
      if (!('selector' in raw || 'alt' in raw || 'altRx' in raw)) bad(`${w} needs selector, alt or altRx`);
      if ('selector' in raw) str(raw.selector, `${w}.selector`);
      if ('alt' in raw) str(raw.alt, `${w}.alt`, 200);
      if ('altRx' in raw) rx(raw.altRx, `${w}.altRx`);
      if ('srcRx' in raw) rx(raw.srcRx, `${w}.srcRx`);
      if ('hosts' in raw) hostSubset(raw.hosts, `${w}.hosts`, ctx);
      formats(raw, w);
      if ('maxBytes' in raw) int(raw.maxBytes, `${w}.maxBytes`, 1, PLAN2_CAPS.fileBytes);
      optional(); elseCode(); into();
      return;
    }
    case 'pdf':
      onlyKeys(raw, ['id', 'do', 'into', 'optional', 'maxBytes'], w);
      if ('maxBytes' in raw) int(raw.maxBytes, `${w}.maxBytes`, 1, PLAN2_CAPS.fileBytes);
      optional(); into();
      return;
    case 'fetch': {
      onlyKeys(raw, ['id', 'do', 'url', 'method', 'body', 'headers', 'as', 'pick', 'into', 'else'], w);
      urlTpl(raw.url, `${w}.url`, ctx);
      if ('method' in raw && raw.method !== 'GET' && raw.method !== 'POST') bad(`${w}.method must be GET or POST`);
      if ('body' in raw) {
        if (raw.method !== 'POST') bad(`${w}.body needs method POST`);
        jsonTpl(raw.body, `${w}.body`, ctx, 0);
      }
      if ('headers' in raw) {
        if (!isObj(raw.headers) || Object.keys(raw.headers).length > 4) bad(`${w}.headers must be an object of up to 4`);
        for (const [k, v] of Object.entries(raw.headers as Record<string, unknown>)) {
          if (!['accept', 'content-type', 'x-requested-with'].includes(k.toLowerCase())) bad(`${w}.headers: "${k}" is not allowed (cookies and auth come from the session)`);
          str(v, `${w}.headers.${k}`, 200);
        }
      }
      if ('as' in raw && raw.as !== 'json' && raw.as !== 'text') bad(`${w}.as must be json or text`);
      if ('pick' in raw) {
        if (!isObj(raw.pick) || !Object.keys(raw.pick).length || Object.keys(raw.pick).length > 16) bad(`${w}.pick must hold 1..16 paths`);
        if (raw.as === 'text') bad(`${w}.pick needs as json`);
        for (const [k, p] of Object.entries(raw.pick as Record<string, unknown>)) { name(k, `${w}.pick name`); str(p, `${w}.pick.${k}`, 200); }
      }
      elseCode(); into();
      return;
    }
    case 'download':
      onlyKeys(raw, ['id', 'do', 'selector', 'clickable', 'orText', 'hosts', 'formats', 'maxBytes', 'timeoutMs', 'optional', 'into', 'else'], w);
      if (!('selector' in raw || 'clickable' in raw || 'orText' in raw)) bad(`${w} needs selector, clickable or orText`);
      if ('selector' in raw) str(raw.selector, `${w}.selector`);
      if ('clickable' in raw) str(raw.clickable, `${w}.clickable`);
      if ('orText' in raw) rx(raw.orText, `${w}.orText`);
      if ('hosts' in raw) hostSubset(raw.hosts, `${w}.hosts`, ctx);
      formats(raw, w);
      if ('maxBytes' in raw) int(raw.maxBytes, `${w}.maxBytes`, 1, PLAN2_CAPS.fileBytes);
      if ('timeoutMs' in raw) int(raw.timeoutMs, `${w}.timeoutMs`, 1000, 120_000);
      optional(); elseCode(); into();
      return;
    case 'set': {
      onlyKeys(raw, ['id', 'do', 'into', 'value'], w);
      const v = raw.value;
      if (typeof v === 'string') tpl(v, `${w}.value`, ctx);
      else if (typeof v !== 'number' && typeof v !== 'boolean') bad(`${w}.value must be text, a number or true/false`);
      into();
      return;
    }
    case 'if': {
      onlyKeys(raw, ['id', 'do', 'when', 'then', 'else'], w);
      if (depth.loop >= 4) bad(`${w}: if is nested too deep`);
      cond(raw.when, `${w}.when`, ctx);
      block(raw.then, `${w}.then`, ctx, { each: depth.each, loop: depth.loop + 1 });
      if ('else' in raw) block(raw.else, `${w}.else`, ctx, { each: depth.each, loop: depth.loop + 1 });
      return;
    }
    case 'each': {
      onlyKeys(raw, ['id', 'do', 'in', 'as', 'max', 'steps'], w);
      if (depth.each >= 2) bad(`${w}: each nests at most twice`);
      const src = str(raw.in, `${w}.in`, 100);
      if (!ctx.vars.has(src.split('.')[0]) && !ctx.inputs.has(src.split('.')[0])) bad(`${w}.in names "${src}", which is not set before this step`);
      int(raw.max, `${w}.max`, 1, PLAN2_CAPS.each);
      const as = name(raw.as, `${w}.as`);
      if (ctx.inputs.has(as)) bad(`${w}.as "${as}" is also an input name`);
      ctx.vars.add(as);
      block(raw.steps, `${w}.steps`, ctx, { each: depth.each + 1, loop: depth.loop + 1 });
      return;
    }
    case 'break':
      onlyKeys(raw, ['id', 'do'], w);
      if (depth.each < 1) bad(`${w}: break only inside each`);
      return;
    case 'stop':
      onlyKeys(raw, ['id', 'do'], w);
      return;
    case 'post': {
      onlyKeys(raw, ['id', 'do', 'to', 'data', 'files', 'else'], w);
      const to = str(raw.to, `${w}.to`, 48);
      if (!endpointPath(to)) bad(`${w}.to "${to}" is not an endpoint name`);
      ctx.posts.add(to);
      if ('data' in raw) jsonTpl(raw.data, `${w}.data`, ctx, 0);
      if ('files' in raw) {
        if (to !== 'result') bad(`${w}.files only go to result`);
        if (!Array.isArray(raw.files) || !raw.files.length || raw.files.length > PLAN2_CAPS.files) bad(`${w}.files must be 1..${PLAN2_CAPS.files}`);
        const roles = new Set<string>();
        for (const [i, f] of (raw.files as unknown[]).entries()) {
          if (!isObj(f)) return bad(`${w}.files[${i}] must be an object`);
          onlyKeys(f, ['role', 'from'], `${w}.files[${i}]`);
          const role = name(f.role, `${w}.files[${i}].role`);
          if (roles.has(role)) bad(`${w}.files: duplicate role "${role}"`);
          roles.add(role);
          const from = str(f.from, `${w}.files[${i}].from`, 48);
          if (!ctx.vars.has(from)) bad(`${w}.files[${i}].from names "${from}", which is not set before this step`);
        }
      }
      elseCode();
      return;
    }
    case 'fail':
      onlyKeys(raw, ['id', 'do', 'code'], w);
      code(raw.code, `${w}.code`);
      return;
    case 'shoot': {
      // A JPEG of the page from the top of `selector` (default the whole page) down to the bottom of the lowest `to` element.
      onlyKeys(raw, ['id', 'do', 'selector', 'to', 'maxBytes', 'optional', 'into', 'else'], w);
      ctx.v5.add('shoot');
      if ('selector' in raw) str(raw.selector, `${w}.selector`);
      if ('to' in raw) {
        if (!Array.isArray(raw.to) || !raw.to.length || raw.to.length > 4) bad(`${w}.to must be 1..4 ends`);
        for (const [i, e] of (raw.to as unknown[]).entries()) {
          if (!isObj(e)) return bad(`${w}.to[${i}] must be an object`);
          onlyKeys(e, ['selector', 'label', 'text'], `${w}.to[${i}]`);
          if (Object.keys(e).length !== 1) bad(`${w}.to[${i}] needs exactly one of selector, label, text`);
          if ('selector' in e) str(e.selector, `${w}.to[${i}].selector`);
          if ('label' in e) str(e.label, `${w}.to[${i}].label`, 200);
          if ('text' in e) tpl(e.text, `${w}.to[${i}].text`, ctx, false, 200);
        }
      }
      if ('maxBytes' in raw) int(raw.maxBytes, `${w}.maxBytes`, 1, PLAN2_CAPS.fileBytes);
      optional(); elseCode(); into();
      return;
    }
    case 'pause': {
      // A random delay between minMs and maxMs, to space out runs that visit the same site.
      onlyKeys(raw, ['id', 'do', 'minMs', 'maxMs'], w);
      int(raw.minMs, `${w}.minMs`, 0, 60_000);
      int(raw.maxMs, `${w}.maxMs`, 0, 60_000);
      if ((raw.maxMs as number) < (raw.minMs as number)) bad(`${w}.maxMs is below minMs`);
      return;
    }
  }
}

function formats(raw: Record<string, unknown>, w: string): void {
  if (!('formats' in raw)) return;
  if (!Array.isArray(raw.formats) || !raw.formats.length || raw.formats.some(f => !FORMATS.includes(f as string))) bad(`${w}.formats must list ${FORMATS.join(', ')}`);
}
function hostSubset(v: unknown, where: string, ctx: Ctx): void {
  if (!Array.isArray(v) || !v.length || v.some(h => typeof h !== 'string' || !ctx.hosts.includes(h.toLowerCase()))) bad(`${where} must be hosts the plan lists (a step can only narrow them)`);
}
function urlTpl(v: unknown, where: string, ctx: Ctx): void {
  const s = tpl(v, where, ctx, false, 4000);
  if (!s.startsWith('https://') && !s.startsWith('{')) bad(`${where} must be https or start with an input`);
  // A literal url is checked now; one with a reference is checked against the hosts when it runs.
  if (!s.includes('{')) {
    if (!urlOnHosts(s, ctx.hosts)) bad(`${where} must be an https URL on a plan host`);
  } else if (s.startsWith('https://')) {
    let host = '';
    try { host = new URL(s.replace(REF_RE, 'x')).hostname.toLowerCase(); } catch { bad(`${where} is not a valid URL`); }
    if (!ctx.hosts.includes(host)) bad(`${where} must be on a plan host, and the host cannot come from a variable`);
  }
}
function jsonTpl(v: unknown, where: string, ctx: Ctx, depth: number): void {
  if (depth > 3) bad(`${where} is nested too deep`);
  if (typeof v === 'string') { tpl(v, where, ctx, false, 4000); return; }
  if (typeof v === 'number' || typeof v === 'boolean' || v === null) return;
  if (Array.isArray(v)) {
    if (v.length > 50) bad(`${where} has too many entries`);
    v.forEach((x, i) => jsonTpl(x, `${where}[${i}]`, ctx, depth + 1));
    return;
  }
  if (!isObj(v) || Object.keys(v).length > 40) return bad(`${where} must be a small object`);
  for (const [k, x] of Object.entries(v)) {
    if (k.length > 60) bad(`${where}: key too long`);
    jsonTpl(x, `${where}.${k}`, ctx, depth + 1);
  }
}
function block(v: unknown, where: string, ctx: Ctx, depth: { each: number; loop: number }): void {
  if (!Array.isArray(v) || !v.length) return bad(`${where} must be a non-empty list of steps`);
  for (const s of v) step(s, ctx, depth);
}

function input(v: unknown, where: string): InputSpec {
  if (!isObj(v)) return bad(`${where} must be an object`);
  switch (v.type) {
    case 'url':
      onlyKeys(v, ['type', 'path', 'optional'], where);
      if ('path' in v) rx(v.path, `${where}.path`);
      break;
    case 'id':
      onlyKeys(v, ['type', 'pattern', 'optional'], where);
      rx(v.pattern, `${where}.pattern`);
      break;
    case 'text':
      onlyKeys(v, ['type', 'max', 'optional'], where);
      int(v.max, `${where}.max`, 1, 5000);
      break;
    case 'number':
      onlyKeys(v, ['type', 'min', 'max', 'optional'], where);
      for (const k of ['min', 'max'] as const) if (k in v && (typeof v[k] !== 'number' || !Number.isFinite(v[k] as number))) bad(`${where}.${k} must be a number`);
      break;
    default:
      return bad(`${where}.type must be url, id, text or number`);
  }
  if ('optional' in v) bool(v.optional, `${where}.optional`);
  return v as unknown as InputSpec;
}

/** Why the plan cannot run on THIS interpreter, or null. Reads only `minInterpreter` and `needs`, so a plan that uses newer steps is unavailable, not invalid. */
export function unavailableReason(raw: unknown): string | null {
  if (!isObj(raw)) return null;
  if (typeof raw.minInterpreter === 'number' && raw.minInterpreter > INTERPRETER_VERSION) return `needs interpreter ${raw.minInterpreter}`;
  if (Array.isArray(raw.needs)) {
    const known: readonly string[] = [...STEP_NAMES, ...CAPABILITIES];
    const missing = raw.needs.filter(n => typeof n === 'string' && !known.includes(n)).slice(0, 3);
    if (missing.length) return `needs ${missing.join(', ')}`;
  }
  return null;
}

function checkPlan2(raw: unknown): void {
  if (!isObj(raw)) return bad('plan must be an object');
  onlyKeys(raw, ['format', 'hosts', 'inputs', 'needs', 'minInterpreter', 'deny', 'limits', 'steps'], 'plan');
  if (raw.format !== 2) bad('format must be 2');
  if (!Array.isArray(raw.hosts) || !raw.hosts.length || raw.hosts.length > 8) bad('hosts must be 1..8 hostnames');
  const hosts = (raw.hosts as unknown[]).map(h => str(h, 'host', 253).toLowerCase());
  for (const h of hosts) {
    if (!publicHost(h)) bad(`host "${h}" is not a public hostname`);
    if (hostDenied(h)) bad(`host "${h}" is on the bundled denylist`);
  }
  if (!isObj(raw.inputs) || Object.keys(raw.inputs).length > 12) bad('inputs must be an object of up to 12');
  const inputs = new Set<string>();
  for (const [k, spec] of Object.entries(raw.inputs as Record<string, unknown>)) {
    name(k, 'input name');
    input(spec, `inputs.${k}`);
    inputs.add(k);
  }
  if ('minInterpreter' in raw) int(raw.minInterpreter, 'minInterpreter', 1, 1000);
  if ('needs' in raw) {
    if (!Array.isArray(raw.needs) || raw.needs.length > 20) bad('needs must be a list of up to 20');
    for (const n of raw.needs as unknown[]) str(n, 'needs entry', 40);
  }
  if ('deny' in raw) {
    if (!Array.isArray(raw.deny) || raw.deny.length > 40) bad('deny must be a list of up to 40 words');
    for (const x of raw.deny as unknown[]) str(x, 'deny word', 40);
  }
  if ('limits' in raw) {
    const l = raw.limits;
    if (!isObj(l)) return bad('limits must be an object');
    onlyKeys(l, ['steps', 'runMs', 'tabs'], 'limits');
    for (const k of ['steps', 'runMs', 'tabs'] as const) if (k in l) int(l[k], `limits.${k}`, 1, PLAN2_CAPS[k]);
  }
  if (!Array.isArray(raw.steps) || !raw.steps.length) return bad('steps must be a non-empty list');
  const ctx: Ctx = { ids: new Set(), inputs, vars: new Set(), hosts, used: new Set(), count: 0, posts: new Set(), v5: new Set(), v6: new Set() };
  for (const s of raw.steps as unknown[]) step(s, ctx, { each: 0, loop: 0 });
  if (ctx.v5.size && !(typeof raw.minInterpreter === 'number' && raw.minInterpreter >= SHOW_FOLLOW_SHOOT_INTERPRETER)) {
    bad(`${[...ctx.v5].join(', ')} need minInterpreter ${SHOW_FOLLOW_SHOOT_INTERPRETER} or higher`);
  }
  if (ctx.v6.size && !(typeof raw.minInterpreter === 'number' && raw.minInterpreter >= FRONT_INTERPRETER)) bad(`${[...ctx.v6].join(', ')} need minInterpreter ${FRONT_INTERPRETER} or higher`);
  // An older extension knows only the legacy names: with minInterpreter it reports "extension too old", not "invalid".
  const named = [...ctx.posts].find(e => !LEGACY_ENDPOINTS.includes(e));
  if (named && !(typeof raw.minInterpreter === 'number' && raw.minInterpreter >= NAMED_ENDPOINTS_INTERPRETER)) bad(`a post to "${named}" needs minInterpreter ${NAMED_ENDPOINTS_INTERPRETER} or higher`);
}

/** Checks one format-2 plan. Pure: ok, or the first reason it is not acceptable. */
export function validatePlan2(raw: unknown): { ok: true } | { ok: false; reason: string } {
  try { checkPlan2(raw); return { ok: true }; } catch (e) {
    if (e instanceof Bad) return { ok: false, reason: e.message };
    return { ok: false, reason: 'plan could not be checked' };
  }
}

export function effectiveLimits2(plan: Pick<Plan2, 'limits'>): { steps: number; runMs: number; tabs: number } {
  const l = plan.limits ?? {};
  return {
    steps: Math.min(l.steps ?? PLAN2_CAPS.steps, PLAN2_CAPS.steps),
    runMs: Math.min(l.runMs ?? PLAN2_CAPS.runMs, PLAN2_CAPS.runMs),
    tabs: Math.min(l.tabs ?? PLAN2_CAPS.tabs, PLAN2_CAPS.tabs),
  };
}

/** The magic-byte type of a downloaded file, or null. */
export function sniffFile(b: Uint8Array): { format: string; mime: string } | null {
  const at = (i: number) => b[i];
  const ascii = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to));
  if (b.length >= 8 && at(0) === 0x89 && ascii(1, 4) === 'PNG' && at(4) === 0x0d && at(5) === 0x0a && at(6) === 0x1a && at(7) === 0x0a) return { format: 'png', mime: 'image/png' };
  if (b.length >= 3 && at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return { format: 'jpg', mime: 'image/jpeg' };
  if (b.length >= 6 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) return { format: 'gif', mime: 'image/gif' };
  if (b.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return { format: 'webp', mime: 'image/webp' };
  if (b.length >= 5 && ascii(0, 5) === '%PDF-') return { format: 'pdf', mime: 'application/pdf' };
  return null;
}
