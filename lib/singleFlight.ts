// Small in-process guards against overlapping work on the same key.
// No imports, so they run under plain `node --experimental-strip-types`.

/** Rejects (via onBusy) a call whose key is already running, instead of running twice. */
export function createKeyedGuard<K>() {
  const busy = new Set<K>();
  return async function guarded<T>(key: K, fn: () => Promise<T>, onBusy: () => T): Promise<T> {
    if (busy.has(key)) return onBusy();
    busy.add(key);
    try {
      return await fn();
    } finally {
      busy.delete(key);
    }
  };
}

/** Callers with the same key while one is running share that run's result. */
export function createSharedFlight<K>() {
  const running = new Map<K, Promise<unknown>>();
  return function shared<T>(key: K, fn: () => Promise<T>): Promise<T> {
    const cur = running.get(key);
    if (cur) return cur as Promise<T>;
    const p = fn().finally(() => { running.delete(key); });
    running.set(key, p);
    return p;
  };
}
