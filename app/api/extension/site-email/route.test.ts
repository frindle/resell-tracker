import { test } from 'node:test';
import assert from 'node:assert/strict';

// Unknown or missing site is refused before any lookup. Needs the app's alias
// register, so it runs with: node --experimental-strip-types --import ./lib/books/testsupport/alias-register.mjs --test <this file>
test('unknown site -> 400', async () => {
  delete process.env.EXTENSION_SHARED_SECRET;
  const { GET } = await import('./route.ts');
  const { NextRequest } = await import('next/server');
  for (const q of ['?site=target', '', '?site=', '?site=Walmart', '?site=__proto__']) {
    const res = await GET(new NextRequest(`http://internal.invalid/api/extension/site-email${q}`));
    assert.equal(res.status, 400, q);
  }
});
