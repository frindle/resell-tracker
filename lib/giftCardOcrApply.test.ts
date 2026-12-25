import test from 'node:test';
import assert from 'node:assert/strict';
import { applyAcceptedCodes, codeShape, codeShapeFit, codeShapes, nearSavedCode, suggestionStanding, worthShowing, type ApplyDeps } from './giftCardOcrApply.ts';

// Made-up data. Attachments 1 and 2 are on this order; 99 is on another order.
function setup() {
  const links: [number, number][] = [];
  const cards: { id: number }[] = [];
  const attachments = new Map<number, { id: number; giftCardId: number | null }>([[1, { id: 1, giftCardId: null }], [2, { id: 2, giftCardId: null }]]);
  const deps: ApplyDeps = {
    existingCards: async () => [
      { cardNumber: 'AAAA-BBBB-CCCC-DDDD' },
      { cardNumber: 'EEEEFFFFGGGGHHHH', otherOrder: '112-0000001' },
    ],
    findAttachment: async id => attachments.get(id) ?? null,
    createCard: async () => { const c = { id: cards.length + 10 }; cards.push(c); return c; },
    linkAttachment: async (a, c) => { links.push([a, c]); },
  };
  return { deps, links, cards };
}
const code = (n: string, attachmentId?: number) => ({ cardNumber: n, merchant: 'Acme', value: 25, attachmentId });

test('accepted code links its source photo to the new card', async () => {
  const { deps, links } = setup();
  const r = await applyAcceptedCodes(deps, [code('1111222233334444', 1)]);
  assert.equal(r.created.length, 1);
  assert.deepEqual(links, [[1, 10]]);
});

test('another order\'s attachment is rejected: no card, no link', async () => {
  const { deps, links, cards } = setup();
  const r = await applyAcceptedCodes(deps, [code('1111222233334444', 99)]);
  assert.equal(r.created.length, 0);
  assert.equal(cards.length, 0);
  assert.equal(links.length, 0);
  assert.match(r.skipped[0].reason, /photo/);
});

test('a code already on this order or on another one is skipped, with the reason', async () => {
  const { deps, cards } = setup();
  const r = await applyAcceptedCodes(deps, [code('aaaa bbbb cccc dddd'), code('EEEE FFFF GGGG HHHH'), code('1111222233334444')]);
  assert.equal(cards.length, 1);
  assert.deepEqual(r.skipped.map(s => s.reason), ['already on this order', 'already on order #112-0000001']);
});

test('a suggestion saved on another order is flagged and never strong', () => {
  const known = new Map([['EEEEFFFFGGGGHHHH', 'order #112-0000001 (Acme)']]);
  assert.deepEqual(suggestionStanding('EEEEFFFFGGGGHHHH', 2, 2, known), { savedOn: 'order #112-0000001 (Acme)', strong: false });
  assert.deepEqual(suggestionStanding('1111222233334444', 2, 2, known), { savedOn: null, strong: true });
  assert.equal(suggestionStanding('1111222233334444', 1, 2, known).strong, false);
});

test('no attachmentId behaves as before; a photo yielding two codes links to both', async () => {
  const { deps, links } = setup();
  const r = await applyAcceptedCodes(deps, [code('1111222233334444'), code('5555666677778888', 2), code('9999000011112222', 2)]);
  assert.equal(r.created.length, 3);
  assert.deepEqual(links, [[2, 11], [2, 12]]);
});

test('a read shaped like none of its brands\' saved codes is shown, not pre-selected', () => {
  const shapes = new Map([['acme', new Set([codeShape('AB12CD34EF56GH78')])], ['beta', new Set([codeShape('1234567890123456789')])]]);
  assert.equal(codeShape('ab12-cd34 ef56-gh78'), '16a');
  assert.equal(codeShapeFit('DOORDASHGIFTCARD', ['Acme'], shapes), false); // card wording, no digits
  assert.equal(codeShapeFit('ZZ99YY88XX77WW66', ['Acme'], shapes), true);
  assert.equal(codeShapeFit('NQWGTRZYHBNTPFKX', ['Acme'], shapes), true); // a code that came out all letters
  assert.equal(codeShapeFit('6006491234567890123', ['Acme'], shapes), false); // card serial
  assert.equal(codeShapeFit('6006491234567890123', ['Acme', 'Beta'], shapes), true);
  assert.equal(codeShapeFit('6006491234567890123', ['Gamma'], shapes), null); // nothing saved to compare
  assert.equal(codeShapeFit('6006491234567890123', [], shapes), null);
  const known = new Map<string, string>();
  assert.equal(suggestionStanding('6006491234567890123', 2, 2, known, false).strong, false);
  assert.equal(suggestionStanding('ZZ99YY88XX77WW66', 2, 2, known, true).strong, true);
  assert.equal(suggestionStanding('ZZ99YY88XX77WW66', 2, 2, known, null).strong, true);
});

test('codeShapes: one set of shapes per brand, case and spacing ignored, blank codes skipped', () => {
  const shapes = codeShapes([
    { merchant: 'DoorDash', cardNumber: 'ABCD-1234 EFGH-5678' },
    { merchant: ' doordash ', cardNumber: 'WXYZ9876QRST4321' },
    { merchant: 'adidas', cardNumber: '1234567890123456789' },
    { merchant: 'Belk', cardNumber: null },
    { merchant: null, cardNumber: 'ABCD1234' },
  ]);
  assert.deepEqual([...shapes.keys()].sort(), ['adidas', 'doordash']);
  assert.deepEqual([...shapes.get('doordash')!], ['16a']);
  assert.deepEqual([...shapes.get('adidas')!], ['19d']);
});

test('worthShowing: card wording, zero-padded receipt numbers and off-shape reads are not codes', () => {
  assert.equal(worthShowing('TOREDEEMSCANTHEQ', null), false); // words joined, no digits
  assert.equal(worthShowing('0000000012345678901', null), false); // activation receipt line
  assert.equal(worthShowing('3124000011112222', false), false); // barcode digits, unlike saved codes
  assert.equal(worthShowing('AB12CD34EF56GH78', true), true);
  assert.equal(worthShowing('AB12CD34EF56GH78', null), true); // nothing saved to compare: shown
  assert.equal(worthShowing('NQWGTRZYHBNTPFKX', true), true); // all letters, few vowels, shaped like saved codes
  assert.equal(worthShowing('NQWGTRZYHBNTPFKX', null), false); // all letters with nothing saved to back it
  assert.equal(worthShowing('DOORDASHGIFTCARD', true), false); // wording, even at a code's length
  assert.equal(worthShowing('2025UBERGIFTCARD', true), false); // a number joined to wording
  assert.equal(worthShowing('GIFTCARDUSD12345', true), false);
  assert.equal(worthShowing('X123456789012345', true), true); // one letter in front is a code
});

test('nearSavedCode: a misread of a saved code points at it; a different code does not', () => {
  const saved = ['AB12-CD34-EF56-GH78', null, 'ZZ99YY88XX77WW66'];
  assert.equal(nearSavedCode('AB12CD34EF56GH78', saved), 'AB12CD34EF56GH78'); // exact
  assert.equal(nearSavedCode('A812CD34EF56GH7B', saved), 'AB12CD34EF56GH78'); // 2 characters off
  assert.equal(nearSavedCode('QR45ST67UV89WX01', saved), null); // another card
  assert.equal(nearSavedCode('A8I2C034EF5GGH7B', saved), null); // 5 off: too far to call it the same card
  assert.equal(nearSavedCode('1235', ['1234']), null); // short codes need an exact match
});
