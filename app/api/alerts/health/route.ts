import { NextResponse } from 'next/server';
import { getSessionUserId } from '@/lib/auth';
import { loadAlertHealth } from '@/lib/alertHealth';

export const dynamic = 'force-dynamic';

/** Whether the signed-in user's alerts work: a line per channel and per check, and the banner when nothing reaches them. */
export async function GET() {
  const uid = await getSessionUserId();
  if (uid == null) return NextResponse.json({ error: 'Not signed in' }, { status: 401 });
  return NextResponse.json(await loadAlertHealth(uid));
}
