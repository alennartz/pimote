import type { ChangeHistoryPatch, CompareChangeHistoryCommand, CompareChangeHistoryResponseData, GetChangePatchCommand } from '@pimote/shared';
import type { ReviewTransport } from './review.svelte.js';
import { readComparison, readPatch } from './review-response.js';

type Comparison = CompareChangeHistoryResponseData['comparison'];

class ReadCache<T> {
  private readonly ready = new Map<string, T>();
  private readonly pending = new Map<string, Promise<T>>();

  constructor(private readonly limit: number) {}

  private remember(key: string, value: T): void {
    this.ready.delete(key);
    this.ready.set(key, value);
    if (this.ready.size > this.limit) {
      const oldest = this.ready.keys().next();
      if (!oldest.done) {
        this.ready.delete(oldest.value);
      }
    }
  }

  merge(other: ReadCache<T>): void {
    for (const [key, value] of other.ready) {
      this.remember(key, value);
    }
  }

  get(key: string, load: () => Promise<T>, reusable: (value: T) => boolean): Promise<T> {
    const saved = this.ready.get(key);
    if (saved !== undefined) {
      this.remember(key, saved);
      return Promise.resolve(saved);
    }
    const active = this.pending.get(key);
    if (active) {
      return active;
    }
    const pending = load()
      .then((value) => {
        if (reusable(value)) {
          this.remember(key, value);
        }
        return value;
      })
      .finally(() => this.pending.delete(key));
    this.pending.set(key, pending);
    return pending;
  }
}

export class ReviewReads {
  private readonly comparisons = new ReadCache<Comparison>(32);
  private readonly patches = new ReadCache<ChangeHistoryPatch>(32);

  constructor(private readonly transport: ReviewTransport) {}

  merge(other: ReviewReads): void {
    this.comparisons.merge(other.comparisons);
    this.patches.merge(other.patches);
  }

  comparison(command: CompareChangeHistoryCommand, ids: ReadonlyArray<string>, initial?: Comparison): Promise<Comparison> {
    const { from, to, repoIds } = command;
    const key = JSON.stringify([from, to, ids, repoIds]);
    return this.comparisons.get(
      key,
      async () => {
        const result = initial ?? readComparison(await this.transport.send(command), from, to);
        return {
          from,
          to,
          repositories: ids.map(
            (checkoutId) => (repoIds.includes(checkoutId) ? result.repositories.find((repo) => repo.checkoutId === checkoutId) : undefined) ?? { kind: 'unavailable', checkoutId },
          ),
        };
      },
      (result) => result.repositories.every((repo) => repo.kind === 'available' || !repoIds.includes(repo.checkoutId)),
    );
  }

  patch(command: GetChangePatchCommand): Promise<ChangeHistoryPatch> {
    const { from, to, repoId, fileKey } = command;
    return this.patches.get(
      JSON.stringify([from, to, repoId, fileKey]),
      async () => readPatch(await this.transport.send(command)),
      (patch) => patch.kind !== 'unavailable',
    );
  }
}
