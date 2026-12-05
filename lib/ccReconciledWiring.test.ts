// Every route that rewrites a gift card's CardCenter ids (or adds a card) must forget the reconciled payments, so the next
// sync matches them again. The routes need a session and the CardCenter API, so this reads the source: the call must be
// imported and sit after the write it follows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const after = (s: string, write: string) => { const i = s.indexOf(write); assert.ok(i >= 0, `write not found: ${write}`); return s.slice(i); };

for (const [file, write] of [
  ['app/api/cardcenter/submit/route.ts', 'ccPurchasePrice: match.purchasePrice'],
  ['app/api/cardcenter/reserve/route.ts', 'ccGiftCardId: String(match.giftCard.id)'],
  ['app/api/cardcenter/fulfill-reservation/route.ts', 'ccGiftCardId: String(match.giftCard.id)'],
  ['app/api/extension/mgcp/route.ts', 'tx.giftCard.create'],
  ['app/api/extension/egift/route.ts', 'await prisma.giftCard.update({ where: { id: existing.id }'],
  ['app/api/cardcenter/waitlist/route.ts', 'await runWaitlistForUser(userId'],
] as const) {
  test(`${file} drops the reconciled payments after it writes`, () => {
    const s = src(file);
    assert.match(s, /import \{ dropReconciled \} from '@\/lib\/ccReconciledDb'/);
    assert.match(after(s, write), /await dropReconciled\(/);
  });
}
