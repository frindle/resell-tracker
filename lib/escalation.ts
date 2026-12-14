// Self-escalation: the app reports its own repeated parse failures to the home
// lab queue (POST /api/escalations), which may turn one into a fix task for a
// program or a person to pick up. Off unless ESCALATION_QUEUE_URL,
// ESCALATION_QUEUE_TOKEN and ESCALATION_REPO are all set.
//
// What leaves the app is safe by construction, not by redaction: a report holds
// a fixed signal name, a count, two calendar days and a "shape" of the text that
// failed. A shape keeps a word only when it is in VOCAB (plain notice words);
// every other token is replaced by its kind (<w>, <n>, <money>, <date>, <url>,
// <email>), so no name, address, order number, amount or link is ever in it.
// The queue scans each report again and refuses the whole POST if anything looks
// private. Pure except postEscalation, which takes fetch as an argument.
import { createHash } from 'node:crypto';

export const MAX_SHAPE_LINES = 40;
export const MAX_LINE_TOKENS = 24;
export const MAX_FIELD_CHARS = 160;

/** Words a shape may keep. Everything else becomes a placeholder. Lowercase, letters only. */
export const VOCAB = new Set(`
a about above accept accepted account action added address affected after all already an and any approve approved
are arrived as at attention available awaiting back balance be been before below box by can cancel canceled
cancelled cannot card carrier change changed check claim click close closed commitment commitments complete completed
confirm confirmation confirmed contact dashboard date day days deadline deal deals declined delivered delivery details
did do does due each email ending expire expired expires failed following for from has have hello help here hi hold
if in inbound invalid invoice is issue it item items label later limit link log login message missing more must need
needed needs new no not notice notification now number of on once open or order orders our out package packages paid
past payment payout pending per please portal price problem process processed product provide quantity reason
received receipt reduced refund rejected reminder removed reply request requested required requires resolve response
return returned review scan scanned see sent ship shipment shipped shipping should sign status still store submit
submitted support team thank thanks that the their there these this to today total track tracking unable until update
updated upload us verify was we were will with within you your
`.split(/\s+/).filter(Boolean));

const URL_RE = /^(?:https?:\/\/|www\.)\S+$/i;
const EMAIL_RE = /^\S+@\S+\.\S+$/;
const MONEY_RE = /^(?:[$€£¥]\s?\d[\d,]*(?:\.\d+)?|\d[\d,]*\.\d{2})$/;
const DATE_RE = /^(?:\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)$/;

export function kindOf(token: string, vocab: ReadonlySet<string> = VOCAB): string {
  if (URL_RE.test(token)) return '<url>';
  if (EMAIL_RE.test(token)) return '<email>';
  const bare = token.replace(/^[^\p{L}\p{N}$€£¥]+|[^\p{L}\p{N}]+$/gu, '');
  if (!bare) return '';
  if (MONEY_RE.test(bare)) return '<money>';
  if (DATE_RE.test(bare)) return '<date>';
  if (/\d/.test(bare)) return '<n>';
  const word = bare.toLowerCase();
  return vocab.has(word) ? word : '<w>';
}

/** One line of text as a shape: known words kept, the rest as placeholders, a run of one placeholder written once with "+". */
export function shapeOfLine(line: string, maxTokens = MAX_LINE_TOKENS, vocab: ReadonlySet<string> = VOCAB): string {
  const out: string[] = [];
  let afterGreeting = false;
  for (const token of String(line ?? '').split(/\s+/)) {
    let k = kindOf(token, vocab);
    if (!k) continue;
    // The word after a greeting is a name, whatever the keep list says ("Hello Will").
    if (afterGreeting && !k.startsWith('<')) k = '<w>';
    afterGreeting = /^(?:hello|hi|dear|hey)$/i.test(token.replace(/[^\p{L}]/gu, ''));
    const last = out[out.length - 1];
    if (k.startsWith('<') && last && (last === k || last === `${k}+`)) out[out.length - 1] = `${k}+`;
    else out.push(k);
    if (out.length >= maxTokens) break;
  }
  return out.join(' ');
}

/** The shape of a body: its first non-empty lines, each as shapeOfLine. */
export function shapeOfText(text: string, maxLines = MAX_SHAPE_LINES, vocab: ReadonlySet<string> = VOCAB): string {
  const lines: string[] = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const s = shapeOfLine(raw, MAX_LINE_TOKENS, vocab);
    if (!s) continue;
    lines.push(s);
    if (lines.length >= maxLines) break;
  }
  return lines.join('\n');
}

/** The same for the same parts, 16 hex characters: what the queue dedupes on. */
export function fingerprint(parts: readonly string[]): string {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 16);
}

export type EscalationClass = 'selector' | 'parse' | 'schema' | 'logic' | 'auth' | 'captcha' | 'money' | 'account' | 'policy' | 'rate-limit';

/** Where a fix belongs, from a static map in this repo (lib/escalationPointers.ts). The queue checks every part again. */
export type CodePointer = { files: string[]; fn?: string; step?: string; test?: string };

export type EscalationReport = {
  repo: string;
  component: string;
  error_class: EscalationClass;
  signal: string;
  fingerprint: string;
  count: number;
  first_day: string;
  last_day: string;
  fields: Record<string, string>;
  fixture?: { name: string; text: string };
  pointer?: CodePointer;
};

/** `kind` (optional) is a short lowercase word naming what the mail is; the caller has already checked it. */
export type UnparsedMail = { id: string; group: string; subject: string; body: string; day: string; kind?: string };

export const UNPARSED_SIGNAL = 'unparsed-group-mail';
/** Order mail whose subject says cancel but that is not the store's own plain stated cancel: not applied (later mail or triage settles it). */
export const UNCONFIRMED_CANCEL_SIGNAL = 'unconfirmed-cancel';

// First line of every sample. Whoever writes a parser from the sample has only the shape to go on, and the shape
// dropped case and punctuation: a pattern copied from it word for word misses the real mail ("Action Required: ...").
export const FIXTURE_LEGEND = 'Format: lower-cased, punctuation removed (the real text has both). <w> any word, <n> any token with a digit, '
  + '<money>, <date>, <url>, <email>; "+" means one or more.';

const ACTION_RE = /\b(?:action|attention|response|reply|update|verif\w*|confirm\w*)\s+(?:is\s+)?(?:required|needed)\b|\bplease\s+(?:confirm|verify|respond|reply|update|provide|upload|submit)\b/i;

/**
 * Counts mail from a known sender group that no parser recognized, per group and subject shape, each message once.
 * due() gives the reports whose count has grown since they were last sent; sent() records a successful send.
 */
export class UnparsedTally {
  private readonly rows = new Map<string, { group: string; subjectShape: string; action: boolean; ids: Set<string>; first: string; last: string; fixture: string; sentCount: number; kind?: string }>();
  private readonly maxRows: number;
  private readonly signal: string;

  /** `signal` names the kind of report and is part of the fingerprint; the default keeps the original behaviour. */
  constructor(maxRows = 50, signal = UNPARSED_SIGNAL) {
    this.maxRows = maxRows;
    this.signal = signal;
  }

  /** Counts one message. Returns the report's fingerprint, or null when the tally is full and the kind is new. */
  add(m: UnparsedMail): string | null {
    // A fixed name from the caller's own list; anything else is not passed on.
    const group = /^[a-z0-9-]{1,24}$/.test(m.group) ? m.group : 'other';
    const subjectShape = shapeOfLine(m.subject);
    const fp = fingerprint([this.signal, group, subjectShape]);
    let row = this.rows.get(fp);
    if (!row) {
      if (this.rows.size >= this.maxRows) return null;
      const bodyShape = shapeOfText(m.body);
      row = {
        group, subjectShape, kind: m.kind, action: ACTION_RE.test(`${m.subject}\n${m.body}`), ids: new Set(), first: m.day, last: m.day, sentCount: 0,
        fixture: `${FIXTURE_LEGEND}\nSender group: ${group}\nSubject: ${subjectShape}\n\n${bodyShape}\n`,
      };
      this.rows.set(fp, row);
    }
    row.ids.add(createHash('sha256').update(String(m.id)).digest('hex').slice(0, 16));
    if (m.day < row.first) row.first = m.day;
    if (m.day > row.last) row.last = m.day;
    return fp;
  }

  due(repo: string, component: string, max = 5): EscalationReport[] {
    const out: EscalationReport[] = [];
    for (const [fp, row] of this.rows) {
      if (row.ids.size <= row.sentCount) continue;
      out.push({
        repo, component, error_class: 'parse', signal: this.signal, fingerprint: fp,
        count: row.ids.size, first_day: row.first, last_day: row.last,
        fields: { sender_group: row.group, subject_shape: row.subjectShape.slice(0, MAX_FIELD_CHARS), asks_for_action: row.action ? 'yes' : 'no', ...(row.kind ? { ingest_kind: row.kind } : {}) },
        fixture: { name: `${this.signal === UNPARSED_SIGNAL ? 'unparsed' : this.signal === UNCONFIRMED_CANCEL_SIGNAL ? 'unconfirmed-cancel' : 'triage'}-${row.group}-${fp.slice(0, 8)}.txt`, text: row.fixture },
      });
      if (out.length >= max) break;
    }
    return out;
  }

  sent(report: EscalationReport): void {
    const row = this.rows.get(report.fingerprint);
    if (row) row.sentCount = Math.max(row.sentCount, report.count);
  }

  get size(): number {
    return this.rows.size;
  }
}

export type EscalationEnv = { url?: string; token?: string; repo?: string };
export const escalationEnv = (): EscalationEnv => ({ url: process.env.ESCALATION_QUEUE_URL, token: process.env.ESCALATION_QUEUE_TOKEN, repo: process.env.ESCALATION_REPO });
export type EscalationPost = { result: 'skipped' | 'ok' | 'rejected' | 'error'; status?: number };

/** One POST. "skipped" when the queue is not configured; never throws. A 4xx is "rejected": sending it again would not help. */
export async function postEscalation(report: EscalationReport, env: EscalationEnv = escalationEnv(), fetchFn: typeof fetch = fetch): Promise<EscalationPost> {
  if (!env.url || !env.token || !env.repo) return { result: 'skipped' };
  try {
    const res = await fetchFn(`${env.url.replace(/\/+$/, '')}/api/escalations`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(report),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) return { result: 'ok', status: res.status };
    return { result: res.status >= 400 && res.status < 500 ? 'rejected' : 'error', status: res.status };
  } catch {
    return { result: 'error' };
  }
}

/**
 * Sends what is due. `lines` is one log line per report (counts and fixed names only, never a subject or text);
 * `settled` holds the fingerprints of reports the queue took or refused. A rejected report is marked sent as well,
 * so the same refusal is not repeated on every run; an error stops the loop and is retried next time.
 */
export async function reportDue(tally: UnparsedTally, component: string, env: EscalationEnv = escalationEnv(), fetchFn: typeof fetch = fetch): Promise<{ lines: string[]; settled: Set<string> }> {
  const out = { lines: [] as string[], settled: new Set<string>() };
  if (!env.url || !env.token || !env.repo) return out;
  for (const report of tally.due(env.repo, component)) {
    const r = await postEscalation(report, env, fetchFn);
    if (r.result === 'ok' || r.result === 'rejected') {
      tally.sent(report);
      out.settled.add(report.fingerprint);
    }
    out.lines.push(`[escalation] component=${component} signal=${report.signal} group=${report.fields.sender_group} count=${report.count} result=${r.result}${r.status ? ` status=${r.status}` : ''}`);
    if (r.result === 'error') break;
  }
  return out;
}

/** Sends what is due and returns one log line per report. */
export async function reportUnparsed(tally: UnparsedTally, component: string, env: EscalationEnv = escalationEnv(), fetchFn: typeof fetch = fetch): Promise<string[]> {
  return (await reportDue(tally, component, env, fetchFn)).lines;
}

export const TRIAGE_SIGNAL = 'triage-needs-parser';
/** Mail triage left at recommend=review with no decision after a day: nobody and no fallback settled it. */
export const TRIAGE_REVIEW_SIGNAL = 'triage-review';

/** One needs_parser triage row with the text to shape. `kind` is the model's ingest_kind, already checked. */
export type TriageMail = { rowId: number; messageId: string; group: string; subject: string; body: string; day: string; kind?: string };

/**
 * Reports needs_parser rows (signal triage-needs-parser, one report per group and subject shape, counting distinct
 * messages) and returns the log lines and the row ids whose report the queue took or refused: only those may be
 * marked as reported. Nothing is sent, and nothing is done, unless the escalation env is set.
 */
export async function reportTriageNeedsParser(items: readonly TriageMail[], component: string, env: EscalationEnv = escalationEnv(), fetchFn: typeof fetch = fetch, signal: string = TRIAGE_SIGNAL): Promise<{ lines: string[]; doneRowIds: number[] }> {
  if (!env.url || !env.token || !env.repo) return { lines: [], doneRowIds: [] };
  const tally = new UnparsedTally(50, signal);
  const fps = new Map<number, string>();
  for (const m of items) {
    const fp = tally.add({ id: m.messageId, group: m.group, subject: m.subject, body: m.body, day: m.day, kind: m.kind });
    if (fp) fps.set(m.rowId, fp);
  }
  const { lines, settled } = await reportDue(tally, component, env, fetchFn);
  return { lines, doneRowIds: [...fps].filter(([, fp]) => settled.has(fp)).map(([id]) => id) };
}

/** An imported email the local cross-check read differently from the importer (kind, order number or amount). Shapes only, like the triage signals. */
export const CROSSCHECK_SIGNAL = 'email-crosscheck-mismatch';
