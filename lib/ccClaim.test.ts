import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claimCards, CLAIM_MARKER } from './ccClaim.ts';

type Row = { id: number; ccSubmittedAt: Date | null; ccReservationId: number | null };

// Mimics prisma updateMany({ where: { id, ccSubmittedAt: null, ccReservationId: null }, data }).
function fakeDb(rows: Row[]) {
  return {
    tryClaim: async (id: number) => {
      const row = rows.find(r => r.id === id);
      if (!row || row.ccSubmittedAt !== null || row.ccReservationId !== null) return false;
      row.ccReservationId = CLAIM_MARKER; // check and write with no await between, like one SQL statement
      return true;
    },
  };
}

test('two runs racing for the same cards each get a card at most once', async () => {
  const rows: Row[] = [1, 2, 3].map(id => ({ id, ccSubmittedAt: null, ccReservationId: null }));
  const db = fakeDb(rows);
  const [a, b] = await Promise.all([claimCards([1, 2, 3], db), claimCards([1, 2, 3], db)]);
  const all = [...a.claimed, ...b.claimed].sort();
  assert.deepEqual(all, [1, 2, 3]);
  assert.equal(new Set(all).size, 3);
});

test('submitted and already reserved cards are skipped', async () => {
  const rows: Row[] = [
    { id: 1, ccSubmittedAt: new Date(0), ccReservationId: 9 },
    { id: 2, ccSubmittedAt: null, ccReservationId: 7 },
    { id: 3, ccSubmittedAt: null, ccReservationId: null },
  ];
  const r = await claimCards([1, 2, 3], fakeDb(rows));
  assert.deepEqual(r, { claimed: [3], skipped: [1, 2] });
});
