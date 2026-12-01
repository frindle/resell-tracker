import { rename, unlink } from 'fs/promises';

/**
 * Produce a backup at `dest` without ever leaving a partial file there. `produce` writes to a temporary
 * path; only a finished file is renamed into place, so a crash or full disk cannot leave a truncated file
 * that the "already have today's backup" check would then trust. A failure removes the temp file and rethrows.
 */
export async function writeBackupAtomically(dest: string, produce: (tmpPath: string) => Promise<void>): Promise<void> {
  const tmp = `${dest}.tmp`;
  await unlink(tmp).catch(() => {}); // leftover from an earlier interrupted run
  try {
    await produce(tmp);
    await rename(tmp, dest);
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
}
