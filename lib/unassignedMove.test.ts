import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { movePhotosToPool } from './unassignedMove.ts';

test('an order\'s photo files move to the unassigned folder; a missing one is skipped', async () => {
  const filesDir = await mkdtemp(join(tmpdir(), 'photos-'));
  const unassignedDir = join(filesDir, 'unassigned');
  await mkdir(join(filesDir, '42'), { recursive: true });
  await writeFile(join(filesDir, '42', 'a.jpg'), 'photo-a');

  const r = await movePhotosToPool(['a.jpg', 'gone.jpg'], 42, { filesDir, unassignedDir });

  assert.deepEqual(r, { moved: ['a.jpg'], missing: ['gone.jpg'] });
  assert.equal(await readFile(join(unassignedDir, 'a.jpg'), 'utf8'), 'photo-a');
  await assert.rejects(access(join(filesDir, '42', 'a.jpg')));
});

test('an error other than a missing file is not swallowed', async () => {
  const fs = {
    mkdir: async () => undefined,
    rename: async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); },
  } as unknown as Parameters<typeof movePhotosToPool>[3];
  await assert.rejects(movePhotosToPool(['a.jpg'], 1, { filesDir: '/x', unassignedDir: '/x/u' }, fs), /denied/);
});
