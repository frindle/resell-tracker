import { NextRequest } from 'next/server';
import { mcpHome } from '@/lib/budget/taxBrokers';

export const dynamic = 'force-dynamic';

/**
 * The https way back for a sign-in started at the tracker's local http address. Needs no session, because the browser is signed
 * in at the local address, not here: it only passes the code on. The code is useless without the verifier, which stays on the server.
 */
export async function GET(req: NextRequest) {
  const q = new URL(req.url).searchParams, state = q.get('state'), home = await mcpHome(state);
  if (!home) return new Response('That sign-in did not finish. Go back to Budget, open Taxes and try again.', { status: 400 });
  return new Response(null, { status: 303, headers: { Location: `${home}?${new URLSearchParams({ state: state!, code: q.get('code') ?? '' })}` } });
}
