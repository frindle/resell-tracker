import { getSetting, upsertSetting } from '../db';
import { isRealDay } from '../books/commission.ts';
import { BudgetError } from './api.ts';
import type { BudgetPrefs } from './types.ts';

const DEFAULTS: BudgetPrefs = {
  alerts: { over: true, near: false, unusual: false, priceRise: true, billShort: true },
  skipAccounts: [], flipAccounts: [], forecastVariable: true, forecastCards: true, autoSort: true, start: null, halfStores: [],
};
const KEY = 'budget.prefs';

const bool = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d);
const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is number => Number.isInteger(x)) : []);

/** Stored prefs over the defaults; a damaged value reads as defaults. */
function merge(raw: unknown): BudgetPrefs {
  const p = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const a = (p.alerts && typeof p.alerts === 'object' ? p.alerts : {}) as Record<string, unknown>;
  return {
    alerts: {
      over: bool(a.over, DEFAULTS.alerts.over), near: bool(a.near, DEFAULTS.alerts.near), unusual: bool(a.unusual, DEFAULTS.alerts.unusual),
      priceRise: bool(a.priceRise, DEFAULTS.alerts.priceRise), billShort: bool(a.billShort, DEFAULTS.alerts.billShort),
    },
    skipAccounts: ids(p.skipAccounts), flipAccounts: ids(p.flipAccounts),
    forecastVariable: bool(p.forecastVariable, DEFAULTS.forecastVariable), forecastCards: bool(p.forecastCards, DEFAULTS.forecastCards), autoSort: bool(p.autoSort, DEFAULTS.autoSort),
    start: typeof p.start === 'string' && isRealDay(p.start) ? p.start : null,
    halfStores: Array.isArray(p.halfStores) ? p.halfStores.filter((x): x is string => typeof x === 'string') : [],
  };
}

export async function getPrefs(userId: number): Promise<BudgetPrefs> {
  let raw: unknown = null;
  try { raw = JSON.parse((await getSetting(userId, KEY))?.value ?? 'null'); } catch { /* defaults */ }
  return merge(raw);
}

/** The alerts part of the patch may hold only some keys. */
export type PrefsPatch = Omit<Partial<BudgetPrefs>, 'alerts'> & { alerts?: Partial<BudgetPrefs['alerts']> };

export async function setPrefs(userId: number, patch: PrefsPatch): Promise<BudgetPrefs> {
  const cur = await getPrefs(userId);
  const next: BudgetPrefs = { ...cur, alerts: { ...cur.alerts } };
  for (const [k, v] of Object.entries(patch.alerts ?? {})) {
    if (!(k in cur.alerts) || typeof v !== 'boolean') throw new BudgetError(400, 'alerts must be on or off');
    next.alerts[k as keyof BudgetPrefs['alerts']] = v;
  }
  for (const k of ['forecastVariable', 'forecastCards', 'autoSort'] as const) {
    const v = patch[k];
    if (v === undefined) continue;
    if (typeof v !== 'boolean') throw new BudgetError(400, `${k} must be on or off`);
    next[k] = v;
  }
  for (const k of ['skipAccounts', 'flipAccounts'] as const) {
    const v: unknown = patch[k];
    if (v === undefined) continue;
    if (!Array.isArray(v) || !v.every(x => Number.isInteger(x))) throw new BudgetError(400, `${k} must be a list of account ids`);
    next[k] = [...new Set(v as number[])];
  }
  if (patch.start !== undefined) {
    if (patch.start !== null && !(typeof patch.start === 'string' && isRealDay(patch.start))) throw new BudgetError(400, 'start must be a date or empty');
    next.start = patch.start;
  }
  if (patch.halfStores) next.halfStores = [...new Set(patch.halfStores)];
  await upsertSetting(userId, KEY, JSON.stringify(next));
  return next;
}
