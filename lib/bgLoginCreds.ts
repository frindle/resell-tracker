import { SECRET_PLACEHOLDER } from './secretPlaceholder.ts';

/** Test-login credentials: each field falls back to the stored one on its own when blank (the placeholder counts as a blank password). */
export function resolveBgLoginCreds(
  body: { email?: string; password?: string },
  stored: { email?: string; password?: string },
): { email?: string; password?: string } {
  const typedPassword = body.password && body.password !== SECRET_PLACEHOLDER ? body.password : '';
  return { email: body.email || stored.email, password: typedPassword || stored.password };
}
