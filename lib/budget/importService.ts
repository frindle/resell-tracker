// Origin CSV import: the browser parses the file; this checks the rows, matches them to bank rows and (on apply) stores
// category names, store rules and assignments. No cell text is stored or logged: a description is only echoed back in the response.
import { prisma } from '../db';
import { DAY_RE } from '../books/dates.ts';
import { applyStoreRules } from './applyRules.ts';
import { BudgetError } from './api.ts';
import { categoryIndex, planImport } from './importPlan.ts';
import { inChunks, loadSlices } from './load.ts';
import { storeKey } from './storeKey.ts';
import type { CatKind, CheckItem, CsvRowIn, ImportCandidate, ImportResponse } from './types.ts';

const MAX_ROWS = 20000;
const KINDS = ['spending', 'income', 'excluded'];

const text = (v: unknown, n: number, header: string): string => {
  if (typeof v !== 'string') throw new BudgetError(400, `row ${n}: ${header} is not text`);
  return v.slice(0, 200);
};
const optText = (v: unknown, n: number, header: string): string | null => (v == null ? null : text(v, n, header));

function validRows(raw: unknown): CsvRowIn[] {
  if (!Array.isArray(raw)) throw new BudgetError(400, 'rows must be a list');
  if (raw.length > MAX_ROWS) throw new BudgetError(413, `too many rows (most ${MAX_ROWS})`);
  return raw.map((x: unknown, k) => {
    const n = k + 1;
    if (x == null || typeof x !== 'object') throw new BudgetError(400, `row ${n}: not a row`);
    const r = x as Record<string, unknown>;
    if (r.date != null && !(typeof r.date === 'string' && DAY_RE.test(r.date))) throw new BudgetError(400, `row ${n}: date is not a date`);
    if (r.amountCents != null && !Number.isSafeInteger(r.amountCents)) throw new BudgetError(400, `row ${n}: amount is not a number`);
    if (r.account != null && !(typeof r.account === 'string' && /^a\d{1,4}$/.test(r.account))) throw new BudgetError(400, `row ${n}: account is not valid`);
    return {
      date: (r.date as string | null | undefined) ?? null, amountCents: (r.amountCents as number | null | undefined) ?? null, desc: text(r.desc, n, 'description'),
      stmt: optText(r.stmt, n, 'statement description'), category: text(r.category, n, 'category'),
      group: optText(r.group, n, 'group'), account: (r.account as string | null | undefined) ?? null,
    };
  });
}

function validKinds(raw: unknown): Record<string, CatKind> {
  if (raw == null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new BudgetError(400, 'kindOverrides must be an object');
  const out: Record<string, CatKind> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== 'string' || !KINDS.includes(v)) throw new BudgetError(400, 'kindOverrides has an unknown kind');
    out[k.toLowerCase()] = v as CatKind;
  }
  return out;
}

export async function runImport(userId: number, i: { rows: CsvRowIn[]; flip?: boolean | null; kindOverrides?: Record<string, CatKind>; dryRun: boolean; saveRules?: boolean }): Promise<ImportResponse> {
  const csv = validRows(i.rows);
  const kindOverrides = validKinds(i.kindOverrides);
  const flip = typeof i.flip === 'boolean' ? i.flip : null;
  const dryRun = i.dryRun !== false;

  const { rows: counted, categories, meta } = await loadSlices(userId);
  const countedOf = new Map(counted.map(r => [r.txnId, r.countedCents]));
  const accountIds = Object.keys(meta.accountNames).map(Number);
  const accounts = await prisma.bankAccount.findMany({ where: { userId, id: { in: accountIds } }, select: { id: true, creditCardId: true, ledgerAccountId: true } });
  const mapped = new Map(accounts.map(a => [a.id, a.creditCardId != null || a.ledgerAccountId != null]));
  const txns = await prisma.bankTransaction.findMany({
    where: { userId, bankAccountId: { in: accountIds }, matchStatus: { not: 'ignored' }, pending: false },
    select: { id: true, bankAccountId: true, postedDate: true, transactedDate: true, amountCents: true, description: true, matchStatus: true },
  });
  const userRows = await inChunks(txns.map(t => t.id), part => prisma.budgetTxn.findMany({ where: { userId, source: 'user', txnId: { in: part } }, select: { txnId: true } }));
  const byUser = new Set(userRows.map(r => r.txnId));
  const candidates: ImportCandidate[] = txns.map(t => ({
    txnId: t.id, accountId: t.bankAccountId, postedDate: t.postedDate, transactedDate: t.transactedDate, amountCents: t.amountCents,
    countedCents: countedOf.get(t.id) ?? 0, undecided: meta.mode === 'links' && (t.matchStatus === 'unmatched' || t.matchStatus === 'suggested'),
    desc: t.description, key: storeKey(t.description), userAssigned: byUser.has(t.id),
  }));
  const firstFeedDate = candidates.reduce<string | null>((m, c) => (m == null || c.postedDate < m ? c.postedDate : m), null);
  const rules = (await prisma.budgetStoreRule.findMany({ where: { userId }, select: { key: true, categoryId: true, source: true } }))
    .map(r => ({ key: r.key, categoryId: r.categoryId, source: r.source === 'user' ? 'user' as const : 'origin' as const }));

  const plan = planImport({ csv, flip, candidates, firstFeedDate, categories, rules, kindOverrides });
  if (!dryRun && flip == null && plan.vote.same === plan.vote.opposite) throw new BudgetError(400, 'sign or date format unclear');

  const kindByName = new Map<string, CatKind>(categories.map(c => [c.name.toLowerCase(), c.kind]));
  for (const c of plan.newCategories) kindByName.set(c.name.toLowerCase(), c.kind);
  const index = categoryIndex(categories);
  const byTxn = new Map(candidates.map(c => [c.txnId, c]));
  const item = (c: typeof plan.checkThese[number]): CheckItem => {
    const t = c.txnId == null ? null : byTxn.get(c.txnId);
    return {
      reason: c.reason,
      row: t ? { id: t.txnId, date: t.postedDate, amountCents: t.amountCents, countedCents: t.countedCents, description: t.desc, mapped: mapped.get(t.accountId) ?? false } : null,
      parts: c.csvIndexes.map(n => {
        const name = index.get(csv[n].category.trim().toLowerCase())?.name ?? csv[n].category.trim();
        return { categoryName: name, cents: Math.abs(csv[n].amountCents ?? 0), excluded: kindByName.get(name.toLowerCase()) === 'excluded' };
      }),
    };
  };

  const { matches, ambiguous, unmatched: _u, beforeFeed: _b, skippedUser: _s, splits: _p, checkThese, ...summary } = plan;
  const applied = dryRun ? null : await apply(userId, i.saveRules ? plan : { ...plan, newRules: [], changedRules: [] });
  return {
    dryRun,
    plan: {
      ...summary, checkThese: checkThese.map(item),
      sample: matches.slice(0, 20).map(m => ({ date: csv[m.csvIndex].date ?? '', amountCents: csv[m.csvIndex].amountCents ?? 0, desc: csv[m.csvIndex].desc, categoryName: m.categoryName })),
      ambiguousSample: ambiguous.slice(0, 10).map(n => ({ date: csv[n].date ?? '', amountCents: csv[n].amountCents ?? 0, desc: csv[n].desc })),
    },
    applied,
  };
}

type Wanted = { categoryId: number; amountCents: number | null };

async function apply(userId: number, plan: ReturnType<typeof planImport>): Promise<{ assigned: number; created: number; rules: number }> {
  // 1. categories: create the new ones after the existing, wake an archived one the file uses
  const before = await prisma.budgetCategory.findMany({ where: { userId } });
  const used = new Set([...plan.matches.map(m => m.categoryName), ...plan.splits.flatMap(s => s.parts.map(p => p.categoryName)), ...plan.newRules.map(r => r.categoryName), ...plan.changedRules.map(r => r.categoryName)].map(s => s.toLowerCase()));
  let sort = before.reduce((m, c) => Math.max(m, c.sort), 0);
  const created = await prisma.$transaction(async tx => {
    for (const c of before) if (c.archivedAt && used.has(c.name.toLowerCase())) await tx.budgetCategory.update({ where: { id: c.id }, data: { archivedAt: null } });
    for (const c of plan.newCategories) await tx.budgetCategory.create({ data: { userId, groupName: c.group, name: c.name, kind: c.kind, sort: ++sort } });
    return plan.newCategories.length;
  });
  const idOf = new Map((await prisma.budgetCategory.findMany({ where: { userId }, select: { id: true, name: true } })).map(c => [c.name.toLowerCase(), c.id]));
  const id = (name: string) => { const v = idOf.get(name.toLowerCase()); if (v == null) throw new BudgetError(500, 'category missing'); return v; };

  // 2. assignments and rules in one write; a row the user decided is never touched
  const work: { txnId: number; want: Wanted[] }[] = [
    ...plan.matches.map(m => ({ txnId: m.txnId, want: [{ categoryId: id(m.categoryName), amountCents: null }] })),
    ...plan.splits.map(s => ({ txnId: s.txnId, want: s.parts.map(p => ({ categoryId: id(p.categoryName), amountCents: Math.abs(p.cents) })) })),
  ];
  const { assigned, rules } = await prisma.$transaction(async tx => {
    let assigned = 0, rules = 0;
    for (const w of work) {
      const have = await tx.budgetTxn.findMany({ where: { userId, txnId: w.txnId } });
      if (have.some(h => h.source === 'user')) continue;
      const same = have.length === w.want.length && have.every(h => h.source === 'origin' && w.want.some(x => x.categoryId === h.categoryId && x.amountCents === h.amountCents));
      if (same) continue;
      await tx.budgetTxn.deleteMany({ where: { userId, txnId: w.txnId } });
      for (const x of w.want) await tx.budgetTxn.create({ data: { userId, txnId: w.txnId, categoryId: x.categoryId, amountCents: x.amountCents, source: 'origin' } });
      assigned++;
    }
    for (const r of [...plan.newRules, ...plan.changedRules]) {
      const categoryId = id(r.categoryName);
      const have = await tx.budgetStoreRule.findUnique({ where: { userId_key: { userId, key: r.key } } });
      if (have?.source === 'user' || have?.categoryId === categoryId) continue;
      await tx.budgetStoreRule.upsert({ where: { userId_key: { userId, key: r.key } }, create: { userId, key: r.key, categoryId, source: 'origin' }, update: { categoryId, source: 'origin' } });
      rules++;
    }
    return { assigned, rules };
  }, { timeout: 60000 });

  // 3. the new rules sort the rest
  const rest = await applyStoreRules(userId);
  return { assigned: assigned + rest.assigned, created, rules };
}
