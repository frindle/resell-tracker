// Pragmas applied once to the app's SQLite connection. WAL lets page reads
// proceed while the background writers (auto-sync, email poll, sidecar
// results) hold the write lock; busy_timeout makes a writer wait instead of
// failing; synchronous=NORMAL is the recommended pairing with WAL.
export type PragmaRunner = (sql: string) => Promise<Record<string, unknown>[]>;

export async function applySqlitePragmas(run: PragmaRunner): Promise<string> {
  const rows = await run('PRAGMA journal_mode=WAL');
  await run('PRAGMA busy_timeout=5000');
  await run('PRAGMA synchronous=NORMAL');
  return String(rows[0]?.journal_mode ?? 'unknown');
}
