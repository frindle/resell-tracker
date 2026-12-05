import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { applySqlitePragmas } from './sqlitePragmas.ts';

test('pragmas are applied to a fresh temporary database', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pragmas-'));
  const db = new Database(join(dir, 'fresh.db'));
  try {
    assert.equal(db.pragma('journal_mode', { simple: true }), 'delete');
    const mode = await applySqlitePragmas(async sql => {
      const stmt = db.prepare(sql);
      return stmt.reader ? (stmt.all() as Record<string, unknown>[]) : (stmt.run(), []);
    });
    assert.equal(mode, 'wal');
    assert.equal(db.pragma('journal_mode', { simple: true }), 'wal');
    assert.equal(db.pragma('busy_timeout', { simple: true }), 5000);
    assert.equal(db.pragma('synchronous', { simple: true }), 1); // NORMAL
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
