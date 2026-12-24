import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

const hooks = `
export async function resolve(specifier, context, next) {
  if (specifier === '@/lib/db') return { url: 'data:text/javascript,' + encodeURIComponent('export const prisma = { apiCallLog: { create: async ({ data }) => { globalThis.rows.push(data); return data; } } };'), shortCircuit: true };
  if (specifier === '@/lib/bfmrTlsFetch') return { url: 'data:text/javascript,' + encodeURIComponent('export const needsBrowserLikeTls = () => false; export const bfmrTlsConnectOptions = {}; export const httpsFetch = null;'), shortCircuit: true };
  return next(specifier, context);
}
`;
register('data:text/javascript,' + encodeURIComponent(hooks));
const g = globalThis as unknown as { rows: Record<string, unknown>[] };
g.rows = [];
const { loggedFetch } = await import('./apiCallLog.ts');

test('CardCenter calls are logged without their bodies', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (async () => new Response('{"code":"made-up-code"}')) as typeof fetch;
  try {
    const res = await loggedFetch({ group: 'CC', userId: null }, 'https://cardcenter.cc/Api/GiftCards/77', { method: 'POST', body: 'made-up-code' });
    assert.match(await res.text(), /made-up-code/, 'the caller still gets the answer');
    await loggedFetch({ group: 'X', userId: null }, 'https://example.test/x');
    await new Promise(r => setTimeout(r, 20));
  } finally { globalThis.fetch = real; }
  assert.equal(g.rows.length, 2);
  assert.ok(!JSON.stringify(g.rows[0]).includes('made-up-code'));
  assert.ok(JSON.stringify(g.rows[1]).includes('made-up-code'));
});

test('sign-in, token and profile calls are logged without their bodies, other calls with them', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (async () => new Response('{"access":"made-up-token"}')) as typeof fetch;
  const secret = [
    'https://api.prod.buyinggroup.com/v2/token/get',
    'https://api.prod.buyinggroup.com/v2/token/refresh',
    'https://www.bfmr.com/api/login',
    'https://www.bfmr.com/api/user/profile?_ts=1',
    'https://www.bfmr.com/api/get-amazon-extensions-token?_ts=1',
    'https://www.bigskybuyers.com/api/auth/sign-in/email-otp',
  ];
  const plain = ['https://www.bfmr.com/api/my-tracker?page=1', 'https://api.prod.buyinggroup.com/v1/order/add_trackings'];
  g.rows = [];
  try {
    for (const url of [...secret, ...plain]) await loggedFetch({ group: 'X', userId: null }, url, { method: 'POST', body: 'made-up-password' });
    await new Promise(r => setTimeout(r, 20));
  } finally { globalThis.fetch = real; }
  const kept = g.rows.filter(r => /made-up/.test(JSON.stringify(r))).map(r => r.endpoint);
  assert.equal(g.rows.length, secret.length + plain.length);
  assert.deepEqual(kept, plain);
});
