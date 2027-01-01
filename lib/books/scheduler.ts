// Books background jobs, started from instrumentation.ts. Both are cheap no-ops
// unless a user has turned `accounting.enabled` on (and, for the tally, BLOOM_LEDGER_URL is set).
import { reconcileAllUsers, tallyAllUsers } from './service.ts';
import { gated, shouldRunBackground } from '../primaryFlag.ts';
import { syncAllBankUsers } from './bank/service.ts';
import { syncAllBrokers } from '../budget/taxBrokers.ts';
import { dueAsOf } from './yearEnd/snapshot.ts';
import { runScheduledSnapshots } from './yearEnd/service.ts';

let started = false;

export function startBooks() {
  if (started) return;
  started = true;
  // Reconciler: every 10 minutes (first run 2 minutes after boot).
  const reconcile = gated('books-reconcile', () => reconcileAllUsers().catch(e => console.error('[books] reconcile:', e)));
  setTimeout(() => { void reconcile(); }, 2 * 60 * 1000);
  setInterval(() => { void reconcile(); }, 10 * 60 * 1000);

  // Darkbloom tally: once a day, the first tick at or after 06:00 Los Angeles time.
  // Bank feed (SimpleFIN): once per 6-hour LA slot (00:00, 06:00, 12:00, 18:00), decided from the stored last sync so
  // a restart never adds one (about one request each against a ~24/day quota; a no-op with the books off or no connection).
  let lastTallyDay = '';
  const tick = async () => {
    if (!(await shouldRunBackground('books-daily')).run) return;
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
    const g = (t: string) => parts.find(p => p.type === t)!.value;
    const day = `${g('year')}-${g('month')}-${g('day')}`;
    if (Number(g('hour')) >= 6 && day !== lastTallyDay) {
      lastTallyDay = day;
      // A failed run clears the mark so the next 10-minute tick retries instead of waiting for tomorrow.
      syncAllBrokers().catch(e => console.error('[budget] brokerages:', e instanceof Error ? e.message : 'error'));
      tallyAllUsers().catch(e => { lastTallyDay = ''; console.error('[books] tally:', e); });
    }
    syncAllBankUsers().catch(e => console.error('[books] bank sync:', e instanceof Error ? e.message : 'error'));
  };
  setTimeout(tick, 3 * 60 * 1000);
  setInterval(tick, 10 * 60 * 1000);

  // Year-end snapshot: December 31 at 23:55 Los Angeles time (caught up through January 7 if the server was off). Checked every
  // minute; the clock check is all it does on any other day. Taken for every user, books on or off; a second run finds the first.
  let running = false;
  const yearEnd = gated('year-end-snapshot', async () => {
    if (running) return;
    running = true;
    try { await runScheduledSnapshots(); } catch (e) { console.error('[year-end]', e instanceof Error ? e.message : 'error'); } finally { running = false; }
  });
  setInterval(() => { if (dueAsOf(new Date())) void yearEnd(); }, 60 * 1000);
}
