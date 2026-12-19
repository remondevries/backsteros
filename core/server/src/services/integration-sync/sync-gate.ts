/**
 * Per-key, in-process gate shared by every integration sync (Google
 * Calendar, bunq, Moneybird). One run per key at a time. A trigger that
 * arrives while a run is in flight is not refused: it joins a single rerun
 * that starts as soon as the current run finishes, and resolves with that
 * rerun's result. Any number of mid-run triggers collapse into one rerun.
 *
 * Before this, a webhook that landed mid-sync got "already in progress" and
 * its change waited for the next timer tick.
 */

type Pending = {
  fn: () => Promise<unknown>;
  promise: Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
};

export type SyncGate = {
  run<T>(key: string, fn: () => Promise<T>): Promise<T>;
  isInFlight(key: string): boolean;
  resetForTests(): void;
};

export function createSyncGate(): SyncGate {
  const inFlight = new Set<string>();
  const pending = new Map<string, Pending>();

  function start<T>(id: string, fn: () => Promise<T>): Promise<T> {
    inFlight.add(id);
    return (async () => {
      try {
        return await fn();
      } finally {
        inFlight.delete(id);
        const next = pending.get(id);
        if (next) {
          pending.delete(id);
          start(id, next.fn).then(next.resolve, next.reject);
        }
      }
    })();
  }

  function run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const id = key.trim();
    if (!id) return Promise.reject(new Error("sync key is required"));
    if (!inFlight.has(id)) return start(id, fn);
    const queued = pending.get(id);
    if (queued) return queued.promise as Promise<T>;
    let resolve!: (value: unknown) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<unknown>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    pending.set(id, { fn, promise, resolve, reject });
    return promise as Promise<T>;
  }

  return {
    run,
    isInFlight: (key) => inFlight.has(key.trim()),
    resetForTests: () => {
      inFlight.clear();
      pending.clear();
    },
  };
}
