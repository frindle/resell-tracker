// Pure: match the file's rows to the tracker's bank rows and say what an import would do. Never guesses a tie.
import { addDays } from '../books/dates.ts';
import { guessKind } from './csv.ts';
import { diffDays } from './dates.ts';
import { fits } from './rows.ts';
import { isBroadKey, storeKey } from './storeKey.ts';
import type { CatKind, CategoryRow, CheckReason, CsvRowIn, ImportCandidate, ImportPlan } from './types.ts';

const STOP = new Set(['the', 'and', 'inc', 'llc', 'com', 'www', 'pos', 'debit', 'card', 'purchase', 'payment']);
const BUSINESS = /reselling|business/i;
const MAX_GROUP = 8;

const words = (s: string) => (s.toLowerCase().match(/[a-z]{3,}/g) ?? []).filter(w => !STOP.has(w));
const gapOf = (date: string, c: ImportCandidate) => Math.min(Math.abs(diffDays(date, c.postedDate)), c.transactedDate ? Math.abs(diffDays(date, c.transactedDate)) : Infinity);

/** Name or alias, lowercase -> category. Names win over aliases. */
export function categoryIndex(categories: CategoryRow[]): Map<string, CategoryRow> {
  const m = new Map<string, CategoryRow>();
  for (const c of categories) m.set(c.name.toLowerCase(), c);
  for (const c of categories) for (const a of c.aliases) if (!m.has(a.toLowerCase())) m.set(a.toLowerCase(), c);
  return m;
}

/** Which of the file's two texts names the same store as the tracker row (statement first), or null. */
function sameStore(r: CsvRowIn, c: ImportCandidate): 'statement' | 'description' | null {
  const cw = words(c.desc);
  const hit = (t: string | null) => !!t && (storeKey(t) === c.key || words(t).some(w => cw.includes(w)));
  return hit(r.stmt) ? 'statement' : hit(r.desc) ? 'description' : null;
}

type Sol = { cand: ImportCandidate; rows: number[]; both: boolean };

export function planImport(i: {
  csv: CsvRowIn[]; flip: boolean | null; candidates: ImportCandidate[]; firstFeedDate: string | null;
  categories: CategoryRow[]; rules: { key: string; categoryId: number; source: 'user' | 'origin' }[];
  kindOverrides: Record<string, CatKind>;
}): ImportPlan {
  const { csv, candidates } = i;
  const active = csv.map((_, n) => n).filter(n => csv[n].category.trim() !== '');   // a row without a category is not counted anywhere

  // 2. sign: which way do the file's amounts line up with the tracker's?
  const dated = active.filter(n => csv[n].date != null && csv[n].amountCents != null && csv[n].amountCents !== 0);
  const byAbs = new Map<number, ImportCandidate[]>();
  const bySigned = new Map<number, ImportCandidate[]>();
  for (const c of candidates) {
    byAbs.set(Math.abs(c.amountCents), [...(byAbs.get(Math.abs(c.amountCents)) ?? []), c]);
    bySigned.set(c.amountCents, [...(bySigned.get(c.amountCents) ?? []), c]);
  }
  let same = 0, opposite = 0;
  for (const n of dated) {
    const r = csv[n];
    const near = (byAbs.get(Math.abs(r.amountCents!)) ?? []).filter(c => gapOf(r.date!, c) <= 3);
    if (near.some(c => c.amountCents === r.amountCents)) same++;
    if (near.some(c => c.amountCents === -r.amountCents!)) opposite++;
  }
  const flip = i.flip ?? opposite > same;
  const cents = (n: number) => (flip ? -csv[n].amountCents! : csv[n].amountCents!);

  // 5. categories
  const index = categoryIndex(i.categories);
  const cats = new Map<string, { name: string; kind: CatKind; group: string; rows: number; id: number | null }>();
  for (const n of active) {
    const name = csv[n].category.trim(), lc = name.toLowerCase();
    const have = cats.get(lc);
    if (have) { have.rows++; if (have.id == null && have.group === 'Imported' && csv[n].group) have.group = csv[n].group!; continue; }
    const old = index.get(lc);
    cats.set(lc, old
      ? { name: old.name, kind: old.kind, group: old.groupName, rows: 1, id: old.id }
      : { name, kind: (Object.hasOwn(i.kindOverrides, lc) ? i.kindOverrides[lc] : undefined) ?? guessKind(name, active.filter(m => csv[m].category.trim().toLowerCase() === lc && csv[m].amountCents != null).map(cents)), group: csv[n].group || 'Imported', rows: 1, id: null });
  }
  const catOf = (n: number) => cats.get(csv[n].category.trim().toLowerCase())!;

  // 3. rows older than the feed
  const cutoff = i.firstFeedDate ? addDays(i.firstFeedDate, -3) : null;
  const beforeFeed = dated.filter(n => cutoff != null && csv[n].date! < cutoff);
  const beforeSet = new Set(beforeFeed);
  const pool = dated.filter(n => !beforeSet.has(n));

  const done = new Set<number>();           // matched, ambiguous, skipped, split or listed in checkThese
  const used = new Set<number>();           // tracker rows taken
  const matches: ImportPlan['matches'] = [];
  const ambiguous: number[] = [];
  const skippedUser: number[] = [];
  const splits: ImportPlan['splits'] = [];
  const checkThese: ImportPlan['checkThese'] = [];
  const matchedBy = { statement: 0, description: 0 };
  const keyOf = new Map<number, string>();  // the tracker's own key for a settled row: the rule is learned on it
  const matchedKeys = new Set<string>();
  const check = (reason: CheckReason, csvIndexes: number[], txnId: number | null): void => { checkThese.push({ reason, csvIndexes: [...csvIndexes].sort((a, b) => a - b), txnId }); };

  // 4a. splits first (addenda 4 and 6): same day + same store + same account, adding up to exactly one unused tracker row
  const groups = new Map<string, number[]>();
  for (const n of pool) {
    const r = csv[n];
    const k = `${r.date}|${storeKey(r.stmt || r.desc)}|${r.account ?? ''}`;
    groups.set(k, [...(groups.get(k) ?? []), n]);
  }
  const ownBank = (m: number, not: ImportCandidate) => candidates.some(c => c.txnId !== not.txnId && c.amountCents === cents(m) && gapOf(csv[m].date!, c) <= 3 && sameStore(csv[m], c));
  const solsOf = (G: number[]): Sol[] => {
    const cs = candidates.filter(c => gapOf(csv[G[0]].date!, c) <= 3 && sameStore(csv[G[0]], c));
    const out: Sol[] = [];
    for (let mask = 3; mask < 1 << G.length; mask++) {
      const rows = G.filter((_, b) => mask & (1 << b));
      if (rows.length < 2) continue;
      const sum = rows.reduce((a, m) => a + cents(m), 0);
      if (!rows.every(m => Math.sign(cents(m)) === Math.sign(sum))) continue;
      for (const cand of cs) if (cand.amountCents === sum) out.push({ cand, rows, both: rows.every(m => ownBank(m, cand)) });
    }
    return out;
  };
  const covers = (sols: Sol[], G: number[]): Sol[][] => {
    const found: Sol[][] = [];
    const walk = (taken: Sol[]) => {
      if (found.length > 1) return;
      const left = G.filter(m => !taken.some(s => s.rows.includes(m)));
      if (!left.length) { found.push(taken); return; }
      for (const s of sols) {
        if (s.rows.includes(left[0]) && s.rows.every(m => left.includes(m)) && !taken.some(t => t.cand.txnId === s.cand.txnId)) walk([...taken, s]);
      }
    };
    walk([]);
    return found;
  };
  const planned: { G: number[]; sols: Sol[] }[] = [];
  for (const G of groups.values()) {
    if (G.length < 2) continue;
    if (G.length > MAX_GROUP) { check('too_big', G, null); G.forEach(m => done.add(m)); continue; }
    planned.push({ G, sols: solsOf(G) });
  }
  const claims = new Map<number, number>();   // how many groups could take a tracker row
  for (const p of planned) for (const t of new Set(p.sols.map(s => s.cand.txnId))) claims.set(t, (claims.get(t) ?? 0) + 1);

  const partsOf = (rows: number[]) => {
    const m = new Map<string, { categoryName: string; cents: number; kind: CatKind }>();
    for (const n of rows) {
      const c = catOf(n), have = m.get(c.name.toLowerCase());
      if (have) have.cents += cents(n); else m.set(c.name.toLowerCase(), { categoryName: c.name, cents: cents(n), kind: c.kind });
    }
    return [...m.values()];
  };
  const noTeach = new Set<number>();         // every row a split took or dropped, whatever became of it: a split teaches no store rule
  const applySplit = (s: Sol, G: number[]) => {
    const { cand, rows } = s;
    used.add(cand.txnId);
    rows.forEach(m => { done.add(m); noTeach.add(m); });
    G.filter(m => !rows.includes(m) && cents(m) === cand.amountCents).forEach(m => { done.add(m); noTeach.add(m); });   // the original full row of a parts-plus-original file: never counted twice
    // a lone file row outside the group that is the bank row's whole amount may be that same charge, unsplit
    const wholeElsewhere = pool.some(m => !G.includes(m) && cents(m) === cand.amountCents && gapOf(csv[m].date!, cand) <= 3 && sameStore(csv[m], cand));
    if (s.both || wholeElsewhere) return check('ambiguous_split', rows, cand.txnId);
    if (cand.userAssigned) return void skippedUser.push(...rows);
    if (cand.undecided) return check('undecided_row', rows, cand.txnId);
    const rest = partsOf(rows).filter(p => p.kind !== 'excluded');
    const restSum = rest.reduce((a, p) => a + Math.abs(p.cents), 0);
    if (!rest.length && cand.countedCents === 0) return;   // a wholly excluded split on a row that is not in the budget: nothing to do
    if (cand.countedCents !== 0 && restSum === Math.abs(cand.countedCents) && rest.every(p => fits(p.kind, p.cents))) {
      splits.push({ csvIndexes: [...rows].sort((a, b) => a - b), txnId: cand.txnId, parts: rest.map(p => ({ categoryName: p.categoryName, cents: p.cents })) });
      matchedBy[sameStore(csv[rows[0]], cand) ?? 'description']++;
    } else check('split_mismatch', rows, cand.txnId);
  };
  for (const { G, sols } of planned) {
    if (!sols.length) continue;
    const full = sols.length === 1 ? [sols] : covers(sols, G);
    const chosen = full.length === 1 && !full[0].some(s => (claims.get(s.cand.txnId) ?? 0) > 1) ? full[0] : null;
    if (chosen) { chosen.forEach(s => applySplit(s, G)); continue; }
    const rows = [...new Set(sols.flatMap(s => s.rows))];
    const txns = new Set(sols.map(s => s.cand.txnId));
    check('ambiguous_split', rows, txns.size === 1 ? [...txns][0] : null);
    rows.forEach(m => done.add(m));
  }

  // 4b. single rows, nearest dates first
  const byCents = new Map<number, number[]>();
  for (const n of pool) byCents.set(cents(n), [...(byCents.get(cents(n)) ?? []), n]);
  const keysOf = (n: number) => [storeKey(csv[n].desc), ...(csv[n].stmt ? [storeKey(csv[n].stmt!)] : [])];
  // Without a store match a lone row may still match when nothing else in the +/- 3 day window has its amount and it is not a round dollar figure.
  const onlyOne = (n: number, c: ImportCandidate) => Math.abs(c.amountCents) % 100 !== 0
    && (byCents.get(c.amountCents) ?? []).filter(m => gapOf(csv[m].date!, c) <= 3).length === 1
    && (bySigned.get(c.amountCents) ?? []).filter(x => gapOf(csv[n].date!, x) <= 3).length === 1;
  const settle = (n: number, c: ImportCandidate, by: 'statement' | 'description'): void => {
    const cat = catOf(n);
    if (!fitsRow(cat.kind, c)) return;
    used.add(c.txnId); done.add(n); keyOf.set(n, c.key);
    if (c.userAssigned) return void skippedUser.push(n);
    const excluded = cat.kind === 'excluded';
    if (c.undecided) { if (!excluded) check('undecided_row', [n], c.txnId); return; }
    if (c.countedCents === 0) { if (!excluded) check('tracker_conflict', [n], c.txnId); return; }
    if (excluded && BUSINESS.test(cat.name)) return check('tracker_conflict', [n], c.txnId);
    matches.push({ csvIndex: n, txnId: c.txnId, categoryName: cat.name });
    matchedBy[by]++;
    matchedKeys.add(c.key);
  };
  const fitsRow = (kind: CatKind, c: ImportCandidate) => c.undecided || c.countedCents === 0 || fits(kind, c.countedCents);

  const open = () => pool.filter(n => !done.has(n));
  for (let g = 0; g <= 3; g++) {
    const seen = new Set<number>();
    for (const n of open()) {
      if (done.has(n) || seen.has(n)) continue;
      const a = cents(n);
      const free = (bySigned.get(a) ?? []).filter(c => !used.has(c.txnId));
      if (!free.length) continue;
      const smallest = (m: number) => Math.min(...free.map(c => gapOf(csv[m].date!, c)));
      const R = (byCents.get(a) ?? []).filter(m => !done.has(m) && smallest(m) === g);
      if (!R.includes(n)) continue;
      R.forEach(m => seen.add(m));
      const T = free.filter(c => R.some(m => gapOf(csv[m].date!, c) <= g));
      if (R.length === 1) {
        const m = R[0];
        const hit = T.length === 1 ? T : T.filter(c => keysOf(m).includes(c.key));
        const by = hit.length === 1 ? sameStore(csv[m], hit[0]) : null;
        if (hit.length === 1 && (T.length > 1 ? true : by || onlyOne(m, hit[0]))) { settle(m, hit[0], by ?? 'description'); continue; }
      } else if (R.length === T.length && R.every(m => catOf(m) === catOf(R[0]))) {
        const rs = [...R].sort((x, y) => (csv[x].date! < csv[y].date! ? -1 : csv[x].date! > csv[y].date! ? 1 : x - y));
        const ts = [...T].sort((x, y) => (x.postedDate < y.postedDate ? -1 : x.postedDate > y.postedDate ? 1 : x.txnId - y.txnId));
        const bys = rs.map((m, k) => sameStore(csv[m], ts[k]));
        if (bys.every(Boolean)) { rs.forEach((m, k) => settle(m, ts[k], bys[k]!)); continue; }
      }
      for (const m of R) { ambiguous.push(m); done.add(m); }
    }
  }
  ambiguous.sort((a, b) => a - b);
  const unmatched = active.filter(n => !done.has(n) && !beforeSet.has(n));

  // 6. rules, learned from every row that is not part of a split or a check-these item
  const teaches = new Set(active);
  noTeach.forEach(n => teaches.delete(n));
  for (const c of checkThese) c.csvIndexes.forEach(n => teaches.delete(n));
  const byKey = new Map<string, number[]>();
  for (const n of active) {
    if (!teaches.has(n)) continue;
    const key = keyOf.get(n) ?? storeKey(csv[n].stmt || csv[n].desc);
    if (key === 'unknown' || isBroadKey(key)) continue;
    byKey.set(key, [...(byKey.get(key) ?? []), n]);
  }
  const newRules: ImportPlan['newRules'] = [];
  const changedRules: ImportPlan['changedRules'] = [];
  let keptUserRules = 0;
  for (const [key, rows] of byKey) {
    const tally = new Map<string, { cat: ReturnType<typeof catOf>; n: number }>();
    for (const n of rows) { const c = catOf(n), t = tally.get(c.name.toLowerCase()); if (t) t.n++; else tally.set(c.name.toLowerCase(), { cat: c, n: 1 }); }
    const { cat, n: top } = [...tally.values()].sort((a, b) => b.n - a.n)[0];
    const share = top / rows.length;
    const ok = cat.kind === 'excluded' ? share === 1 : share >= 2 / 3 && (rows.length >= 2 || matchedKeys.has(key));
    if (!ok) continue;
    const had = i.rules.find(r => r.key === key);
    if (had?.source === 'user') keptUserRules++;
    else if (had) { if (had.categoryId !== cat.id) changedRules.push({ key, categoryName: cat.name }); }
    else newRules.push({ key, categoryName: cat.name, rows: rows.length, share });
  }

  const newCategories = [...cats.values()].filter(c => c.id == null).map(c => ({ name: c.name, group: c.group, kind: c.kind, rows: c.rows }));
  return {
    flip, flipAuto: i.flip == null, vote: { same, opposite },
    matches: matches.sort((a, b) => a.csvIndex - b.csvIndex), ambiguous, unmatched, beforeFeed, skippedUser, newCategories, splits, checkThese, matchedBy,
    newRules, changedRules, keptUserRules,
    counts: {
      splits: splits.length, checkThese: checkThese.length, csvRows: csv.length, matched: matches.length, ambiguous: ambiguous.length, unmatched: unmatched.length,
      beforeFeed: beforeFeed.length, skippedUser: skippedUser.length, newCategories: newCategories.length, newRules: newRules.length, changedRules: changedRules.length,
    },
  };
}
