import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validatePlanFile } from './stepPlan.ts';
import { checkInputs } from './plan2.ts';
import { isExtensionCommandType } from './extensionCommandTypes.ts';
import { isReviewCard } from './giftCardReview.ts';
import {
  amazonEgiftCommand, amazonEgiftPayloadPrefix, scrubEgiftPayload, checkAmazonEgiftCommand, saveAmazonEgift, FETCH_AMAZON_EGIFT, isAmazonEgiftLink, queueEgiftLinks, amazonEgiftLinkMarker, type EgiftDeps,
} from './amazonEgift.ts';

// Synthetic values only.
const LINK = 'https://www.amazon.com/gc/n/TESTID0001';
const CARD = 'TEST-1111-2222-3333';
const PIN = 'TP1234';
const PDF_B64 = Buffer.from('%PDF-1.4 test').toString('base64');
const planText = readFileSync(new URL('../config/plans.json', import.meta.url), 'utf8');

test('the plan validates and FETCH_AMAZON_EGIFT maps to it', () => {
  const r = validatePlanFile(JSON.parse(planText));
  assert.ok(r.ok, r.ok ? '' : r.reason);
  if (!r.ok) return;
  assert.ok(r.file.plans2?.amazonEgift);
  assert.equal(r.file.commands?.[FETCH_AMAZON_EGIFT], 'amazonEgift');
  assert.equal(isExtensionCommandType(FETCH_AMAZON_EGIFT), true);
});

test('the plan takes the link only as an amazon.com /gc/n/ url', () => {
  const plan = (JSON.parse(planText) as { plans: Record<string, { hosts: string[]; inputs: never }> }).plans.amazonEgift;
  const ok = (link: string) => checkInputs(plan, { orderId: 1, linkId: 2, link }).ok;
  assert.equal(ok(LINK), true);
  for (const bad of ['http://www.amazon.com/gc/n/TESTID0001', 'https://www.amazon.com/gp/css/order', 'https://evil.example/gc/n/TESTID0001', 'https://www.amazon.com.evil.example/gc/n/x']) assert.equal(ok(bad), false, bad);
});

test('the queue builds one command whose payload is the plan inputs, found by its order prefix', () => {
  const c = amazonEgiftCommand(5, 9, LINK);
  assert.deepEqual([c.type, c.targetBrowser], ['FETCH_AMAZON_EGIFT', 'chrome']);
  assert.deepEqual(JSON.parse(c.payload), { orderId: 5, linkId: 9, link: LINK });
  assert.ok(c.payload.startsWith(amazonEgiftPayloadPrefix(5)));
  assert.ok(!c.payload.startsWith(amazonEgiftPayloadPrefix(50)));
});

test('a finished command loses its link and keeps its ids; other payloads are untouched', () => {
  const out = scrubEgiftPayload(amazonEgiftCommand(5, 9, LINK).payload) as string;
  assert.deepEqual(JSON.parse(out), { orderId: 5, linkId: 9 });
  assert.ok(!out.includes('TESTID0001'));
  assert.equal(scrubEgiftPayload(null), null);
  assert.equal(scrubEgiftPayload('not json'), 'not json');
  assert.equal(scrubEgiftPayload('{"orderId":5}'), '{"orderId":5}');
});

const row = (over: Partial<{ type: string; payload: string | null; status: string }> = {}) => ({ type: FETCH_AMAZON_EGIFT, payload: amazonEgiftCommand(5, 9, LINK).payload as string | null, status: 'running', ...over });
const data = (over: Record<string, unknown> = {}) => ({ orderId: 5, linkId: 9, cardNumber: CARD, pin: PIN, ...over });

test('the result must match a running amazonEgift command', () => {
  assert.equal(checkAmazonEgiftCommand(row(), data()), null);
  assert.ok(checkAmazonEgiftCommand(null, data()));
  assert.ok(checkAmazonEgiftCommand(row({ status: 'done' }), data()));
  assert.ok(checkAmazonEgiftCommand(row({ type: 'RUN_PLAN' }), data()));
  assert.ok(checkAmazonEgiftCommand(row(), data({ orderId: 6 })));
  assert.ok(checkAmazonEgiftCommand(row(), data({ linkId: 10 })));
  assert.ok(checkAmazonEgiftCommand(row({ payload: scrubEgiftPayload(row().payload) }), data()));
});

type Opts = { link?: { status: string; giftCardId: number | null } | null; visible?: boolean; cmd?: ReturnType<typeof row> | null };
function mk(o: Opts = {}) {
  const commits: Parameters<EgiftDeps['commitCapture']>[0][] = [];
  const saved: string[] = [];
  const deps: EgiftDeps = {
    findCommand: async () => (o.cmd === undefined ? row() : o.cmd),
    orderVisibleTo: async () => o.visible ?? true,
    findLink: async () => (o.link === undefined ? { status: 'pending', giftCardId: 77 } : o.link),
    saveFile: async (_id, _b, ext) => { saved.push(ext); return `stored${ext}`; },
    commitCapture: async a => { commits.push(a); return a.giftCardId ?? 1; },
  };
  return { deps, commits, saved };
}

test('the endpoint fills the pending card: number, pin, page pdf, card id kept', async () => {
  const { deps, commits, saved } = mk();
  const a = await saveAmazonEgift(deps, 1, 3, data({ cardNumber: ` ${CARD.slice(0, 9)} ${CARD.slice(9)}` }), [{ role: 'page', b64: PDF_B64 }, { role: 'other', b64: PDF_B64 }]);
  assert.deepEqual(a, { status: 200, json: { ok: true, giftCardId: 77, files: 1 } });
  assert.deepEqual(saved, ['.pdf']);
  assert.equal(commits.length, 1);
  assert.deepEqual([commits[0].giftCardId, commits[0].linkId, commits[0].cardNumber, commits[0].pin], [77, 9, CARD, PIN]);
  assert.deepEqual(commits[0].files, [{ filename: 'stored.pdf', originalName: 'amazon-egift.pdf', mimeType: 'application/pdf' }]);
  // commitMgcpCapture sets codeSource null on that card, and a card with no codeSource is not held.
  assert.equal(isReviewCard({ codeSource: null }), false);
  assert.equal(isReviewCard({ codeSource: 'awaiting_code' }), true);
});

test('refusals save nothing', async () => {
  const html = [{ role: 'page', b64: Buffer.from('<html>').toString('base64') }];
  const cases: [string, Opts, Record<string, unknown>, { role: string; b64: string }[]][] = [
    ['no command', { cmd: null }, data(), []],
    ['other order', { visible: false }, data(), []],
    ['no link', { link: null }, data(), []],
    ['no pending card', { link: { status: 'pending', giftCardId: null } }, data(), []],
    ['captured', { link: { status: 'captured', giftCardId: 77 } }, data(), []],
    ['no number', {}, data({ cardNumber: '' }), []],
    ['junk number', {}, data({ cardNumber: '<b>x</b>' }), []],
    ['junk pin', {}, data({ pin: 'a b!' }), []],
    ['terms sentence as number', {}, data({ cardNumber: 'andtheePINlocatedonthebackofthiscard', pin: 'located' }), []],
    ['too few digits', {}, data({ cardNumber: 'ab123cd' }), []],
    ['pin without a digit', {}, data({ pin: 'located' }), []],
    ['page is not a pdf or image', {}, data(), html],
  ];
  for (const [name, o, d, f] of cases) {
    const { deps, commits } = mk(o);
    const a = await saveAmazonEgift(deps, 1, 3, d, f);
    assert.ok(a.status >= 400, name);
    assert.equal(commits.length, 0, name);
  }
});

test('the link never appears in any answer', async () => {
  const outs: unknown[] = [];
  const opts: Opts[] = [{}, { cmd: null }, { link: { status: 'captured', giftCardId: 77 } }, { visible: false }];
  for (const o of opts) outs.push(await saveAmazonEgift(mk(o).deps, 1, 3, data(), [{ role: 'page', b64: PDF_B64 }]));
  outs.push(await saveAmazonEgift(mk().deps, 1, 3, data({ cardNumber: LINK }), []));
  assert.ok(!JSON.stringify(outs).includes('TESTID0001'));
  assert.doesNotMatch(JSON.stringify(outs), /amazon\.com\/gc\//);
});

test('a retry queues a capture only for an amazon.com /gc/n/ link', () => {
  assert.equal(isAmazonEgiftLink(LINK), true);
  for (const l of ['https://www.costco.com/gc/n/TESTID0001', 'http://www.amazon.com/gc/n/TESTID0001', `${LINK}?x=1`, '']) assert.equal(isAmazonEgiftLink(l), false, l);
});

test('the plan reads the card on both issuers the gift link hands off to (activationspot, vcdelivery); a missing PIN is allowed', () => {
  const plan = (JSON.parse(planText) as { plans: { amazonEgift: { minInterpreter: number; hosts: string[]; steps: { id: string; follow?: boolean; until?: unknown; then?: unknown; fields?: Record<string, { selector: string }> }[] } } }).plans.amazonEgift;
  for (const h of ['activationspot.com', 'vcdelivery.com', 'www.vcdelivery.com']) assert.ok(plan.hosts.includes(h), h);
  const step = (id: string) => plan.steps.find((s) => s.id === id)!;
  const waits = JSON.stringify(step('card').until);
  assert.ok(waits.includes('#cardNumber2') && waits.includes('.gift-card-number > div'));
  // One branch per issuer: vcdelivery reads one code (no PIN) and says so; activationspot reads number and PIN.
  const branch = JSON.stringify(step('issuer'));
  assert.ok(branch.includes('.gift-card-number > div') && branch.includes('#pinContainer') && branch.includes('"issuer":"vcdelivery"'));
  assert.ok(!JSON.stringify((step('issuer') as unknown as { then: unknown }).then).includes('gift-card-pin'));
  // The click opens the card in a new tab: the run must follow it (interpreter 5).
  assert.equal(step('getCard').follow, true);
  assert.ok(plan.minInterpreter >= 5);
});

test('when the first click opens no tab, the plan clicks once more, only while the Amazon button is still there', () => {
  type S = { id: string; do: string; timeoutMs?: number; optional?: boolean; follow?: boolean; when?: unknown; then?: S[] };
  const steps = (JSON.parse(planText) as { plans: { amazonEgift: { steps: S[] } } }).plans.amazonEgift.steps;
  const ids = steps.map((s) => s.id);
  assert.deepEqual(ids.slice(ids.indexOf('getCard'), ids.indexOf('card') + 1), ['getCard', 'cardSoon', 'clickAgain', 'card']);
  const soon = steps.find((s) => s.id === 'cardSoon')!;
  assert.equal(soon.optional, true);
  assert.ok(soon.timeoutMs! <= 30_000);
  const again = steps.find((s) => s.id === 'clickAgain')!;
  assert.ok(JSON.stringify(again.when).includes('amazon\\\\.com/gc/') && JSON.stringify(again.when).includes('Get your gift card'));
  assert.equal(again.then!.length, 1);
  assert.equal(again.then![0].follow, true);
  // front: the window comes forward before the button is found, so the click lands where the button sits once shown.
  const getCard = steps.find((s) => s.id === 'getCard') as S & { front?: boolean };
  assert.equal(getCard.front, true);
  assert.equal((again.then![0] as S & { front?: boolean }).front, true);
  assert.ok((JSON.parse(planText) as { plans: { amazonEgift: { minInterpreter: number } } }).plans.amazonEgift.minInterpreter >= 6);
});

test('a card with a code and no PIN is saved', async () => {
  const { deps, commits } = mk();
  const a = await saveAmazonEgift(deps, 1, 3, data({ pin: null }), [{ role: 'page', b64: PDF_B64 }]);
  assert.equal(a.status, 200);
  assert.equal(commits[0].pin, null);
});

test('the ready and card waits bring the page to the person for a hand-cleared check (never solved by the plan)', () => {
  const plan = (JSON.parse(planText) as { plans: { amazonEgift: { steps: { id: string; show?: boolean; showAfterMs?: number; timeoutMs?: number }[] } } }).plans.amazonEgift;
  for (const id of ['ready', 'card']) {
    const s = plan.steps.find((x) => x.id === id)!;
    assert.equal(s.show, true, id);
    assert.ok(s.showAfterMs! > 0 && s.timeoutMs! >= 120_000, id);
  }
});

test('a PIN with spaces is joined before it is checked; a refused card logs its shape, never its value', async () => {
  const { deps, commits } = mk();
  assert.equal((await saveAmazonEgift(deps, 1, 3, data({ pin: 'TP 12 34' }), [{ role: 'page', b64: PDF_B64 }])).status, 200);
  assert.equal(commits[0].pin, 'TP1234');
  const logged: string[] = [];
  const orig = console.error; console.error = (m: unknown) => { logged.push(String(m)); };
  try { await saveAmazonEgift(mk().deps, 1, 3, data({ pin: 'PIN: 12' }), []); } finally { console.error = orig; }
  assert.ok(logged.some(l => l.includes('pin len=') && l.includes('other=1')));
  assert.ok(!logged.join().includes('12'.repeat(3)) && !logged.join().includes(CARD));
});

test('a vcdelivery card is one letter-heavy code with no PIN; activationspot keeps the four-digit rule; a PIN on vcdelivery is refused', async () => {
  const code = 'AbCdEfGhJkLm2n3P'; // 16 characters, 2 digits
  const { deps, commits } = mk();
  assert.equal((await saveAmazonEgift(deps, 1, 3, data({ cardNumber: 'AbCdEfGhJkLmNpQr', pin: null, issuer: 'vcdelivery' }), [{ role: 'page', b64: PDF_B64 }])).status, 200);
  assert.equal(commits[0].pin, null);
  assert.equal((await saveAmazonEgift(mk().deps, 1, 3, data({ cardNumber: code, pin: 'TP1234', issuer: 'vcdelivery' }), [])).status, 400);
  assert.equal((await saveAmazonEgift(mk().deps, 1, 3, data({ cardNumber: 'AbCdEfGhJkLmNpQr', pin: null }), [])).status, 400);
  assert.equal((await saveAmazonEgift(mk().deps, 1, 3, data({ cardNumber: 'short', pin: null, issuer: 'vcdelivery' }), [])).status, 400);
});

test('every pending link is queued at once, each once: a link with a capture waiting or running is skipped', async () => {
  const queued: number[][] = [];
  const pending = [{ id: 2, orderId: 9, link: LINK }, { id: 3, orderId: 9, link: LINK }, { id: 4, orderId: 9, link: LINK }];
  const n = await queueEgiftLinks({ pending: async () => pending, isActive: async id => id === 3, queue: async (o, l) => { queued.push([o, l]); } });
  assert.equal(n, 2);
  assert.deepEqual(queued, [[9, 2], [9, 4]]);
  assert.ok(amazonEgiftCommand(9, 3, LINK).payload.includes(amazonEgiftLinkMarker(3)));
  assert.equal(amazonEgiftCommand(9, 33, LINK).payload.includes(amazonEgiftLinkMarker(3)), false);
});

test('the plan captures the page as an image (shoot), not a pdf, and posts it', () => {
  const plan = JSON.parse(planText).plans.amazonEgift as { steps: { id: string; do: string; into?: string }[] };
  const page = plan.steps.find(x => x.id === 'page')!;
  assert.deepEqual([page.do, page.into], ['shoot', 'pageImg']);
  assert.equal((planText.match(/"from": "pageImg"/g) ?? []).length >= 2, true);
});

test('a jpeg page is stored as a jpg and handed to the face value read', async () => {
  const { deps, commits } = mk();
  const seen: unknown[] = [];
  deps.afterCapture = (o, g, img) => { seen.push([o, g, img]); };
  const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]).toString('base64');
  const a = await saveAmazonEgift(deps, 1, 3, data(), [{ role: 'page', b64: JPG }]);
  assert.equal(a.status, 200);
  assert.deepEqual(commits[0].files, [{ filename: 'stored.jpg', originalName: 'amazon-egift.jpg', mimeType: 'image/jpeg' }]);
  assert.deepEqual(seen, [[5, 77, { filename: 'stored.jpg', originalName: 'amazon-egift.jpg', mimeType: 'image/jpeg' }]]);
});
