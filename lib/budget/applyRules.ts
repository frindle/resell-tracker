// The sync hook's two steps: store rules, then auto-sort. No lock inside (the caller holds the sync lock).
import { prisma } from '../db';
import { unassigned } from './assign.ts';
import { autoSortPicks, isCardCredit } from './autoSort.ts';
import { loadSlices } from './load.ts';
import { getPrefs } from './prefs.ts';
import { fits } from './rows.ts';

/** Only rows with no assignment at all, so a choice made by hand (or a part of a split) is never overwritten, also for a broad retailer key. */
export async function applyStoreRules(userId: number): Promise<{ assigned: number }> {
  const [{ slices, categories }, rules] = await Promise.all([loadSlices(userId), prisma.budgetStoreRule.findMany({ where: { userId } })]);
  const rule = new Map(rules.map(r => [r.key, r]));
  const cat = new Map(categories.map(c => [c.id, c]));
  const data: { userId: number; txnId: number; categoryId: number; amountCents: null; source: string }[] = [];
  const hits = new Map<number, number>();
  for (const s of unassigned(slices)) {
    const r = rule.get(s.key);
    const c = r && cat.get(r.categoryId);
    if (!r || !c || c.archived || !fits(c.kind, s.cents)) continue;
    data.push({ userId, txnId: s.txnId, categoryId: r.categoryId, amountCents: null, source: 'rule' });
    hits.set(r.id, (hits.get(r.id) ?? 0) + 1);
  }
  if (data.length) {
    await prisma.$transaction([
      prisma.budgetTxn.createMany({ data }),
      ...[...hits].map(([id, n]) => prisma.budgetStoreRule.updateMany({ where: { id, userId }, data: { hits: { increment: n } } })),
    ]);
  }
  const auto = await applyAutoSort(userId);
  return { assigned: data.length + auto.assigned };
}

const TARGET_NAME = { transfers: 'transfers', card_payments: 'card payments' } as const;

/** Never destructive: only rows with no assignment, only into an excluded category that exists and is not archived. */
export async function applyAutoSort(userId: number): Promise<{ assigned: number }> {
  if (!(await getPrefs(userId)).autoSort) return { assigned: 0 };
  const [{ rows, slices, categories }, accounts] = await Promise.all([loadSlices(userId, { open: true }), prisma.bankAccount.findMany({ where: { userId }, select: { id: true, kind: true } })]);
  const kind = new Map(accounts.map(a => [a.id, a.kind]));
  const free = new Set(unassigned(slices).map(s => s.txnId));
  const byId = new Map(rows.map(r => [r.txnId, r]));
  const landsOnCard = (id?: number) => { const r = byId.get(id ?? 0); return !!r && isCardCredit({ cents: r.countedCents, desc: r.desc }, kind.get(r.accountId)); };
  const paysCard = (s: (typeof rows)[number]['suggested']) => s?.kind === 'card_payment' || (s?.kind === 'transfer' && landsOnCard(s.txnId));
  const picks = autoSortPicks({ items: rows.filter(r => free.has(r.txnId)).map(r => ({ txnId: r.txnId, accountId: r.accountId, accountKind: kind.get(r.accountId) ?? 'other', date: r.date, cents: r.countedCents, desc: r.desc, ...(r.open ? { open: true, paysCard: paysCard(r.suggested) } : {}) })) });
  const target = (t: keyof typeof TARGET_NAME) => categories.find(c => c.kind === 'excluded' && !c.archived && (c.name.toLowerCase() === TARGET_NAME[t] || c.aliases.includes(TARGET_NAME[t])));
  const to = { transfers: target('transfers'), card_payments: target('card_payments') };
  const data = picks.flatMap(p => (to[p.target] ? [{ userId, txnId: p.txnId, categoryId: to[p.target]!.id, amountCents: null, source: 'auto' }] : []));
  if (data.length) await prisma.budgetTxn.createMany({ data });
  return { assigned: data.length };
}
