import { withBooks } from '@/lib/books/api';
import { isOwner } from '@/lib/owner';
import { auditCounts } from '@/lib/books/bank/audit';
import { openFindings } from '@/lib/books/bank/auditLoad';

/**
 * The bank-link audit: links that look wrong and charges nothing explains. Owner only. Reads only, never writes a link.
 * Each finding carries the action steps the owner may run (the existing row endpoints); `txns` and `orders` are display info for them.
 */
export async function GET() {
  return withBooks(async userId => {
    if (!(await isOwner(userId))) return Response.json({ error: 'owner only' }, { status: 403 });
    const { input, findings } = await openFindings(userId);
    const acct = new Map(input.accounts.map(a => [a.id, a.name]));
    const need = new Set(findings.flatMap(f => f.txnIds)), needO = new Set(findings.flatMap(f => f.orderIds));
    const txns = Object.fromEntries(input.txns.filter(t => need.has(t.id)).map(t => [t.id, { postedDate: t.postedDate, amountCents: t.amountCents, description: t.description, status: t.matchStatus, account: acct.get(t.accountId) ?? '' }]));
    const orders = Object.fromEntries(input.orders.filter(o => needO.has(o.id)).map(o => [o.id, { platform: o.platform, orderNumber: o.orderNumber, orderDate: o.orderDate, item: o.item ?? null }]));
    return Response.json({ counts: auditCounts(findings), findings, txns, orders });
  });
}
