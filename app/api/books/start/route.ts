import { withBooks } from '@/lib/books/api';
import { startCheck } from '@/lib/books/start/service';
import { openingTieOut } from '@/lib/books/start/tieoutService';

/** Read only: what an earlier trial left behind, and the saved opening next to the real figures. Works with the books off. */
export async function GET() {
  return withBooks(async userId => Response.json({ check: await startCheck(userId), tieOut: await openingTieOut(userId) }), { allowDisabled: true });
}
