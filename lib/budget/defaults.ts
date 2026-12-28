// The categories a new budget starts with. Pure.
import type { CatKind } from './types.ts';

const spending: [string, string[]][] = [
  ['Home', ['Rent or mortgage', 'Utilities', 'Home upkeep', 'Internet and phone']],
  ['Food', ['Groceries', 'Dining out']],
  ['Transport', ['Fuel', 'Transit and parking', 'Car costs']],
  ['Shopping', ['Shopping', 'Subscriptions', 'Personal care']],
  ['Health', ['Medical', 'Fitness']],
  ['Fun', ['Entertainment', 'Travel', 'Hobbies']],
  ['Money', ['Fees and interest', 'Gifts and donations', 'Insurance']],
  ['Other', ['Everything else']],
];
const rest: [string, CatKind, string[]][] = [
  ['Income', 'income', ['Pay', 'Reselling pay', 'Interest and dividends', 'Other income']],
  ['Not counted', 'excluded', ['Transfers', 'Card payments']],
];

export const DEFAULT_CATEGORIES: { groupName: string; name: string; kind: CatKind }[] = [
  ...spending.flatMap(([groupName, names]) => names.map(name => ({ groupName, name, kind: 'spending' as CatKind }))),
  ...rest.flatMap(([groupName, kind, names]) => names.map(name => ({ groupName, name, kind }))),
];
