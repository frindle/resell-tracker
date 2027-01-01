// The brokerage link on the Taxes tab: the person's own SnapTrade key and the totals last read with it, in one encrypted setting.
import { prisma, getSetting, upsertSetting } from '../db';
import { hasEncryptionKey } from '../secrets';
import { withKeyedLock } from '../keyedLock';
import { laDay } from '../books/dates.ts';
import { BudgetError } from './api.ts';
import { listAccounts, listHeld, listTrades, SnapTradeError, type SnapKey } from './snaptrade.ts';
import { gainsOf, type Gains } from './taxGains.ts';
import { TAX_YEAR } from './tax.ts';

const KEY = 'budget.snaptrade';
export type BrokerAccount = Gains & { id: string; name: string; /** Sales in a retirement account are not taxed. */ taxable: boolean };
type Stored = SnapKey & { asOf: string; accounts: BrokerAccount[] };

const RETIREMENT = /\b(ira|roth|rollover|sep|simple|401k?|403b?|457b?|hsa|529|pension|retirement|keogh)\b/i;

async function load(userId: number): Promise<Stored | null> {
  try { const s = JSON.parse((await getSetting(userId, KEY))?.value || 'null'); return s?.clientId && s?.consumerKey ? s : null; } catch { return null; }
}

/** What the page may see. The key itself never leaves the server. */
export async function brokerView(userId: number): Promise<{ asOf: string; accounts: BrokerAccount[] } | null> {
  const s = await load(userId);
  return s && { asOf: s.asOf, accounts: s.accounts };
}

const locked = <T>(userId: number, fn: () => Promise<T>) => withKeyedLock(`budget.snaptrade:${userId}`, fn);

/** Reads every linked investment account again. With `key` it replaces the stored key, but only after that key has worked. */
export function syncBrokers(userId: number, key?: SnapKey): Promise<void> {
  return locked(userId, async () => {
    if (!hasEncryptionKey()) throw new BudgetError(409, 'EXTENSION_DATA_KEY is not set, so the key cannot be stored safely.');
    const old = await load(userId), use = key ?? old;
    if (!use) throw new BudgetError(400, 'no brokerage is linked yet');
    try {
      const accounts: BrokerAccount[] = [];
      for (const a of await listAccounts(use)) {
        const [trades, held] = [await listTrades(use, a.id), await listHeld(use, a.id)];
        accounts.push({ id: a.id, name: a.name, taxable: old?.accounts.find(x => x.id === a.id)?.taxable ?? !RETIREMENT.test(`${a.type} ${a.name}`.replace(/_/g, ' ')), ...gainsOf(trades, held, TAX_YEAR) });
      }
      // All or nothing: a half-read link would quietly lower the estimate.
      await upsertSetting(userId, KEY, JSON.stringify({ clientId: use.clientId, consumerKey: use.consumerKey, asOf: laDay(new Date()), accounts } satisfies Stored));
    } catch (e) {
      if (e instanceof SnapTradeError) throw new BudgetError(502, e.message);
      throw e;
    }
  });
}

export function setTaxable(userId: number, id: unknown, taxable: unknown): Promise<void> {
  return locked(userId, async () => {
    const s = await load(userId), a = s?.accounts.find(x => x.id === id);
    if (!s || !a || typeof taxable !== 'boolean') throw new BudgetError(400, 'choose one of the linked accounts');
    a.taxable = taxable;
    await upsertSetting(userId, KEY, JSON.stringify(s));
  });
}

export const unlinkBrokers = (userId: number): Promise<void> => locked(userId, async () => { await prisma.setting.deleteMany({ where: { userId, key: KEY } }); });
