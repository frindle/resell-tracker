import { NextRequest, NextResponse } from 'next/server';
import { getSessionUserId } from '@/lib/auth';
import { getOwnerUserId } from '@/lib/owner';
import { loadAlertHealth, pushoverSetup } from '@/lib/alertHealth';
import { sendPushover } from '@/lib/pushover';
import { runDigestLines } from '@/lib/digestRunner';

export const dynamic = 'force-dynamic';

/** Send a test on one channel with the saved settings, and answer with the health as it is afterwards. */
export async function POST(req: NextRequest) {
  const uid = await getSessionUserId();
  if (uid == null) return NextResponse.json({ error: 'Not signed in' }, { status: 401 });
  const channel = ((await req.json().catch(() => null)) as { channel?: unknown } | null)?.channel;
  let error: string | null = null;
  if (channel === 'pushover') {
    const { creds } = await pushoverSetup(uid);
    if (!creds) error = 'Pushover is not set up';
    else {
      try { await sendPushover(creds.key, creds.token, 'This is a test alert from Resell Tracker. Alerts can reach this phone.', 'Test alert'); } catch (e) { error = e instanceof Error ? e.message : String(e); }
    }
  } else if (channel === 'digest') {
    // The email belongs to the owner. Its test is the real thing: today's lines are posted again, which replaces them.
    if ((await getOwnerUserId()) !== uid) return NextResponse.json({ error: 'Only the owner gets the daily email' }, { status: 403 });
    error = await runDigestLines();
  } else return NextResponse.json({ error: 'Send channel: pushover or digest' }, { status: 400 });
  return NextResponse.json({ ok: error == null, error, health: await loadAlertHealth(uid) });
}
