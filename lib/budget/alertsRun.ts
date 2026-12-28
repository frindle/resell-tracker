// Stubs: lane G replaces the bodies (keep the signatures).
import type { AlertMessage } from './types.ts';

export async function planBudgetAlertsRun(_userId: number, _now: Date): Promise<AlertMessage | null> {
  return null;
}

export async function sendBudgetAlert(_userId: number, _m: AlertMessage, _now: Date): Promise<void> {}

export async function budgetOverCount(_userId: number): Promise<number | undefined> {
  return undefined;
}
