// The key a store rule, a recurring series and an import match on. A change to merchants.ts re-keys every rule: storeKey.test.ts pins ten descriptions.
import { merchantGroupKey } from '../books/bank/merchants.ts';
import { retailerHit2 } from '../books/match.ts';

export const storeKey = (desc: string): string => merchantGroupKey(desc).key || 'unknown';

/** A big retailer's key: a membership and a basket share it, so a rule or a series on it needs care. */
export const isBroadKey = (key: string): boolean => retailerHit2(key)?.key === key;
