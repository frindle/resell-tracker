// The store behind the 2026 view: a set of books held in memory only. It has no database handle, so nothing it is given can reach
// the live ledger, its locks or its event stamps; it is rebuilt from the source rows each time and thrown away.
import { MemoryStore } from '../memoryStore.ts';
import type { AccountRow, AcctRef, BooksStore, PostedEntry, StoredLine } from '../types.ts';

export class ShadowStore extends MemoryStore {
  private live = new Map<string, PostedEntry[]>();
  private byRef = new Map<AcctRef, AccountRow>();

  /** One caller, one pass, thrown away on failure: no rollback copy (the parent copies the whole journal per entry). */
  override async transaction<T>(fn: (tx: BooksStore) => Promise<T>): Promise<T> { return fn(this); }

  override async resolveAccount(userId: number, ref: AcctRef): Promise<AccountRow> {
    const hit = this.byRef.get(ref);
    if (hit) return hit;
    const a = await super.resolveAccount(userId, ref);
    this.byRef.set(ref, a);
    return a;
  }

  override async insertEntry(userId: number, e: Parameters<MemoryStore['insertEntry']>[1], lines: StoredLine[]): Promise<number> {
    const id = await super.insertEntry(userId, e, lines);
    const row = this.entries[this.entries.length - 1];
    if (row.source !== 'reversal') (this.live.get(row.sourceKey) ?? this.live.set(row.sourceKey, []).get(row.sourceKey)!).push(row);
    return id;
  }

  /** The reconciler asks for one exact key per entry: answer that without a walk over the journal. */
  override async livePosted(userId: number, prefix: string): Promise<PostedEntry[]> {
    const out: PostedEntry[] = [];
    if (/^(order:\d+:.+|bank:\d+.*|cost:\d+|commission:\d+)$/.test(prefix)) out.push(...(this.live.get(prefix) ?? []));
    else for (const [k, es] of this.live) if (k.startsWith(prefix)) out.push(...es);
    return out.filter(e => e.reversedAt == null && e.userId === userId);
  }
}
