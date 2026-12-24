import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

// Same trick as cardcenter.test.ts: stub the `@/` imports lib/cardcenter.ts needs.
const hooks = `
const stubs = {
  '@/lib/db': 'export const getSetting = async () => null; export const upsertSetting = async () => {};',
  '@/lib/apiCallLog': 'export const loggedFetch = (_ctx, url, init) => globalThis.fetch(url, init);',
};
export async function resolve(specifier, context, next) {
  if (stubs[specifier]) return { url: 'data:text/javascript,' + encodeURIComponent(stubs[specifier]), shortCircuit: true };
  return next(specifier, context);
}
`;
register('data:text/javascript,' + encodeURIComponent(hooks));

const { ccApiFetch, uploadCommentFile, postReservationComment } = await import('./cardcenter.ts');
const { sendCardImages, sendImagesForCards, autoSendImages } = await import('./cardcenterImages.ts');
const { backfillCardImages, planLinks, BACKFILL_MAX_RESERVATIONS, BACKFILL_MAX_FAILS, RECEIPTS_FROM } = await import('./cardcenterImagesBackfill.ts');
import type { ImageCard, ImageDeps, SentPhoto } from './cardcenterImages.ts';
import type { BackfillDeps, UnlinkedPhoto, OrderCard } from './cardcenterImagesBackfill.ts';

// Made-up codes. Never real.
const CODE_A = '4111222233331234';
const CODE_B = '5999888877775678';
const auth = { userId: 1, email: 'a@b.c', password: 'pw' };

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };
const realFetch = globalThis.fetch;
const realWarn = console.warn;
let calls: Call[] = [];
let warnings: string[] = [];
let failUpload = false;
let failComment = false;
let nextFileId = 100;

const json = (body: unknown, status = 200, cookie?: string) => {
  const h = new Headers({ 'content-type': 'application/json' });
  if (cookie) h.append('set-cookie', cookie);
  return new Response(JSON.stringify(body), { status, headers: h });
};

function install() {
  calls = []; warnings = []; failUpload = false; failComment = false; nextFileId = 100;
  console.warn = (...a: unknown[]) => { warnings.push(a.join(' ')); };
  globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
    const url = String(input);
    const call: Call = { url, method: (init.method ?? 'GET').toUpperCase(), headers: { ...(init.headers as Record<string, string> | undefined) }, body: init.body };
    calls.push(call);
    if (url.endsWith('/Account/Login') && call.method === 'GET') {
      const h = new Headers({ 'content-type': 'text/html' });
      h.append('set-cookie', 'AF=a; path=/');
      return new Response('<script>window.token = {"requestToken":"t1"};</script>', { status: 200, headers: h });
    }
    if (url.endsWith('/Api/Account/Login')) return json({}, 200, 'SESS=s; path=/');
    if (url.endsWith('/Api/AntiforgeryTokens')) return json({ requestToken: 't2' });
    if (url.endsWith('/Api/Comments/Files')) return failUpload ? json({ title: 'boom' }, 500) : json({ id: `f${nextFileId++}` });
    if (/\/Api\/Reservations\/\d+\/Comments$/.test(url)) return failComment ? json({}, 500) : json({ id: 1 });
    return json({});
  }) as typeof fetch;
}
test.afterEach(() => { globalThis.fetch = realFetch; console.warn = realWarn; });

const uploads = () => calls.filter(c => c.url.endsWith('/Api/Comments/Files'));
const comments = () => calls.filter(c => /\/Comments$/.test(c.url) && !c.url.endsWith('/Files'));
const fileName = (c: Call) => ((c.body as FormData).get('file') as File).name;

const fails = new Map<number, number>();
function memDeps(cards: ImageCard[], bytesOf: (p: { id: number; filename: string }) => string = p => `fake-${p.filename}`): ImageDeps & { settings: Record<string, string>; sentRows: SentPhoto[]; hashes: Map<number, string>; order: string[] } {
  const settings: Record<string, string> = {};
  const sentRows: SentPhoto[] = [];
  const hashes = new Map<number, string>();
  const order: string[] = [];
  return {
    settings, sentRows, hashes, order,
    loadSent: async rid => sentRows.filter(r => r.reservationId === rid),
    recordSent: async rows => { order.push('record'); sentRows.push(...rows); },
    saveHash: async (id, h) => { hashes.set(id, h); },
    getSetting: async (_u, k) => (k in settings ? { value: settings[k] } : null),
    loadCards: async (_u, ids) => cards.filter(c => ids.includes(c.id)),
    readPhoto: async p => Buffer.from(bytesOf(p)),
    toJpeg: async b => b,
    markSent: async (ids, at) => { for (const c of cards) if (ids.includes(c.id)) c.ccImagesSentAt = at; },
    markFailed: async ids => { for (const id of ids) fails.set(id, (fails.get(id) ?? 0) + 1); },
  };
}
const photo = (id: number, orderId = 1) => ({ id, orderId, filename: `p${id}.jpg`, originalName: `IMG_${id}.heic`, mimeType: 'image/heic', rotation: 90 });
const card = (id: number, code: string, photos: number[], reservation = 7): ImageCard =>
  ({ id, cardNumber: code, ccReservationId: reservation, ccImagesSentAt: null, photos: photos.map(p => photo(p)) });

test('ccApiFetch leaves Content-Type to fetch for FormData but sets JSON otherwise', async () => {
  install();
  const fd = new FormData();
  fd.append('file', new Blob(['x']), 'a.jpg');
  await ccApiFetch(1, 'a@b.c', 'pw', '/Api/Ping', { method: 'POST', body: fd });
  await ccApiFetch(1, 'a@b.c', 'pw', '/Api/Ping', { method: 'POST', body: '{}' });
  const pings = calls.filter(c => c.url.endsWith('/Api/Ping'));
  assert.equal(pings[0].headers['Content-Type'], undefined);
  assert.equal(pings[1].headers['Content-Type'], 'application/json');
});

test('uploadCommentFile posts field "file" to /Api/Comments/Files and returns the id', async () => {
  install();
  const r = await uploadCommentFile(auth, { bytes: new Uint8Array([1, 2]), filename: '1234.jpg', mimeType: 'image/jpeg' });
  assert.equal(r.id, 'f100');
  const [u] = uploads();
  assert.equal(u.method, 'POST');
  assert.ok(u.body instanceof FormData);
  assert.equal(fileName(u), '1234.jpg');
  assert.equal(u.headers['Accept'], 'application/json');
  assert.equal(u.headers['Content-Type'], undefined);
});

test('postReservationComment body shape', async () => {
  install();
  await postReservationComment(auth, 7, 'Images attached.', ['f1', 'f2']);
  const [c] = comments();
  assert.ok(c.url.endsWith('/Api/Reservations/7/Comments'));
  assert.deepEqual(JSON.parse(c.body as string), { body: 'Images attached.', private: false, files: [{ id: 'f1' }, { id: 'f2' }] });
});

test('sends one comment per reservation; names and text carry last 4 only; no-photo cards skipped', async () => {
  install();
  const cards = [card(1, CODE_A, [1, 2]), card(2, CODE_B, [3]), card(3, '9000000000009999', [])];
  const r = await sendCardImages(auth, 7, cards, {}, memDeps(cards));
  assert.deepEqual(r.sent, [1, 2]);
  assert.deepEqual(r.skippedNoPhoto, [3]);
  assert.deepEqual(uploads().map(fileName), ['1234.jpg', '1234-2.jpg', '5678.jpg']);
  assert.equal(comments().length, 1);
  const c = JSON.parse(comments()[0].body as string);
  assert.equal(c.body, 'Card images: …1234, …5678');
  assert.equal(c.files.length, 3);
  const everything = JSON.stringify(calls.map(x => [x.url, x.body instanceof FormData ? fileName(x) : x.body])) + warnings.join('');
  for (const code of [CODE_A, CODE_B]) assert.ok(!everything.includes(code));
});

test('ccImagesSentAt makes a re-run a no-op; force overrides', async () => {
  install();
  const cards = [card(1, CODE_A, [1])];
  const deps = memDeps(cards);
  assert.deepEqual((await sendCardImages(auth, 7, cards, {}, deps)).sent, [1]);
  assert.ok(cards[0].ccImagesSentAt);
  calls = [];
  const again = await sendCardImages(auth, 7, cards, {}, deps);
  assert.deepEqual(again.sent, []);
  assert.deepEqual(again.alreadySent, [1]);
  assert.equal(calls.length, 0);
  assert.deepEqual((await sendCardImages(auth, 7, cards, { force: true }, deps)).sent, [1]);
});

test('a failing upload is reported, not stamped, never throws; auto-send leaves submit untouched', async () => {
  install();
  failUpload = true;
  const cards = [card(1, CODE_A, [1])];
  const deps = memDeps(cards);
  deps.settings.cc_send_images = 'true';
  const r = await autoSendImages(1, auth, [1], deps);
  assert.ok(!('disabled' in r));
  assert.deepEqual((r as { failed: number[] }).failed, [1]);
  assert.equal(cards[0].ccImagesSentAt, null);
  assert.equal(comments().length, 0);
  assert.ok(!warnings.join('').includes(CODE_A));
  // even a loader that explodes must not throw
  const boom = { ...deps, loadCards: async () => { throw new Error('db down'); } };
  const r2 = await autoSendImages(1, auth, [1], boom) as { error?: string };
  assert.match(r2.error!, /db down/);
});

test('a failing comment marks the group failed and unstamped', async () => {
  install();
  failComment = true;
  const cards = [card(1, CODE_A, [1])];
  const r = await sendCardImages(auth, 7, cards, {}, memDeps(cards));
  assert.deepEqual(r.failed, [1]);
  assert.equal(cards[0].ccImagesSentAt, null);
});

test('each failed send is counted once per card (backfill gives up at the cap)', async () => {
  install();
  fails.clear();
  failUpload = true;
  const cards = [card(1, CODE_A, [1]), card(2, CODE_B, [2])];
  await sendCardImages(auth, 7, cards, {}, memDeps(cards));
  failUpload = false;
  failComment = true;
  await sendCardImages(auth, 7, cards, {}, memDeps(cards));
  assert.deepEqual([fails.get(1), fails.get(2)], [2, 2]);
  failComment = false;
  await sendCardImages(auth, 7, cards, {}, memDeps(cards));
  assert.deepEqual([fails.get(1), fails.get(2)], [2, 2]); // a success adds nothing
});

test('auto-send is off unless cc_send_images is exactly "true"', async () => {
  install();
  const cards = [card(1, CODE_A, [1])];
  const deps = memDeps(cards);
  assert.deepEqual(await autoSendImages(1, auth, [1], deps), { disabled: true }); // unset
  deps.settings.cc_send_images = 'false';
  assert.deepEqual(await autoSendImages(1, auth, [1], deps), { disabled: true });
  assert.equal(calls.length, 0);
  deps.settings.cc_send_images = 'true';
  assert.deepEqual((await autoSendImages(1, auth, [1], deps) as { sent: number[] }).sent, [1]);
});

test('sendImagesForCards groups by reservation: one comment each', async () => {
  install();
  const cards = [card(1, CODE_A, [1], 7), card(2, CODE_B, [2], 8)];
  await sendImagesForCards(1, auth, [1, 2], {}, memDeps(cards));
  assert.equal(comments().length, 2);
});

// ---- backfill ----

function bfDeps(opts: { photos: UnlinkedPhoto[]; orderCards: OrderCard[]; cards: ImageCard[]; bytesOf?: (p: { id: number; filename: string }) => string }) {
  const base = memDeps(opts.cards, opts.bytesOf);
  const links: [number, number][] = [];
  const sleeps: number[] = [];
  const deps: BackfillDeps = {
    ...base,
    listUnlinkedPhotos: async () => opts.photos,
    listOrderCards: async () => opts.orderCards,
    linkPhoto: async (a, c) => { links.push([a, c]); const k = opts.cards.find(x => x.id === c); if (k) k.photos.push(photo(a)); },
    listBackfillCards: async () => opts.cards.filter(c => !c.ccImagesSentAt || (c.ccSubmittedAt! >= RECEIPTS_FROM && c.receipts?.length)),
    sleep: async ms => { sleeps.push(ms); },
  };
  base.settings.cc_email = 'a@b.c';
  base.settings.cc_password = 'pw';
  return { deps, links, sleeps };
}
const up = (attachmentId: number, o: Partial<UnlinkedPhoto> = {}): UnlinkedPhoto =>
  ({ attachmentId, orderId: 1, kind: 'gift_card', ocrGiftCardId: null, candidates: [], texts: [], ...o });

test('planLinks: via PhotoOcr.giftCardId (same order only) and via candidates', () => {
  const cards: OrderCard[] = [{ id: 1, orderId: 1, cardNumber: CODE_A }, { id: 2, orderId: 2, cardNumber: CODE_B }];
  const plan = planLinks([
    up(10, { ocrGiftCardId: 1 }),
    up(11, { candidates: ['4111 2222 3333 1234'] }),
    up(12, { ocrGiftCardId: 2 }),           // card is on another order: falls through, no candidates -> ambiguous
    up(13, { texts: ['PIN', CODE_A.slice(0, 8), CODE_A.slice(8)] }),
  ], cards);
  assert.deepEqual(plan.links, [
    { attachmentId: 10, cardId: 1 }, { attachmentId: 11, cardId: 1 }, { attachmentId: 13, cardId: 1 },
  ]);
  assert.equal(plan.ambiguous, 1);
});

test('planLinks never links receipt or unknown photos; several exact matches all link', () => {
  const cards: OrderCard[] = [{ id: 1, orderId: 1, cardNumber: CODE_A }, { id: 2, orderId: 1, cardNumber: CODE_A }];
  const plan = planLinks([
    up(20, { kind: 'receipt', ocrGiftCardId: 1, candidates: [CODE_A] }),
    up(21, { kind: 'unknown', candidates: [CODE_A] }),
    up(22, { kind: null, candidates: [CODE_A] }),
    up(23, { candidates: [CODE_A] }), // matches both cards: both link
  ], cards);
  assert.deepEqual(plan.links, [{ attachmentId: 23, cardId: 1 }, { attachmentId: 23, cardId: 2 }]);
  assert.equal(plan.ambiguous, 0);
});

test('planLinks follows the photo flag set by hand: card photo links whatever it was read as, receipt never', () => {
  const cards: OrderCard[] = [{ id: 1, orderId: 1, cardNumber: CODE_A }];
  const plan = planLinks([
    up(30, { kind: 'receipt', receipt: false, candidates: [CODE_A] }),
    up(31, { kind: 'gift_card', receipt: true, candidates: [CODE_A] }),
  ], cards);
  assert.deepEqual(plan.links, [{ attachmentId: 30, cardId: 1 }]);
});

test('backfill: dryRun returns counts and makes no fetch calls or writes', async () => {
  install();
  const cards = [card(1, CODE_A, []), card(2, CODE_B, [5]), card(3, '9000000000009999', [])];
  const { deps, links } = bfDeps({ photos: [up(10, { ocrGiftCardId: 1 })], orderCards: [{ id: 1, orderId: 1, cardNumber: CODE_A }], cards });
  const r = await backfillCardImages(1, { dryRun: true }, deps);
  assert.equal(calls.length, 0);
  assert.equal(links.length, 0);
  assert.deepEqual([r.reservations, r.cards, r.photos, r.noPhoto, r.ambiguous, r.linked], [1, 2, 2, 1, 0, 1]);
  assert.ok(!JSON.stringify(r).includes(CODE_A));
});

test('backfill: links, sends one comment per reservation, and a second run sends nothing', async () => {
  install();
  const cards = [card(1, CODE_A, [], 7), card(2, CODE_B, [5], 7)];
  const { deps, links } = bfDeps({ photos: [up(10, { ocrGiftCardId: 1 })], orderCards: [{ id: 1, orderId: 1, cardNumber: CODE_A }], cards });
  const r = await backfillCardImages(1, {}, deps);
  assert.deepEqual(links, [[10, 1]]);
  assert.equal(r.sentCards, 2);
  assert.equal(comments().length, 1);
  calls = [];
  const r2 = await backfillCardImages(1, {}, deps);
  assert.equal(calls.length, 0);
  assert.equal(r2.sentCards, 0);
});

test('backfill: per-run cap and 2s throttle; the rest go next run', async () => {
  install();
  const n = BACKFILL_MAX_RESERVATIONS + 3;
  const cards = Array.from({ length: n }, (_, i) => card(i + 1, `600000000000${String(1000 + i)}`, [i + 1], 100 + i));
  const { deps, sleeps } = bfDeps({ photos: [], orderCards: [], cards });
  const r = await backfillCardImages(1, {}, deps);
  assert.equal(comments().length, BACKFILL_MAX_RESERVATIONS);
  assert.equal(r.remainingReservations, 3);
  assert.equal(sleeps.length, BACKFILL_MAX_RESERVATIONS - 1);
  assert.ok(sleeps.every(s => s === 2000));
  const r2 = await backfillCardImages(1, {}, deps);
  assert.equal(r2.sentCards, 3);
});

test('backfill: one failing reservation does not stamp and does not stop the rest', async () => {
  install();
  const cards = [card(1, CODE_A, [1], 7), card(2, CODE_B, [2], 8)];
  const { deps } = bfDeps({ photos: [], orderCards: [], cards });
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) =>
    /Reservations\/7\/Comments$/.test(String(input)) ? json({}, 500) : origFetch(input as string, init)) as typeof fetch;
  const r = await backfillCardImages(1, {}, deps);
  assert.equal(r.sentCards, 1);
  assert.equal(r.failedCards, 1);
  assert.equal(cards[0].ccImagesSentAt, null);
  assert.ok(cards[1].ccImagesSentAt);
});

// ---- photo-level dedupe ----

const sentCard = (id: number, code: string, photos: number[], reservation = 7): ImageCard => card(id, code, photos, reservation);
const body = (i = 0) => JSON.parse(comments()[i].body as string) as { body: string; files: { id: string }[] };

test('two cards on one reservation sharing one photo: 1 upload, joint name, one comment listing both', async () => {
  install();
  const cards = [card(2, CODE_B, [1]), card(1, CODE_A, [1])];
  const deps = memDeps(cards);
  const r = await sendCardImages(auth, 7, cards, {}, deps);
  assert.equal(uploads().length, 1);
  assert.equal(fileName(uploads()[0]), '1234-5678.jpg');
  assert.equal(comments().length, 1);
  assert.equal(body().body, 'Card images: …5678, …1234');
  assert.deepEqual(r.photos, [{ attachmentId: 1, filename: '1234-5678.jpg', cards: ['…1234', '…5678'] }]);
  assert.equal(r.photosUploaded, 1);
  assert.deepEqual(r.sent.sort(), [1, 2]);
  assert.equal(deps.sentRows[0].cards, '…1234,…5678');
  assert.ok(deps.hashes.has(1));
});

test('the same bytes saved as two attachments upload once', async () => {
  install();
  const cards = [card(1, CODE_A, [1, 2])];
  const deps = memDeps(cards, () => 'same-bytes');
  const r = await sendCardImages(auth, 7, cards, {}, deps);
  assert.equal(uploads().length, 1);
  assert.equal(r.photosSkippedDup, 1);
  assert.equal(deps.sentRows.length, 2); // both attachments recorded
  // a later re-send (force off, card unstamped) finds the hash and uploads nothing
  cards[0].ccImagesSentAt = null;
  calls = [];
  const r2 = await sendCardImages(auth, 7, cards, {}, deps);
  assert.equal(uploads().length, 0);
  assert.equal(r2.photosAlreadySent, 1);
});

test('photo already sent, later card in it: text-only "(sent earlier)" comment, no upload', async () => {
  install();
  const cards = [card(1, CODE_A, [1]), card(2, CODE_B, [1]), card(3, '7000000000009012', [1])];
  const deps = memDeps(cards);
  await sendCardImages(auth, 7, cards.slice(0, 2), {}, deps);
  calls = [];
  const r = await sendCardImages(auth, 7, [cards[2]], {}, deps);
  assert.equal(uploads().length, 0);
  assert.equal(comments().length, 1);
  assert.equal(body().body, '…9012 is in 1234-5678.jpg (sent earlier)');
  assert.deepEqual(body().files, []);
  assert.deepEqual(r.sent, [3]);
  assert.ok(cards[2].ccImagesSentAt);
});

test('a photo covering two reservations is sent once to each', async () => {
  install();
  const cards = [card(1, CODE_A, [1], 7), card(2, CODE_B, [1], 8)];
  await sendImagesForCards(1, auth, [1, 2], {}, memDeps(cards));
  assert.equal(uploads().length, 2);
  assert.equal(comments().length, 2);
});

test('force re-sends an already sent photo', async () => {
  install();
  const cards = [card(1, CODE_A, [1])];
  const deps = memDeps(cards);
  await sendCardImages(auth, 7, cards, {}, deps);
  calls = [];
  await sendCardImages(auth, 7, cards, { force: true }, deps);
  assert.equal(uploads().length, 1);
  assert.equal(comments().length, 1);
});

test('nothing new and nothing earlier: no comment', async () => {
  install();
  const cards = [card(1, CODE_A, [])];
  await sendCardImages(auth, 7, cards, {}, memDeps(cards));
  assert.equal(calls.length, 0);
});

test('CcPhotoSend is written only after the comment succeeds', async () => {
  install();
  const cards = [card(1, CODE_A, [1])];
  const deps = memDeps(cards);
  failComment = true;
  const r = await sendCardImages(auth, 7, cards, {}, deps);
  assert.equal(deps.sentRows.length, 0);
  assert.equal(cards[0].ccImagesSentAt, null);
  assert.deepEqual(r.failed, [1]);
  failComment = false;
  await sendCardImages(auth, 7, cards, {}, deps);
  assert.equal(deps.sentRows.length, 1);
  assert.ok(cards[0].ccImagesSentAt);
});

test('last 4 only: file names, comment, CcPhotoSend.cards and logs', async () => {
  install();
  const cards = [card(1, CODE_A, [1]), card(2, CODE_B, [1])];
  const deps = memDeps(cards);
  failUpload = true;
  await sendCardImages(auth, 7, cards, {}, deps);
  failUpload = false;
  cards.forEach(c => { c.ccImagesSentAt = null; });
  await sendCardImages(auth, 7, cards, {}, deps);
  const everything = JSON.stringify(calls.map(x => [x.url, x.body instanceof FormData ? fileName(x) : x.body])) + warnings.join('') + JSON.stringify(deps.sentRows);
  for (const code of [CODE_A, CODE_B]) assert.ok(!everything.includes(code));
  assert.ok(deps.sentRows.every(r => /^(…\d{4})(,…\d{4})*$/.test(r.cards)));
});

test('backfill dry run counts distinct photos, not cards', async () => {
  install();
  const cards = [card(1, CODE_A, [1]), card(2, CODE_B, [1]), card(3, '7000000000009012', [2])];
  const { deps } = bfDeps({ photos: [], orderCards: [], cards });
  const r = await backfillCardImages(1, { dryRun: true }, deps);
  assert.deepEqual([r.reservations, r.cards, r.photos], [1, 3, 2]);
});

test('backfill dry run reads unhashed photos so the same picture counts once, and saves nothing', async () => {
  install();
  const cards = [card(1, CODE_A, [1]), card(2, CODE_B, [2]), card(3, '7000000000009012', [3])];
  const { deps } = bfDeps({ photos: [], orderCards: [], cards, bytesOf: p => (p.id === 3 ? 'other' : 'same-bytes') });
  const r = await backfillCardImages(1, { dryRun: true }, deps);
  assert.deepEqual([r.reservations, r.cards, r.photos], [1, 3, 2]);
  assert.equal((deps as unknown as { hashes: Map<number, string> }).hashes.size, 0);
  assert.equal(calls.length, 0);
});

test('planLinks never matches codes shorter than 8 and skips zero-match photos', () => {
  const cards: OrderCard[] = [{ id: 1, orderId: 1, cardNumber: '1234567' }, { id: 2, orderId: 1, cardNumber: CODE_B }];
  const plan = planLinks([
    up(30, { candidates: ['1234567'], texts: ['1234567'] }),
    up(31, { texts: ['nothing here'] }),
    up(32, { candidates: [CODE_B], linkedCardIds: [2] }), // already linked: no duplicate
  ], cards);
  assert.deepEqual(plan.links, []);
  assert.equal(plan.ambiguous, 2);
});

// ---- receipts ----

const receipt = photo;
const withReceipts = (c: ImageCard, receipts: ReturnType<typeof receipt>[], o: Partial<ImageCard> = {}): ImageCard => ({ ...c, receipts, ccSubmittedAt: RECEIPTS_FROM, ...o });
const sentFiles = () => Promise.all(uploads().map(async c => [fileName(c), await ((c.body as FormData).get('file') as File).text()]));
const commentText = (c: Call) => JSON.parse(c.body as string).body as string;

test('a receipt travels in the same comment as the card photos, once for all its cards', async () => {
  install();
  const cards = [withReceipts(card(1, CODE_A, [1]), [receipt(50)]), withReceipts(card(2, CODE_B, [2]), [receipt(50)])];
  const deps = memDeps(cards);
  const r = await sendCardImages(auth, 7, cards, {}, deps);
  assert.deepEqual(await sentFiles(), [['1234.jpg', 'fake-p1.jpg'], ['5678.jpg', 'fake-p2.jpg'], ['receipt-1234-5678.jpg', 'fake-p50.jpg']]);
  assert.equal(comments().length, 1);
  assert.equal(commentText(comments()[0]), 'Card images: …1234, …5678\nReceipt: …1234, …5678');
  assert.equal(JSON.parse(comments()[0].body as string).files.length, 3);
  assert.deepEqual([r.sent, r.failed, r.photosUploaded, r.receiptsSent, r.receiptsSkipped], [[1, 2], [], 2, 1, []]);
  assert.deepEqual(deps.sentRows.map(x => x.attachmentId), [1, 2, 50]);

  calls = [];
  assert.equal((await sendCardImages(auth, 7, cards, {}, deps)).receiptsSent, 0);
  assert.equal(calls.length, 0);
  // the manual button: any age, everything again
  for (const c of cards) c.ccSubmittedAt = new Date('2026-11-01');
  assert.equal((await sendImagesForCards(1, auth, [1, 2], { force: true }, deps)).receiptsSent, 1);
  assert.equal(uploads().length, 3);
});

test('a receipt that cannot be read or uploaded is reported and never holds up the photos', async () => {
  for (const [how, reason] of [['upload', 'upload failed'], ['read', 'could not be read']] as const) {
    install();
    fails.clear();
    const cards = [withReceipts(card(1, CODE_A, [1]), [receipt(50)])];
    const deps = memDeps(cards);
    if (how === 'read') deps.readPhoto = async p => { if (p.id === 50) throw new Error('gone'); return Buffer.from('x'); };
    if (how === 'upload') {
      const f = globalThis.fetch;
      globalThis.fetch = (async (u: unknown, init?: RequestInit) => {
        failUpload = init?.body instanceof FormData && (init.body.get('file') as File).name.startsWith('receipt-');
        return f(u as string, init);
      }) as typeof fetch;
    }
    const r = await sendCardImages(auth, 7, cards, {}, deps);
    assert.deepEqual([r.sent, r.failed, r.error, r.receiptsSent], [[1], [], undefined, 0], how);
    assert.deepEqual(r.receiptsSkipped, [{ attachmentId: 50, reason }]);
    assert.equal(commentText(comments()[0]), 'Card images: …1234');
    assert.equal(JSON.parse(comments()[0].body as string).files.length, 1);
    assert.equal(fails.size, 0);
    assert.deepEqual(deps.sentRows.map(x => x.attachmentId), [1]);
  }
});

test('a card with only a receipt still has no photo, but the receipt goes, once', async () => {
  install();
  const cards = [withReceipts(card(1, CODE_A, []), [receipt(50)])];
  const deps = memDeps(cards);
  const r = await sendCardImages(auth, 7, cards, {}, deps);
  assert.deepEqual([r.skippedNoPhoto, r.sent, r.receiptsSent], [[1], [], 1]);
  assert.equal(commentText(comments()[0]), 'Receipt: …1234');
  assert.equal(cards[0].ccImagesSentAt, null);
  calls = [];
  await sendCardImages(auth, 7, cards, {}, deps);
  assert.equal(calls.length, 0);
  // photos added later go as usual
  cards[0].photos.push(photo(1));
  assert.deepEqual((await sendCardImages(auth, 7, cards, {}, deps)).sent, [1]);
  assert.deepEqual((await sentFiles()).map(f => f[0]), ['1234.jpg']);
});

test('a failing comment reports the receipt, and it goes with the next send', async () => {
  install();
  failComment = true;
  const cards = [withReceipts(card(1, CODE_A, [1]), [receipt(50)])];
  const deps = memDeps(cards);
  const r = await sendCardImages(auth, 7, cards, {}, deps);
  assert.deepEqual([r.failed, r.receiptsSent, r.receiptsSkipped], [[1], 0, [{ attachmentId: 50, reason: 'the comment failed' }]]);
  assert.equal(deps.sentRows.length, 0);
  failComment = false;
  assert.equal((await sendCardImages(auth, 7, cards, {}, deps)).receiptsSent, 1);
});

test('backfill: a receipt added after the photos went is sent once, alone; cards from before the start day are left', async () => {
  install();
  const went = { ccImagesSentAt: new Date() };
  const cards = [
    withReceipts(card(1, CODE_A, [1], 81), [receipt(61)], went),
    withReceipts(card(2, CODE_B, [2], 82), [receipt(62)], { ...went, ccSubmittedAt: new Date(RECEIPTS_FROM.getTime() - 1) }),
    withReceipts(card(3, '9000000000009999', [3], 83), [receipt(63)], { ccSubmittedAt: new Date('2026-12-01') }), // its photos still go
  ];
  const { deps } = bfDeps({ photos: [], orderCards: [], cards });
  deps.listBackfillCards = async () => cards.filter(c => !c.ccImagesSentAt || c.receipts?.length); // the start day is checked here too
  const dry = await backfillCardImages(1, { dryRun: true }, deps);
  assert.deepEqual([dry.reservations, dry.cards, dry.photos, dry.receipts, dry.noPhoto], [2, 1, 1, 1, 0]);
  assert.equal(calls.length, 0);
  const r = await backfillCardImages(1, {}, deps);
  assert.deepEqual([r.receiptsSent, r.photosUploaded, r.failedCards], [1, 1, 0]);
  assert.deepEqual(await sentFiles(), [['receipt-1234.jpg', 'fake-p61.jpg'], ['9999.jpg', 'fake-p3.jpg']]);
  assert.deepEqual(comments().map(commentText), ['Receipt: …1234', 'Card images: …9999']);
  calls = [];
  const r2 = await backfillCardImages(1, {}, deps);
  assert.deepEqual([calls.length, r2.reservations, r2.receipts], [0, 0, 0]);
});

test('backfill: a receipt that keeps failing is given up on', async () => {
  install();
  const cards = [withReceipts(card(1, CODE_A, [1], 91), [receipt(71)], { ccImagesSentAt: new Date() })];
  const { deps } = bfDeps({ photos: [], orderCards: [], cards });
  failUpload = true;
  for (let i = 0; i < BACKFILL_MAX_FAILS + 2; i++) await backfillCardImages(1, {}, deps);
  assert.equal(uploads().length, BACKFILL_MAX_FAILS);
  assert.equal(warnings.length, BACKFILL_MAX_FAILS);
  assert.ok(!warnings.join().includes(CODE_A));
});
