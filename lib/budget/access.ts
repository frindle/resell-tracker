// Who may use the budget: the person's own switch decides; never touched, it follows books.
import { getSetting, upsertSetting } from '../db';
import { booksEnabled } from '../books/service.ts';

export async function budgetAccess(userId: number): Promise<boolean> {
  const own = (await getSetting(userId, 'budget.enabled'))?.value;
  return own ? own === 'true' : booksEnabled(userId);
}

export async function setBudgetEnabled(userId: number, on: boolean): Promise<void> {
  await upsertSetting(userId, 'budget.enabled', on ? 'true' : 'false');
}
