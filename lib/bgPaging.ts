// Page through a BuyingGroup list endpoint. Pure (no imports), unit tested.
//
// Since ~2026-09-24 BG ignores the requested page_size and returns 25 rows a
// page. Every caller stopped on "short page" (fewer rows than it asked for),
// so receipts, orders and payments each saw only their newest 25 rows and BG
// payment state stopped updating for everything older (orders 665/154/761
// class). Never infer the end from the row count: stop when BG's own `pages`
// total is reached, a page is empty, or a page adds no unseen row (guards
// against an endpoint that ignores `page` and repeats page 1).
export async function bgPageAll<T>(
  fetchPage: (page: number) => Promise<unknown>,
  listKey: string,
  idOf: (row: T) => string,
  maxPages = 200,
): Promise<T[]> {
  const byId = new Map<string, T>();
  let ended = false;
  for (let page = 1; page <= maxPages; page++) {
    const data = (await fetchPage(page)) as Record<string, unknown> | unknown[] | null;
    const d = (data && !Array.isArray(data) ? data : {}) as Record<string, unknown>;
    const payload = (d.payload ?? {}) as Record<string, unknown>;
    const raw = Array.isArray(data) ? data : (payload[listKey] ?? payload.items ?? d.results ?? d.data ?? []); // BG renamed `activities` to `items` (seen 2026-12-30)
    const items = (Array.isArray(raw) ? raw : []) as T[];
    const before = byId.size;
    for (const row of items) byId.set(idOf(row), row);
    const pagination = (payload.pagination ?? {}) as Record<string, unknown>;
    const pages = typeof payload.pages === 'number' ? payload.pages
      : typeof pagination.total_pages === 'number' ? pagination.total_pages : null;
    if (items.length === 0) { ended = true; break; }
    if (byId.size === before) {
      // A repeat before BG's own last page means BG ignored the page key: what we have is partial, not the end.
      if (pages != null && page < pages) throw new Error(`BG paging stalled: page ${page} of ${pages} repeated earlier rows`);
      ended = true; break;
    }
    if (pages != null && page >= pages) { ended = true; break; }
  }
  // Out of pages with more left: a silent stop would hand callers a partial list that looks complete.
  if (!ended) throw new Error(`BG paging stopped at ${maxPages} pages with more left`);
  return [...byId.values()];
}

// List endpoints (receipts, orders, payments, commitments) read paging from a
// multipart form, as buyinggroup.com's own client sends it. Since ~2026-09-24
// a JSON body's page/page_size are ignored -- every request came back as page
// 1 of 25 rows, so syncs never saw anything older than the newest 25 (order
// 665's June receipt, and the commitments outage). The commitment list reads
// only `page_num` (2026-12-21 probe: page=2 returned page 1 again, page_num=2
// returned rows 101-200 of 260), so both keys are sent.
export function bgListForm(page: number, pageSize: number): FormData {
  const f = new FormData();
  f.set('page', String(page));
  f.set('page_num', String(page));
  f.set('page_size', String(pageSize));
  return f;
}
