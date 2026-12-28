// Who may use the budget: anyone with books on, or who switched the budget on by itself.
import { getSetting, upsertSetting } from '../db';
import { booksEnabled } from '../books/service.ts';

export async function budgetEnabled(userId: number): Promise<boolean> {
  return (await getSetting(userId, 'budget.enabled'))?.value === 'true';
}

export async function budgetAccess(userId: number): Promise<boolean> {
  return (await booksEnabled(userId)) || (await budgetEnabled(userId));
}

export async function setBudgetEnabled(userId: number, on: boolean): Promise<void> {
  await upsertSetting(userId, 'budget.enabled', on ? 'true' : 'false');
}
