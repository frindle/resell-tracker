import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { register } from 'node:module';
import { verifySessionCookie, mayCreateUser } from './sessionCookie.ts';

// proxy.ts imports 'next/server', which plain node ESM cannot resolve: stub it.
const STUB = `
export class NextResponse {
  constructor(body, init) { this.status = init?.status ?? 200; this.headers = new Map(); this.body = body; this.next_ = false; }
  static next() { const r = new NextResponse(null, { status: 200 }); r.next_ = true; return r; }
  static json(b, init) { return new NextResponse(JSON.stringify(b), init); }
  static redirect(u) { const r = new NextResponse(null, { status: 307 }); r.location = String(u); return r; }
}
export class NextRequest {}
`;
const HOOKS = `
export async function resolve(spec, ctx, next) {
  if (spec === 'next/server') return { url: 'data:text/javascript,' + encodeURIComponent(${JSON.stringify(STUB)}), shortCircuit: true };
  return next(spec, ctx);
}
`;
register('data:text/javascript,' + encodeURIComponent(HOOKS));
const proxy: any = await import('../proxy.ts');

const SECRET = 'test-secret-not-real';
const signed = (id: number, secret = SECRET) => `${id}.${crypto.createHmac('sha256', secret).update(String(id)).digest('hex')}`;

test('signed cookie verifies; junk, wrong secret, tampered id and empty do not', async () => {
  assert.equal(await verifySessionCookie(signed(3), SECRET), true);
  assert.equal(await verifySessionCookie('x', SECRET), false);
  assert.equal(await verifySessionCookie('1', SECRET), false);
  assert.equal(await verifySessionCookie(signed(3, 'other'), SECRET), false);
  assert.equal(await verifySessionCookie(signed(3).replace(/^3\./, '4.'), SECRET), false);
  assert.equal(await verifySessionCookie('3.zz', SECRET), false);
  assert.equal(await verifySessionCookie(undefined, SECRET), false);
});

test('without SESSION_SECRET any non-empty cookie passes (LAN default)', async () => {
  assert.equal(await verifySessionCookie('1', undefined), true);
  assert.equal(await verifySessionCookie(undefined, undefined), false);
});

test('mayCreateUser: first run or signed in only', () => {
  assert.equal(mayCreateUser(null, 0), true);
  assert.equal(mayCreateUser(null, 2), false);
  assert.equal(mayCreateUser(5, 2), true);
});

function req(pathname: string, cookie?: string, method = 'GET') {
  const headers = new Headers();
  return {
    method,
    headers,
    nextUrl: { pathname, search: '', clone() { return { pathname, search: '' }; } },
    cookies: { get: (n: string) => (n === 'resell_uid' && cookie ? { value: cookie } : undefined) },
  };
}

test('proxy with SESSION_SECRET: junk cookie is refused, signed cookie passes', async () => {
  process.env.SESSION_SECRET = SECRET;
  try {
    const junk = await proxy.default(req('/api/orders', 'x'));
    assert.equal(junk.status, 401);
    const ok = await proxy.default(req('/api/orders', signed(1)));
    assert.equal(ok.next_, true);
  } finally { delete process.env.SESSION_SECRET; }
});

test('proxy: /api/users/<id> needs a cookie, /api/users (list, first-run create) does not', async () => {
  delete process.env.SESSION_SECRET;
  assert.equal((await proxy.default(req('/api/users/2', undefined, 'DELETE'))).status, 401);
  assert.equal((await proxy.default(req('/api/users', undefined, 'GET'))).next_, true);
  assert.equal((await proxy.default(req('/api/users', undefined, 'POST'))).next_, true);
});
