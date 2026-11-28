// Gives an order's photo files back to the unassigned pool when the order is
// deleted. Deleting the order sets the rows' orderId to null (they rejoin the
// pool), but the files sit in <files>/<orderId>/ and the pool reads from the
// unassigned folder. Kept apart from lib/unassignedPhotos.ts, which imports the
// database, so it can be tested with a temp dir.
import { mkdir, rename } from 'fs/promises';
import { join } from 'path';

export async function movePhotosToPool(
  filenames: string[],
  orderId: number,
  dirs: { filesDir: string; unassignedDir: string },
  fs: { mkdir: typeof mkdir; rename: typeof rename } = { mkdir, rename },
): Promise<{ moved: string[]; missing: string[] }> {
  const moved: string[] = [];
  const missing: string[] = [];
  if (!filenames.length) return { moved, missing };
  await fs.mkdir(dirs.unassignedDir, { recursive: true });
  for (const name of filenames) {
    try {
      await fs.rename(join(dirs.filesDir, String(orderId), name), join(dirs.unassignedDir, name));
      moved.push(name);
    } catch (e) {
      // A file that is already gone must not stop the delete.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      missing.push(name);
    }
  }
  return { moved, missing };
}
