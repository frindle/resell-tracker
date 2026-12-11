import { prisma } from '@/lib/db';
import { bloomUser } from '@/lib/bloomRequest';
import { powerBalance, UTILITY_KIND } from '@/lib/books/bank/utility';

// Electricity owed to the utility per month (the ledger's metered power, from the stored invoice), paid (bank rows linked as a
// utility payment, by the month they posted) and the running balance. Read-only.
export async function GET() {
  try {
    const who = await bloomUser();
    if ('error' in who) return Response.json({ error: who.error }, { status: who.status });
    const [inv, links] = await Promise.all([
      prisma.bloomInvoice.findMany({ where: { userId: who.userId }, select: { month: true, payload: true } }),
      prisma.bankMatch.findMany({ where: { userId: who.userId, kind: UTILITY_KIND }, select: { amountCents: true, txn: { select: { postedDate: true } } } }),
    ]);
    const owed = new Map<string, number>(), paid = new Map<string, number>();
    for (const r of inv) {
      try {
        const c = ((JSON.parse(r.payload) as { costs?: { key?: string; amountCents?: number | null }[] }).costs ?? []).find(x => x.key === 'power_cost');
        if (c?.amountCents) owed.set(r.month, c.amountCents);
      } catch { /* an unreadable invoice shows no power */ }
    }
    for (const l of links) { const m = l.txn.postedDate.slice(0, 7); paid.set(m, (paid.get(m) ?? 0) + l.amountCents); }
    return Response.json({ months: powerBalance(owed, paid) });
  } catch (e) {
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
