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
const { answerCardIssues, openCardIssues } = await import('./cardcenterIssue.ts');
import type { IssueDeps } from './cardcenterIssue.ts';

// Made-up code. Never real.
const CODE = '4111222233331234';
const real = { fetch: globalThis.fetch, log: console.log, error: console.error };
let onCard: string[] = [];
let status = 'Reported';
let failNames: string[] = [];
let theirCode = CODE;
let printed = '';

function install() {
  onCard = []; status = 'Reported'; failNames = []; theirCode = CODE; printed = '';
  console.log = console.error = (...a: unknown[]) => { printed += a.join(' ') + '\n'; };
  const json = (body: unknown, code = 200, cookie?: string) => new Response(JSON.stringify(body), { status: code, headers: { 'content-type': 'application/json', ...(cookie ? { 'set-cookie': cookie } : {}) } });
  globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
    const url = String(input);
    const post = (init.method ?? 'GET').toUpperCase() === 'POST';
    if (url.endsWith('/Account/Login') && !post) return new Response('<script>window.token = {"requestToken":"t1"};</script>', { headers: { 'content-type': 'text/html', 'set-cookie': 'AF=a; path=/' } });
    if (url.endsWith('/Api/Account/Login')) return json({}, 200, 'SESS=s; path=/');
    if (url.endsWith('/Api/AntiforgeryTokens')) return json({ requestToken: 't2' });
    if (url.endsWith('/Api/GiftCards/77/Files')) {
      if (!post) return json(onCard.map((name, id) => ({ id, name })));
      const { name } = (init.body as FormData).get('file') as File;
      if (failNames.includes(name)) return json({ code: CODE }, 500);
      onCard.push(name);
      return json({ id: onCard.length, name });
    }
    if (url.endsWith('/Api/GiftCards/77')) return json({ id: 77, code: theirCode, titles: [{ investigationStatus: status }, {}] });
    return json({});
  }) as typeof fetch;
}
test.afterEach(() => { globalThis.fetch = real.fetch; console.log = real.log; console.error = real.error; });

function deps(): IssueDeps & { settings: Record<string, string> } {
  const settings: Record<string, string> = { cc_email: 'a@b.c', cc_password: 'pw', cc_send_images: 'true' };
  const pic = (id: number) => ({ id, orderId: 9, filename: `p${id}.jpg`, originalName: 'x.jpg', mimeType: 'image/jpeg', rotation: 0 });
  return {
    settings,
    getSetting: async (_u, k) => (k in settings ? { value: settings[k] } : null),
    upsertSetting: async (_u, k, v) => { settings[k] = v; },
    findCard: async (u, cc) => (u === 1 && cc === '77' ? { id: 5, orderId: 9 } : null),
    loadCards: async () => [{ id: 5, cardNumber: CODE, ccReservationId: 7, ccImagesSentAt: null, photos: [pic(1)], receipts: [pic(2)] }],
    readPhoto: async p => Buffer.from(p.filename),
    toJpeg: async b => b,
  };
}
const ask = (id = 'm1', userId = 1) => ({ id, userId, platform: 'Other', order: '', deadline: '', cardIssue: true as const, ccCardId: '77' });

test('a reported card gets its photo and receipt once, and stays in the digest until CardCenter clears it', async () => {
  install();
  const d = deps();
  await answerCardIssues([ask()], d);
  assert.deepEqual(onCard, ['card-1.jpg', 'receipt-2.jpg']);
  assert.deepEqual(await openCardIssues(1, new Date(), d), [{ orderId: 9, files: 2 }]);
  onCard = [];
  await answerCardIssues([ask()], d);
  assert.deepEqual(onCard, [], 'the same mail is handled once');
  assert.deepEqual(await openCardIssues(1, new Date(Date.now() + 4 * 86_400_000), d), []);
  status = 'Resolved';
  assert.deepEqual(await openCardIssues(1, new Date(), d), []);
  assert.ok(!(printed + JSON.stringify(d.settings)).includes(CODE));
});

test('nothing is sent when a person already added a file, the setting is off, the card is not reported, or it is not ours', async () => {
  for (const change of [
    () => { onCard = ['mine.png']; },
    (d: ReturnType<typeof deps>) => { d.settings.cc_send_images = 'false'; },
    () => { status = 'None'; },
  ]) {
    install();
    const d = deps();
    change(d);
    const before = [...onCard];
    await answerCardIssues([ask()], d);
    assert.deepEqual(onCard, before);
  }
  install();
  await answerCardIssues([ask('m1', 2)], deps());
  assert.deepEqual(onCard, []);
});

test('a card that ends differently at CardCenter gets no files, but stays in the digest', async () => {
  install();
  theirCode = '4111222233339999';
  const d = deps();
  await answerCardIssues([ask()], d);
  assert.deepEqual(onCard, []);
  assert.deepEqual(await openCardIssues(1, new Date(), d), [{ orderId: 9, files: 0 }]);
  assert.ok(!printed.includes(theirCode));
});

test('a failed file is tried again, at most twelve times, without sending the other one twice or printing the code', async () => {
  install();
  const d = deps();
  failNames = ['receipt-2.jpg'];
  await answerCardIssues([ask()], d);
  await answerCardIssues([ask()], d);
  assert.deepEqual(onCard, ['card-1.jpg']);
  failNames = [];
  await answerCardIssues([ask()], d);
  assert.deepEqual(onCard, ['card-1.jpg', 'receipt-2.jpg']);
  assert.ok(!printed.includes(CODE));

  install();
  const e = deps();
  failNames = ['card-1.jpg', 'receipt-2.jpg'];
  for (let i = 0; i < 12; i++) await answerCardIssues([ask()], e);
  failNames = [];
  await answerCardIssues([ask()], e);
  assert.deepEqual(onCard, []);
});
