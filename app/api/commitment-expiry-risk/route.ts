import { getSessionUserId } from '@/lib/auth';
import { loadCommitmentRisks } from '@/lib/commitmentExpiryRiskDb';

export const dynamic = 'force-dynamic';

// Open commitments and reservations that are going to miss their deadline (lib/commitmentExpiryRisk.ts).
export async function GET() {
  const uid = await getSessionUserId();
  if (uid == null) return Response.json({ error: 'not authenticated' }, { status: 401 });
  return Response.json({ risks: await loadCommitmentRisks(uid) });
}
