import { createHash, timingSafeEqual } from 'crypto';

// On globalThis: Next loads this module once for instrumentation and again for the route.
const g = globalThis as unknown as { __emailPing?: () => void };
const sha = (s: string) => createHash('sha256').update(s).digest();

/** What a ping runs. Set when the background mailbox check starts. */
export function onEmailPing(run: () => void): void {
  g.__emailPing = run;
}

/**
 * The mailbox worker says new mail is stored. The ping carries nothing but the hash of the pull token,
 * so the token itself never travels this way. Returns the HTTP status.
 */
export function emailPing(authorization: string | null, pullToken: string | undefined): number {
  if (!pullToken || !g.__emailPing) return 404;
  const given = /^Bearer (\S+)$/.exec(authorization ?? '')?.[1] ?? '';
  if (!timingSafeEqual(sha(given), sha(sha(pullToken).toString('hex')))) return 401;
  g.__emailPing();
  return 204;
}
