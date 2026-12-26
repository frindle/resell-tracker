// The better-sqlite3 adapter reports no bind limit, so Prisma assumes SQLite's old 999 and refuses any query it cannot
// split at that size (a nested `take`, `in` with an orderBy, count, groupBy, notIn): "query parameter limit exceeded".
// The bundled SQLite accepts 32,766.
export const SQLITE_MAX_BIND_VALUES = 32766;

type Info = { schemaName?: string; maxBindValues?: number; supportsRelationJoins: boolean };
type Connectable = { connect(): Promise<{ getConnectionInfo?(): Info }> };

export function raiseBindLimit<F extends Connectable>(factory: F): F {
  const connect = factory.connect.bind(factory);
  factory.connect = async () => {
    const db = await connect();
    const info = db.getConnectionInfo?.() ?? { supportsRelationJoins: false };
    db.getConnectionInfo = () => ({ ...info, maxBindValues: SQLITE_MAX_BIND_VALUES });
    return db;
  };
  return factory;
}
