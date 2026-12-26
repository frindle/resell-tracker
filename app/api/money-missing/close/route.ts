import { NextRequest, NextResponse } from 'next/server';
import { getSessionUserId } from '@/lib/auth';
import { closeMoney } from '@/lib/moneyAlerts';

export const dynamic = 'force-dynamic';

/** Mark items of the signed-in user's own list settled or written off. It changes this list only: no order, no books entry, no message. */
export async function POST(req: NextRequest) {
  const uid = await getSessionUserId();
  if (uid == null) return NextResponse.json({ error: 'Not signed in' }, { status: 401 });
  const body = (await req.json().catch(() => null)) as { keys?: unknown; as?: unknown } | null;
  const keys = Array.isArray(body?.keys) ? body.keys.filter((k): k is string => typeof k === 'string') : [];
  if (!keys.length || (body?.as !== 'settled' && body?.as !== 'written_off')) return NextResponse.json({ error: 'Send keys and as: settled or written_off' }, { status: 400 });
  return NextResponse.json({ closed: await closeMoney(uid, keys, body.as) });
}
