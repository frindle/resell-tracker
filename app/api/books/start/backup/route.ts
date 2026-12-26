import { withBooks } from '@/lib/books/api';
import { makeBackup } from '@/lib/books/start/service';

/** Saves a backup of the user's books records and answers with it as a file. Start clean needs its number (X-Backup-Id). */
export async function POST() {
  return withBooks(async userId => {
    const b = await makeBackup(userId);
    return new Response(b.body, { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="${b.name}"`, 'X-Backup-Id': String(b.id), 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' } });
  }, { allowDisabled: true });
}
