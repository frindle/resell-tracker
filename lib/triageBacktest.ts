// Back-test of the paid triage model on rows already triaged: read-only. Re-fetches each message, builds the same stripped
// prompt as live triage, asks the queue for the paid model directly (paid_now) and compares enums. It writes nothing and
// reports ids and enums only: never a subject, sender, reason or field. No database import: the caller passes the rows
// and the I/O, so it runs against fakes in tests.
import type { PromptJob, PromptJobRequest } from './promptJobs.ts';

export type BacktestRow = { id: number; messageId: string; recommend: string | null; createdAt: Date };
export type BacktestLine = {
  id: number;
  original: string | null;
  primary: { recommend: string; category: string } | null;
  escalation: string | null;
  shadow: string | null;
  agrees: boolean | null;
  outcome: 'answered' | 'failed' | 'timeout';
};
export type BacktestResult = { sent: number; unavailable: number; answered: number; failed: number; timeout: number; lines: BacktestLine[] };
export type BacktestDeps = {
  fetchRaw: (messageId: string) => Promise<Buffer | null>;
  prepare: (raw: Buffer, messageId: string) => Promise<{ req: PromptJobRequest }>;
  submit: (req: PromptJobRequest) => Promise<{ id: string }>;
  get: (jobId: string) => Promise<PromptJob>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
};

const RECOMMENDS = ['ingest', 'ignore', 'review'];
const CATEGORIES = ['order', 'shipping', 'payment', 'bill', 'account', 'marketing', 'personal', 'other'];
const ESCALATIONS = ['not_needed', 'used', 'capped', 'off', 'failed', 'not_allowed'];
const pick = (v: unknown, allowed: readonly string[]): string | null => (typeof v === 'string' && allowed.includes(v) ? v : null);

/** Review rows first (newest first), then the newest others; failed rows are left out. At most n. */
export function selectBacktestRows<T extends { recommend: string | null; createdAt: Date }>(rows: readonly T[], n: number): T[] {
  const newest = (a: T, b: T) => b.createdAt.getTime() - a.createdAt.getTime();
  const review = rows.filter(r => r.recommend === 'review').sort(newest);
  const rest = rows.filter(r => r.recommend !== 'review').sort(newest);
  return [...review, ...rest].slice(0, Math.max(0, n));
}

/** One output line from a finished job: enums only. */
export function backtestLine(row: { id: number; recommend: string | null }, job: PromptJob): BacktestLine {
  const original = pick(row.recommend, RECOMMENDS);
  if (job.status !== 'done') return { id: row.id, original, primary: null, escalation: pick(job.escalation, ESCALATIONS), shadow: null, agrees: null, outcome: 'failed' };
  const r = (job.result && typeof job.result === 'object' ? job.result : {}) as Record<string, unknown>;
  const recommend = pick(r.recommend, RECOMMENDS);
  const category = pick(r.category, CATEGORIES);
  const sh = (r.shadow && typeof r.shadow === 'object' ? r.shadow : {}) as Record<string, unknown>;
  return {
    id: row.id, original,
    primary: recommend && category ? { recommend, category } : null,
    escalation: pick(job.escalation, ESCALATIONS),
    shadow: pick(sh.value, RECOMMENDS),
    agrees: typeof sh.agrees === 'boolean' ? sh.agrees : null,
    outcome: recommend && category ? 'answered' : 'failed',
  };
}

export async function runBacktest(rows: readonly BacktestRow[], deps: BacktestDeps, opts: { limit?: number; timeoutMs?: number; pollMs?: number } = {}): Promise<BacktestResult> {
  const picked = selectBacktestRows(rows, opts.limit ?? 120);
  const deadline = deps.now() + (opts.timeoutMs ?? 10 * 60_000);
  const out: BacktestResult = { sent: 0, unavailable: 0, answered: 0, failed: 0, timeout: 0, lines: [] };
  const jobs: { row: BacktestRow; jobId: string }[] = [];

  for (const row of picked) {
    if (deps.now() >= deadline) break;
    let raw: Buffer | null;
    try { raw = await deps.fetchRaw(row.messageId); } catch { raw = null; }
    if (!raw) { out.unavailable++; continue; }
    try {
      const { req } = await deps.prepare(raw, row.messageId);
      const job = await deps.submit({ ...req, ref: `bt:${row.id}`, fallback: 'paid', paid_now: true });
      jobs.push({ row, jobId: job.id });
      out.sent++;
    } catch {
      out.failed++;
      out.lines.push({ id: row.id, original: pick(row.recommend, RECOMMENDS), primary: null, escalation: null, shadow: null, agrees: null, outcome: 'failed' });
    }
  }

  let waiting = jobs;
  while (waiting.length) {
    const still: typeof waiting = [];
    for (const j of waiting) {
      let job: PromptJob | null = null;
      try { job = await deps.get(j.jobId); } catch { job = null; }
      if (job && (job.status === 'done' || job.status === 'failed')) {
        const line = backtestLine(j.row, job);
        out.lines.push(line);
        if (line.outcome === 'answered') out.answered++; else out.failed++;
      } else still.push(j);
    }
    waiting = still;
    if (!waiting.length) break;
    if (deps.now() >= deadline) {
      for (const j of waiting) {
        out.timeout++;
        out.lines.push({ id: j.row.id, original: pick(j.row.recommend, RECOMMENDS), primary: null, escalation: null, shadow: null, agrees: null, outcome: 'timeout' });
      }
      break;
    }
    await deps.sleep(opts.pollMs ?? 3000);
  }
  out.lines.sort((a, b) => a.id - b.id);
  return out;
}
