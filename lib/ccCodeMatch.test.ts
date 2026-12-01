import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchBySuffix, uniqueSuffixCard, codeSuffix } from './ccCodeMatch.ts';

const card = (id: number, cardNumber: string) => ({ id, cardNumber });
const sub = (code: string, ccId: number) => ({ code, ccId });

test('strips the leading ellipsis', () => {
  assert.equal(codeSuffix('…1234'), '1234');
});

test('unique suffix matches one card to one entry', () => {
  const r = matchBySuffix([card(1, '0000000011112222'), card(2, '0000000033334444')], [sub('…2222', 90), sub('…4444', 91)], s => s.code);
  assert.deepEqual(r.matches.map(m => [m.card.id, m.sub.ccId]), [[1, 90], [2, 91]]);
  assert.equal(r.ambiguous.length, 0);
});

test('two cards sharing the trailing digits are left unmatched', () => {
  const cards = [card(1, '1111111111115555'), card(2, '2222222222225555')];
  const r = matchBySuffix(cards, [sub('…5555', 90)], s => s.code);
  assert.equal(r.matches.length, 0);
  assert.equal(r.ambiguous.length, 1);
  assert.deepEqual(r.ambiguous[0].cards.map(c => c.id), [1, 2]);
});

test('two entries that both fit one card are not both given to it', () => {
  const r = matchBySuffix([card(1, '1111111111115555')], [sub('…5555', 90), sub('…5555', 91)], s => s.code);
  assert.equal(r.matches.length, 0);
  assert.equal(r.ambiguous.length, 2);
});

test('uniqueSuffixCard returns null for several hits', () => {
  const cards = [card(1, 'AAAA9999'), card(2, 'BBBB9999'), card(3, 'CCCC1111')];
  assert.equal(uniqueSuffixCard(cards, '…9999').card, null);
  assert.equal(uniqueSuffixCard(cards, '…9999').candidates, 2);
  assert.equal(uniqueSuffixCard(cards, '…1111').card?.id, 3);
  assert.equal(uniqueSuffixCard(cards, '').card, null);
});
