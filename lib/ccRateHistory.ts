import { ccApiFetch, ccJson, type CcAuth } from './cardcenter.ts';
import { ratesQuery, type CcRateItem } from './ccRateOn.ts';

type ApiFetch = (userId: number | null, email: string, password: string, path: string) => Promise<Response>;

const MAX_PAGES = 20;

/**
 * Every rate of one Card Center brand in effect at any point in the window
 * (GET /Api/Rates with activeDuring.start/end; end is exclusive, either may be
 * omitted). pageSize=0 asks for everything; if the reply still says there is
 * more (`hasMore: true`), the next `page` is requested, up to a cap.
 * Errors carry the status only, never the body.
 */
export async function fetchRateHistory(
  auth: CcAuth,
  brand: number | string,
  window: { start?: string; end?: string },
  deps: { apiFetch?: ApiFetch } = {},
): Promise<CcRateItem[]> {
  const apiFetch = deps.apiFetch ?? ccApiFetch;
  const out: CcRateItem[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await apiFetch(auth.userId, auth.email, auth.password, ratesQuery({ brand, ...window, page }));
    if (!res.ok) throw new Error(`CardCenter rates history failed (${res.status})`);
    const data = await ccJson<{ items?: CcRateItem[]; hasMore?: boolean }>(res, 'Rates');
    out.push(...(data.items ?? []));
    if (data.hasMore !== true) break;
  }
  return out;
}
