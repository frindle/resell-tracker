// Test-only: alias-register plus a stub for next/headers, so a DB-level test can call an app route handler directly.
// The stub's cookies() reads globalThis.__testCookies (a plain name -> value record the test sets before the call).
import { register } from 'node:module';
register('./alias-hooks.mjs', import.meta.url);
register('./route-hooks.mjs', import.meta.url);
