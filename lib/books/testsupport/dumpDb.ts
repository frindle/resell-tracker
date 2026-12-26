// Test-only: every row of every table (or the ones named), as one JSON string per table, to prove that a run changed nothing.
type Db = { $queryRawUnsafe: (sql: string) => Promise<unknown> };

export async function dumpDb(prisma: Db, skip: readonly string[] = []): Promise<Record<string, string>> {
  const tables = (await prisma.$queryRawUnsafe(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_prisma%' ORDER BY name`)) as { name: string }[];
  const out: Record<string, string> = {};
  for (const { name } of tables) {
    if (skip.includes(name)) continue;
    const rows = await prisma.$queryRawUnsafe(`SELECT * FROM "${name}" ORDER BY rowid`);
    out[name] = JSON.stringify(rows, (_k, v) => (typeof v === 'bigint' ? String(v) : v));
  }
  return out;
}
