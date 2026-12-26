// Store names as the groups and the orders spell them, and what we know about each. Pure, unit tested.

export type StoreInfo = {
  key: string;
  name: string;
  /** Off until the person switches it on, whatever they bought there before. */
  offByDefault?: boolean;
  /** Buying there needs this membership switched on. */
  needs?: 'costco' | 'samsClub';
  /** Shown beside the switch. */
  note?: string;
};

const KNOWN: (StoreInfo & { also?: string[] })[] = [
  { key: 'amazon', name: 'Amazon', also: ['amazoncom'] },
  { key: 'walmart', name: 'Walmart', also: ['walmartcom'], note: 'May refuse resellers. Its limits can follow the account, card and address.' },
  { key: 'costco', name: 'Costco', also: ['costcocom', 'costcowholesale'], needs: 'costco', note: 'Needs a membership. Ask Costco about resale and shipping to a group first.' },
  { key: 'samsclub', name: "Sam's Club", also: ['sams', 'samsclubcom'], needs: 'samsClub', note: 'Needs a membership.' },
  { key: 'target', name: 'Target', also: ['targetcom'] },
  { key: 'homedepot', name: 'Home Depot', also: ['thehomedepot', 'homedepotcom'] },
  { key: 'lowes', name: "Lowe's", also: ['lowescom'] },
  { key: 'staples', name: 'Staples', also: ['staplescom'] },
  { key: 'bestbuy', name: 'Best Buy', also: ['bestbuycom'], offByDefault: true, note: 'Refuses resellers, so it is off unless you turn it on.' },
];

const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
const BY_KEY = new Map(KNOWN.flatMap(k => [k.key, ...(k.also ?? [])].map(a => [a, k] as const)));

export const KNOWN_STORES: readonly StoreInfo[] = KNOWN;

/** One key per store, however it is written. '' for a blank name. */
export function storeKey(name: string | null | undefined): string {
  const p = plain(String(name ?? ''));
  return BY_KEY.get(p)?.key ?? p;
}

export function storeInfo(name: string): StoreInfo {
  const key = storeKey(name);
  return BY_KEY.get(key) ?? { key, name: name.trim() };
}
