import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, stat, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeBackupAtomically } from './backupFile.ts';

test('a successful backup appears at the final path and no temp file remains', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bk-'));
  const dest = join(dir, 'resell-2026-01-01.db');
  await writeBackupAtomically(dest, async tmp => { await writeFile(tmp, 'data'); });
  assert.equal(await readFile(dest, 'utf8'), 'data');
  assert.deepEqual(await readdir(dir), ['resell-2026-01-01.db']);
});

test('a failure partway leaves no file at the dated path, so a retry the same day still runs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bk-'));
  const dest = join(dir, 'resell-2026-01-01.db');
  await assert.rejects(
    writeBackupAtomically(dest, async tmp => { await writeFile(tmp, 'trunc'); throw new Error('disk full'); }),
    /disk full/,
  );
  await assert.rejects(stat(dest));
  assert.deepEqual(await readdir(dir), []);
  await writeBackupAtomically(dest, async tmp => { await writeFile(tmp, 'good'); });
  assert.equal(await readFile(dest, 'utf8'), 'good');
});

test('a stale temp file from a killed run is replaced', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bk-'));
  const dest = join(dir, 'b.db');
  await writeFile(`${dest}.tmp`, 'stale');
  await writeBackupAtomically(dest, async tmp => { await writeFile(tmp, 'fresh'); });
  assert.equal(await readFile(dest, 'utf8'), 'fresh');
});
