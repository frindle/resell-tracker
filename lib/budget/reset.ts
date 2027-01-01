// "Delete all budget data". Touches only the budget tables and settings; never bank rows, accounts, links or the books.
import { prisma } from '../db';

export async function resetBudget(userId: number): Promise<void> {
  await prisma.$transaction([
    prisma.budgetTxn.deleteMany({ where: { userId } }),
    prisma.budgetEdit.deleteMany({ where: { userId } }),
    prisma.budgetStoreRule.deleteMany({ where: { userId } }),
    prisma.budgetLimit.deleteMany({ where: { userId } }),
    prisma.budgetBill.deleteMany({ where: { userId } }),
    prisma.budgetGoal.deleteMany({ where: { userId } }),
    prisma.budgetCategory.deleteMany({ where: { userId } }),
    prisma.setting.deleteMany({ where: { userId, key: { startsWith: 'budget.', not: 'budget.enabled' } } }),
    prisma.auditLog.create({ data: { userId, actor: `user:${userId}`, action: 'budget_reset', entity: 'Budget', entityId: String(userId) } }),
  ]);
}
