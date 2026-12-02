/** Bounded-concurrency map preserving input order in the results. */
export async function mapWithConcurrency<T, R>(items: Array<T>, limit: number, fn: (item: T) => Promise<R>): Promise<Array<R>> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

/** Race `promise` against `signal` (DR-072): the caller rejects at once on
 *  abort while the raced work runs to completion — request paths abort,
 *  server-owned work finishes. The race subscribes to `promise`, so its
 *  eventual settlement never becomes an unhandled rejection. */
export function raceSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) {
      abort();
    } else {
      signal.addEventListener('abort', abort, { once: true });
    }
    void promise.finally(() => signal.removeEventListener('abort', abort)).then(resolve, reject);
  });
}
