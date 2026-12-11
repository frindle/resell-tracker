// Mutation-test only the production lines a pull request changed (report-only).
// Usage: node scripts/mutation-changed.mjs <base-ref>   (e.g. origin/main)
// For each changed lib/, app/ or sidecar/src/ .ts/.js file it finds the unit tests that mention the file,
// runs StrykerJS (command runner, so any node:test file works) with `mutate` limited to the changed line
// ranges, then writes the score and every surviving mutant to $GITHUB_STEP_SUMMARY.
// Budget knobs (env): MUTATION_BUDGET_MIN (default 12) total minutes, MUTATION_MAX_LINES (default 400) changed
// lines mutated; anything beyond either is listed as skipped in the summary, never silently dropped.
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { basename, join } from 'node:path';

const base = process.argv[2];
if (!base) { console.error('usage: mutation-changed.mjs <base-ref>'); process.exit(2); }
const budgetMs = Number(process.env.MUTATION_BUDGET_MIN || 12) * 60_000;
const maxLines = Number(process.env.MUTATION_MAX_LINES || 400);
const started = Date.now();
const out = 'reports/mutation';
const summaryFile = process.env.GITHUB_STEP_SUMMARY;
const lines = [];
const say = (s = '') => { lines.push(s); console.log(s); };
const flush = () => { if (summaryFile) appendFileSync(summaryFile, lines.join('\n') + '\n'); };

const isProd = (f) => /^(lib|app|sidecar\/src)\/.+\.(ts|js)$/.test(f)
  && !/\.(test|check)\.(ts|js)$/.test(f) && !/\.d\.ts$/.test(f) && !/\/testsupport\//.test(f);

// Changed line ranges per file from a zero-context diff against the merge base.
function changedRanges() {
  const diff = execFileSync('git', ['diff', '--unified=0', '--diff-filter=d', `${base}...HEAD`, '--', 'lib', 'app', 'sidecar/src'],
    { encoding: 'utf8', maxBuffer: 1 << 28 });
  const files = new Map();
  let cur = null;
  for (const l of diff.split('\n')) {
    if (l.startsWith('+++ ')) { const f = l.slice(4).replace(/^b\//, ''); cur = isProd(f) ? f : null; if (cur) files.set(cur, []); continue; }
    const m = cur && /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/.exec(l);
    if (!m) continue;
    const start = Number(m[1]); const n = m[2] === undefined ? 1 : Number(m[2]);
    if (n > 0) files.get(cur).push([start, start + n - 1]);
  }
  return [...files].filter(([, r]) => r.length);
}

// Unit tests: the files the root "test" script runs, plus sidecar test-*.js.
const rootTests = (() => {
  const script = JSON.parse(readFileSync('package.json', 'utf8')).scripts.test;
  return script.split(/\s+/).filter((t) => /\.test\.(ts|js)$/.test(t));
})();
const sidecarTests = readdirSync('sidecar').filter((f) => /^test(-.*)?\.js$/.test(f));
const stem = (f) => basename(f).replace(/\.(ts|js)$/, '');
const mentions = (testPath, f) => {
  const src = readFileSync(testPath, 'utf8');
  const name = stem(f);
  return ['/', "'", '"'].some((q) => ['', '.ts', '.js'].some((ext) => ["'", '"'].some((e) => src.includes(`${q}${name}${ext}${e}`))));
};
function commandFor(f) {
  if (f.startsWith('sidecar/')) {
    const t = sidecarTests.filter((x) => mentions(join('sidecar', x), f));
    return t.length ? { tests: t, command: `cd sidecar && ${t.map((x) => `node ${x}`).join(' && ')}` } : null;
  }
  const t = rootTests.filter((x) => mentions(x, f));
  return t.length ? { tests: t, command: `TZ=America/Los_Angeles node --experimental-strip-types --test ${t.join(' ')}` } : null;
}

const changed = changedRanges();
if (!changed.length) {
  say('## Mutation testing (changed lines)\n\nNo production lines changed (lib/, app/, sidecar/src/); nothing to mutate.');
  flush(); process.exit(0);
}
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const results = []; const skipped = []; let usedLines = 0; let idx = 0;
for (const [file, ranges] of changed) {
  const n = ranges.reduce((a, [s, e]) => a + e - s + 1, 0);
  const cmd = commandFor(file);
  if (!cmd) { skipped.push(`${file} (${n} lines): no unit test mentions this file`); continue; }
  const left = budgetMs - (Date.now() - started);
  if (usedLines + n > maxLines) { skipped.push(`${file} (${n} lines): over the ${maxLines}-line cap`); continue; }
  if (left < 60_000) { skipped.push(`${file} (${n} lines): time budget used up`); continue; }
  usedLines += n; idx++;
  const dir = `${out}/${idx}`;
  const conf = {
    testRunner: 'command',
    commandRunner: { command: cmd.command },
    mutate: ranges.map(([s, e]) => `${file}:${s}-${e}`),
    reporters: ['json', 'html', 'clear-text'],
    jsonReporter: { fileName: `${dir}/mutation.json` },
    htmlReporter: { fileName: `${dir}/mutation.html` },
    clearTextReporter: { allowColor: false, logTests: false },
    coverageAnalysis: 'off',
    thresholds: { high: 80, low: 60, break: null },
    tempDirName: `.stryker-tmp/${idx}`,
    cleanTempDir: true,
    timeoutMS: 10000,
    concurrency: Number(process.env.MUTATION_CONCURRENCY || Math.min(4, availableParallelism())),
  };
  const confFile = `${out}/stryker.${idx}.conf.json`;
  writeFileSync(confFile, JSON.stringify(conf, null, 2));
  console.log(`::group::stryker ${file} (${n} lines, tests: ${cmd.tests.join(' ')})`);
  const r = spawnSync('npx', ['stryker', 'run', confFile], { stdio: 'inherit', timeout: left });
  console.log('::endgroup::');
  let report = null;
  try { report = JSON.parse(readFileSync(`${dir}/mutation.json`, 'utf8')); } catch { /* no report */ }
  if (!report) { skipped.push(`${file} (${n} lines): stryker produced no report (exit ${r.status ?? r.signal})`); continue; }
  results.push({ file, report });
}

const tally = { Killed: 0, Timeout: 0, Survived: 0, NoCoverage: 0, other: 0 };
const survivors = [];
for (const { report } of results) {
  for (const [f, data] of Object.entries(report.files)) {
    for (const m of data.mutants) {
      if (m.status in tally) tally[m.status]++; else tally.other++;
      if (m.status === 'Survived' || m.status === 'NoCoverage') {
        survivors.push({ f, line: m.location.start.line, mutator: m.mutatorName, repl: String(m.replacement ?? '').replace(/\s+/g, ' ').slice(0, 120), status: m.status });
      }
    }
  }
}
const detected = tally.Killed + tally.Timeout;
const valid = detected + tally.Survived + tally.NoCoverage;
const score = valid ? ((detected / valid) * 100).toFixed(1) : 'n/a';
const mins = ((Date.now() - started) / 60000).toFixed(1);
say('## Mutation testing (changed lines, report-only)\n');
say(`**Score: ${score}%** (${detected} killed or timed out of ${valid} mutants; ${tally.Survived} survived, ${tally.NoCoverage} not covered). ${usedLines} changed lines mutated in ${mins} min. No threshold enforced yet.\n`);
if (survivors.length) {
  say('| File:line | Mutator | Replacement | Status |\n|---|---|---|---|');
  for (const s of survivors) say(`| ${s.f}:${s.line} | ${s.mutator} | \`${s.repl.replace(/\|/g, '\\|').replace(/`/g, "'")}\` | ${s.status} |`);
  say();
}
if (skipped.length) { say('Not mutated:\n'); for (const s of skipped) say(`- ${s}`); }
flush();
