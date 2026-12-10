import { getSessionUserId } from '@/lib/auth';
import { resolveExtensionUserId } from '@/lib/extensionAuth';
import { alertGroupChecks } from '@/lib/groupChecksAlert';
import { syncBfmrReservations } from '@/lib/bfmrReservationSync';

export const dynamic = 'force-dynamic';

// The work lives in lib/bfmrReservationSync.ts (the import runs it too).
export async function POST(req: Request) {
  const sessionUid = await getSessionUserId();
  // Same non-session caller support as the CC sync route — used by the
  // extension and the in-process auto-sync scheduler (loopback).
  const uid = resolveExtensionUserId(req, sessionUid);
  if (uid == null) return Response.json({ error: 'not authenticated' }, { status: 401 });
  const res = await syncBfmrReservations(uid, req);
  // The checks read what the sync just stored; they never delay or change the sync's answer.
  // It stores group payments without marking orders paid (sync-orders does), so it passes no paid-vs-unpaid scope.
  if (res.ok) void alertGroupChecks(uid, 'none');
  return res;
}
