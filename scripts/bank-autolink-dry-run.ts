/**
 * Dry run of the bank matcher's auto paths against a real database. The database you name is opened READ-ONLY and
 * never written: it is copied (SQLite online backup) into a private temp folder, the matcher runs on that copy, and the
 * copy is deleted on exit. For each auto path (grouped by matchedBy and link kind) it prints how many links the run
 * would make and the bank-row ids, then the links the run would remove (only named-swap moves do), and then the same
 * for a second run, which should make and remove nothing. Prints ids only: no descriptions, amounts or names.
 *
 *   npm ci && npx prisma generate
 *   npm run books:autolink-dry-run -- /path/to/copy-of-live.db [--user 1]
 *
 * No network: the ledger address and key are cleared and fetch throws, so nothing outside the temp copy is touched; the
 * `prisma migrate deploy` child runs with CHECKPOINT_DISABLE=1, so it does not phone home either.
 *
 * Cleanup of earlier runs: at start, `autolink-dry-*` folders in the temp directory left by a run that was killed (SIGKILL) are
 * removed, but only a folder that holds this script's marker file (.autolink-dry), is owned by the current user, is a real
 * directory (not a link) and is older than this run. Nothing else in the temp directory is touched.
 */
import Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const argv = process.argv.slice(2);
const userAt = argv.indexOf('--user');
const userArg = userAt >= 0 ? Number(argv[userAt + 1]) : null;
const src = argv.find((a, i) => !a.startsWith('--') && (userAt < 0 || i !== userAt + 1));
if (!src || !existsSync(src) || (userAt >= 0 && !Number.isInteger(userArg))) {
  console.error('usage: npm run books:autolink-dry-run -- /path/to/db.sqlite [--user N]');
  process.exit(2);
}

const MARK = '.autolink-dry';
try {
  const me = process.getuid?.();
  const startedAt = Date.now();
  for (const d of readdirSync(tmpdir(), { withFileTypes: true })) {
    if (!d.isDirectory() || !d.name.startsWith('autolink-dry-')) continue;
    const old = path.join(tmpdir(), d.name);
    try {
      const st = lstatSync(old), mark = lstatSync(path.join(old, MARK));
      if (st.isDirectory() && !st.isSymbolicLink() && st.uid === me && mark.isFile() && st.mtimeMs < startedAt) rmSync(old, { recursive: true, force: true });
    } catch { /* no marker, not ours or already gone: leave it */ }
  }
} catch { /* an unreadable temp directory is not a reason to stop */ }
const dir = mkdtempSync(path.join(tmpdir(), 'autolink-dry-'));
writeFileSync(path.join(dir, MARK), '');
const copy = path.join(dir, 'copy.db');
// The copy holds private data: it goes however the run ends (an error, Ctrl-C, a closed pipe).
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(sig, () => process.exit(130));
let code = 0;
try {
  const source = new Database(src, { readonly: true, fileMustExist: true });
  let applied: string[] = [];
  try {
    const has = source.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_prisma_migrations'").get();
    if (has) applied = (source.prepare('SELECT migration_name AS n FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL').all() as { n: string }[]).map(r => r.n);
    await source.backup(copy);
  } finally { source.close(); }

  process.env.DATABASE_URL = `file:${copy}`;
  delete process.env.BLOOM_LEDGER_URL;
  delete process.env.BLOOM_LEDGER_TOKEN;
  globalThis.fetch = (async () => { throw new Error('dry run: no network'); }) as typeof fetch;

  const known = readdirSync('prisma/migrations', { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name);
  const missing = known.filter(n => !applied.includes(n));
  if (missing.length) {
    console.log(`the copy lacks ${missing.length} migration(s) of this checkout; applying them to the copy only`);
    execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: { ...process.env, CHECKPOINT_DISABLE: '1', PRISMA_HIDE_UPDATE_MESSAGE: '1' }, stdio: 'pipe' });
  }

  const { prisma } = await import('../lib/db.ts');
  const svc = await import('../lib/books/bank/service.ts');
  const users = userArg != null ? [userArg]
    : [...new Set((await prisma.bankAccount.findMany({ select: { userId: true } })).map(a => a.userId))].sort((a, b) => a - b);

  type Link = { id: number; txnId: number; kind: string; matchedBy: string };
  const snap = async (userId: number) => new Map((await prisma.bankMatch.findMany({ where: { userId }, select: { id: true, txnId: true, kind: true, matchedBy: true } })).map((l: Link) => [l.id, l]));
  const path_ = (l: Link) => `${l.matchedBy.startsWith('rule:') ? 'rule:*' : l.matchedBy} ${l.kind}`;
  const ALWAYS = ['auto:transfer transfer', 'auto:card_payment transfer', 'auto:card_payment card_payment', 'auto:precedent personal'];
  const show = (label: string, ls: Link[], always: string[]) => {
    const by = new Map<string, Set<number>>();
    for (const p of always) by.set(p, new Set());
    for (const l of ls) { const k = path_(l); if (!by.has(k)) by.set(k, new Set()); by.get(k)!.add(l.txnId); }
    for (const [k, ids] of [...by].sort(([a], [b]) => a.localeCompare(b))) {
      const n = ls.filter(l => path_(l) === k).length;
      console.log(`  ${label} ${k}: ${n} link(s)${ids.size ? `, bank rows ${[...ids].sort((a, b) => a - b).join(',')}` : ''}`);
    }
  };
  const status = async (userId: number) => new Map((await prisma.bankTransaction.findMany({ where: { userId }, select: { id: true, matchStatus: true } })).map((t: { id: number; matchStatus: string }) => [t.id, t.matchStatus]));

  for (const userId of users) {
    console.log(`user ${userId}`);
    for (const pass of [1, 2]) {
      const before = await snap(userId), st0 = await status(userId);
      const res = await svc.runMatching(userId);
      const after = await snap(userId), st1 = await status(userId);
      const added = [...after.values()].filter(l => !before.has(l.id));
      const removed = [...before.values()].filter(l => !after.has(l.id));
      const moved = [...st1].filter(([id, s]) => st0.get(id) !== s).length;
      console.log(` run ${pass}: ${added.length} link(s) added, ${removed.length} removed, ${moved} row status change(s); matcher says ${JSON.stringify(res)}`);
      show('add', added, pass === 1 ? ALWAYS : []);
      show('remove', removed, []);
    }
  }
  await prisma.$disconnect();
} catch (e) {
  console.error('dry run failed:', e instanceof Error ? e.message : e);
  code = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
process.exit(code);
