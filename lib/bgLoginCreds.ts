import { SECRET_PLACEHOLDER } from './secretPlaceholder.ts';

export type LoginCreds = { email?: string; password?: string };
export type ResolvedLoginCreds = LoginCreds & { error?: string };

/**
 * Test-login credentials. The stored email and password are used only as a PAIR:
 * - the body has neither: the stored pair;
 * - the body has the stored email and no password: the stored pair;
 * - the body has a different email and no password: rejected (error), so a stored password is never tried on a caller-chosen email;
 * - the body has a password: it is used, with the body email or else the stored one.
 * The placeholder and blank both mean "no password typed".
 */
export function resolveLoginCreds(body: LoginCreds, stored: LoginCreds): ResolvedLoginCreds {
  const typedEmail = (body.email ?? '').trim();
  const typedPassword = body.password && body.password !== SECRET_PLACEHOLDER ? body.password : '';
  if (typedPassword) return { email: typedEmail || stored.email, password: typedPassword };
  if (!typedEmail) return { email: stored.email, password: stored.password };
  if (stored.email && typedEmail.toLowerCase() === stored.email.trim().toLowerCase()) return { email: stored.email, password: stored.password };
  return { error: 'Enter the password for this email address' };
}

export const resolveBgLoginCreds = resolveLoginCreds;
