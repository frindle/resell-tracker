import { prisma } from '../db';
import { BudgetError } from './api.ts';

/** The stores whose new charges sort themselves. */
export async function listRules(userId: number) {
  const rules = await prisma.budgetStoreRule.findMany({ where: { userId }, include: { category: { select: { name: true } } }, orderBy: { key: 'asc' } });
  return rules.map(r => ({ id: r.id, key: r.key, category: r.category.name }));
}

/** Charges the rule already sorted keep their category; new ones stop following it. */
export async function deleteRule(userId: number, id: number): Promise<void> {
  const { count } = await prisma.budgetStoreRule.deleteMany({ where: { id, userId } });
  if (!count) throw new BudgetError(404, 'rule not found');
}
