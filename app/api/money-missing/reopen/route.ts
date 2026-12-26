import { NextRequest, NextResponse } from 'next/server';
import { getSessionUserId } from '@/lib/auth';
import { reopenMoney } from '@/lib/moneyAlerts';

export const dynamic = 'force-dynamic';

/** Put items the signed-in user closed back on their list. */
export async function POST(req: NextRequest) {
  const uid = await getSessionUserId();
  if (uid == null) return NextResponse.json({ error: 'Not signed in' }, { status: 401 });
  const body = (await req.json().catch(() => null)) as { keys?: unknown } | null;
  const keys = Array.isArray(body?.keys) ? body.keys.filter((k): k is string => typeof k === 'string') : [];
  if (!keys.length) return NextResponse.json({ error: 'Send keys' }, { status: 400 });
  return NextResponse.json({ reopened: await reopenMoney(uid, keys) });
}
