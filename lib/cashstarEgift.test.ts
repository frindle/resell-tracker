import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validatePlanFile } from './stepPlan.ts';
import { checkInputs } from './plan2.ts';
import { isExtensionCommandType } from './extensionCommandTypes.ts';
import { scrubEgiftPayload, checkAmazonEgiftCommand, saveAmazonEgift, queueEgiftLinks, type EgiftDeps } from './amazonEgift.ts';
import { cashstarEgiftCommand, cashstarEgiftLinkMarkers, isCashstarEgiftLink, FETCH_CASHSTAR_EGIFT, CASHSTAR_KIND } from './cashstarEgift.ts';

// Synthetic values only.
const LINK = 'https://bestbuy.cashstar.com/gift-card/view/FAKETOKEN0001/';
const CARD = '1111 2222 3333 4444';
const PDF_B64 = Buffer.from('%PDF-1.4 test').toString('base64');
const planText = readFileSync(new URL('../config/plans.json', import.meta.url), 'utf8');

test('the plan validates, uses the lowest interpreter that has its steps, and FETCH_CASHSTAR_EGIFT maps to it', () => {
  const r = validatePlanFile(JSON.parse(planText));
  assert.ok(r.ok, r.ok ? '' : r.reason);
  if (!r.ok) return;
  const plan = r.file.plans2?.cashstarEgift;
  assert.ok(plan);
  assert.equal(plan.minInterpreter, 5);
  assert.deepEqual(plan.hosts, ['bestbuy.cashstar.com']);
  assert.equal(r.file.commands?.[FETCH_CASHSTAR_EGIFT], 'cashstarEgift');
  assert.equal(isExtensionCommandType(FETCH_CASHSTAR_EGIFT), true);
});

test('the plan takes the link only as a bestbuy.cashstar.com view url', () => {
  const plan = (JSON.parse(planText) as { plans: Record<string, { inputs: never }> }).plans.cashstarEgift;
  const ok = (link: string) => checkInputs(plan as never, { orderId: 1, linkId: 2, link }).ok;
  assert.equal(ok(LINK), true);
  for (const bad of ['http://bestbuy.cashstar.com/gift-card/view/X1/', 'https://bestbuy.cashstar.com/self_service/login/X1/', 'https://evil.example/gift-card/view/X1/', 'https://bestbuy.cashstar.com.evil.example/gift-card/view/X1/']) assert.equal(ok(bad), false, bad);
});

test('the card number is found with spaces, non-breaking spaces, line breaks (one box per group), hyphens or none', () => {
  type Step = { id: string; until?: { text?: string }; fields?: Record<string, { regex?: string }> };
  const steps = (JSON.parse(planText) as { plans: Record<string, { steps: Step[] }> }).plans.cashstarEgift.steps;
  // The extension compiles plan regexes with the 'i' flag and tests them against the page's innerText.
  const rx = (src: string | undefined) => new RegExp(String(src), 'i'); // nosemgrep
  const card = rx(steps.find(s => s.id === 'card')?.until?.text);
  const fields = steps.find(s => s.id === 'codes')?.fields;
  const num = rx(fields?.cardNumber?.regex);
  for (const shown of [CARD, '1111 2222 3333 4444', '1111\n2222\n3333\n4444', '1111-2222-3333-4444', '1111222233334444']) {
    const page = `Your gift card\n${shown}\nPIN\n5678`;
    assert.equal(card.test(page), true, JSON.stringify(shown));
    assert.equal(num.exec(page)?.[1], shown);
  }
  assert.equal(rx(fields?.pin?.regex).exec(`${CARD}\nPIN\n5678`)?.[1], '5678');
  // The same separator throughout: a 4-digit number on the line before (a year) is not glued onto the card number.
  assert.equal(num.exec(`Valid through\n2030\n${CARD}`)?.[1], CARD);
  assert.equal(card.test('1111 2222 3333 444'), false);
});

test('the open button is found as gift card, e-gift card (CashStar mails) or eGift card (Best Buy receipts)', () => {
  type Step = { id: string; until?: { any?: { text?: string }[] }; then?: { text?: string }[] };
  const steps = (JSON.parse(planText) as { plans: Record<string, { steps: Step[] }> }).plans.cashstarEgift.steps;
  const ready = steps.find(s => s.id === 'ready')?.until?.any?.map(c => new RegExp(String(c.text), 'i')) ?? []; // nosemgrep
  const click = new RegExp(String(steps.find(s => s.id === 'landing')?.then?.[0]?.text), 'i');
  for (const label of ['View your gift card', 'View My e-gift cards', 'View eGift Card', 'Reveal eGift card']) {
    assert.equal(ready.some(r => r.test(`Hello\n${label}\nPrint`)), true, label);
    assert.equal(click.test(label), true, label);
  }
  for (const label of ['Your Best Buy eGift Card', 'View regift cards']) assert.equal(click.test(label), false, label);
});

test('past the email form means the card number, or the view text once the form is gone', () => {
  type Cond = { text?: string; exists?: string; not?: Cond; any?: Cond[]; all?: Cond[] };
  const steps = (JSON.parse(planText) as { plans: Record<string, { steps: { id: string; until?: Cond }[] }> }).plans.cashstarEgift.steps;
  const until = steps.find(s => s.id === 'afterGate')?.until;
  assert.ok(until);
  // The extension's evaluator in small: text is a case-insensitive regex on the page text, exists a selector on the page.
  const holds = (c: Cond, page: { text: string; ids: string[] }): boolean =>
    c.any ? c.any.some(x => holds(x, page)) : c.all ? c.all.every(x => holds(x, page)) : c.not ? !holds(c.not, page)
      : c.exists ? page.ids.includes(c.exists) : new RegExp(String(c.text), 'i').test(page.text); // nosemgrep
  assert.equal(holds(until, { text: 'e-gift card security\nView your e-gift card', ids: ['#challenge-email'] }), false);
  assert.equal(holds(until, { text: 'View your e-gift card', ids: [] }), true);
  assert.equal(holds(until, { text: `Your gift card\n${CARD}`, ids: ['#challenge-email'] }), true);
});

test('the command is chrome, keys in fixed order; the link is scrubbed once finished', () => {
  const c = cashstarEgiftCommand(5, 9, LINK);
  assert.deepEqual([c.type, c.targetBrowser], ['FETCH_CASHSTAR_EGIFT', 'chrome']);
  assert.equal(c.payload, JSON.stringify({ orderId: 5, linkId: 9, link: LINK }));
  const out = scrubEgiftPayload(c.payload) as string;
  assert.deepEqual(JSON.parse(out), { orderId: 5, linkId: 9 });
  assert.ok(cashstarEgiftLinkMarkers(9).some(m => c.payload.includes(m)));
  assert.ok(cashstarEgiftLinkMarkers(9).some(m => out.includes(m)));
  assert.equal(cashstarEgiftLinkMarkers(9).some(m => cashstarEgiftCommand(5, 99, LINK).payload.includes(m)), false);
});

test('the email is in the payload only when there is one, after the link; markers and the scrub still work', () => {
  const email = 'someone@example.test';
  assert.equal(cashstarEgiftCommand(5, 9, LINK, null).payload, cashstarEgiftCommand(5, 9, LINK).payload);
  const c = cashstarEgiftCommand(5, 9, LINK, email);
  assert.equal(c.payload, JSON.stringify({ orderId: 5, linkId: 9, link: LINK, email }));
  assert.ok(cashstarEgiftLinkMarkers(9).some(m => c.payload.includes(m)));
  assert.deepEqual(JSON.parse(scrubEgiftPayload(c.payload) as string), { orderId: 5, linkId: 9 });
  const plan = (JSON.parse(planText) as { plans: Record<string, { inputs: never }> }).plans.cashstarEgift;
  assert.equal(checkInputs(plan as never, JSON.parse(c.payload)).ok, true);
  assert.equal(checkInputs(plan as never, { orderId: 5, linkId: 9, link: LINK, email: 'bad address@x' }).ok, false);
  const long = `${'a'.repeat(65)}@example.test`;   // valid for the app, too long for the plan input
  assert.equal(cashstarEgiftCommand(5, 9, LINK, long).payload, cashstarEgiftCommand(5, 9, LINK).payload);
  assert.equal(checkInputs(plan as never, JSON.parse(cashstarEgiftCommand(5, 9, LINK, long).payload)).ok, true);
});

test('a link without the trailing slash, or on another path, is not a CashStar link', () => {
  assert.equal(isCashstarEgiftLink(LINK), true);
  assert.equal(isCashstarEgiftLink(LINK.slice(0, -1)), false);
  assert.equal(isCashstarEgiftLink('https://www.amazon.com/gc/n/TESTID0001'), false);
});

const row = (over: Partial<{ type: string; payload: string | null; status: string }> = {}) => ({ type: FETCH_CASHSTAR_EGIFT, payload: cashstarEgiftCommand(5, 9, LINK).payload as string | null, status: 'running', ...over });
const data = (over: Record<string, unknown> = {}) => ({ orderId: 5, linkId: 9, cardNumber: CARD, pin: '1234', ...over });

function mk(o: { cmd?: ReturnType<typeof row> | null } = {}) {
  const commits: Parameters<EgiftDeps['commitCapture']>[0][] = [];
  const deps: EgiftDeps = {
    findCommand: async () => (o.cmd === undefined ? row() : o.cmd),
    orderVisibleTo: async () => true,
    findLink: async () => ({ status: 'pending', giftCardId: 77 }),
    saveFile: async (_i, _b, ext) => `stored${ext}`,
    commitCapture: async a => { commits.push(a); return a.giftCardId ?? 1; },
  };
  return { deps, commits };
}

test('the handler accepts a good result and refuses a wrong type, wrong ids and bad card fields', async () => {
  assert.equal(checkAmazonEgiftCommand(row(), data(), CASHSTAR_KIND), null);
  assert.ok(checkAmazonEgiftCommand(row({ type: 'FETCH_AMAZON_EGIFT' }), data(), CASHSTAR_KIND));
  assert.ok(checkAmazonEgiftCommand(row(), data({ orderId: 6 }), CASHSTAR_KIND));
  assert.ok(checkAmazonEgiftCommand(row(), data({ linkId: 10 }), CASHSTAR_KIND));
  const ok = mk();
  const a = await saveAmazonEgift(ok.deps, 1, 3, data(), [{ role: 'page', b64: PDF_B64 }], CASHSTAR_KIND);
  assert.ok(a.status < 400);
  assert.equal(ok.commits.length, 1);
  for (const d of [data({ cardNumber: '' }), data({ cardNumber: '<b>x</b>' }), data({ pin: 'a b!' }), data({ cardNumber: LINK })]) {
    const m = mk();
    const r = await saveAmazonEgift(m.deps, 1, 3, d, [], CASHSTAR_KIND);
    assert.ok(r.status >= 400);
    assert.equal(m.commits.length, 0);
    assert.ok(!JSON.stringify(r).includes('FAKETOKEN'));
  }
  // A CashStar result needs a CashStar command.
  const wrong = mk({ cmd: row({ type: 'FETCH_AMAZON_EGIFT' }) });
  assert.ok((await saveAmazonEgift(wrong.deps, 1, 3, data(), [], CASHSTAR_KIND)).status >= 400);
});

test('a link is queued once; a link with any earlier command (even a failed one) is not queued again', async () => {
  const queued: number[] = [];
  const history = new Set([3]);
  const pending = [{ id: 2, orderId: 9, link: LINK }, { id: 3, orderId: 9, link: LINK }];
  const run = () => queueEgiftLinks({ pending: async () => pending, isActive: async id => history.has(id), queue: async (_o, l) => { queued.push(l); history.add(l); } });
  assert.equal(await run(), 1);
  assert.equal(await run(), 0);
  assert.deepEqual(queued, [2]);
});

test('each gift card photo ends below the code and the PIN, not at the edge of the window', () => {
  type Shot = { id: string; do: string; to?: unknown; then?: Shot[] };
  const plans = (JSON.parse(planText) as { plans: Record<string, { steps: Shot[] }> }).plans;
  const flat = (s: Shot[]): Shot[] => s.flatMap(x => [x, ...flat(x.then ?? [])]);
  const shots = (plan: string) => flat(plans[plan].steps).filter(s => s.do === 'shoot');
  // CashStar: down to the PIN when one was read; the plain photo is only the fallback.
  assert.deepEqual(shots('cashstarEgift').map(s => s.to), [[{ label: 'PIN' }, { text: '{codes.pin}' }], undefined]);
  assert.deepEqual(shots('amazonEgift').map(s => s.to), [[{ selector: '#cardNumber2' }, { selector: '#pinContainer' }, { selector: '.gift-card-number > div' }]]);
});
