import { randomUUID } from 'node:crypto';
import { Value } from 'typebox/value';
import type { Control } from './control.js';
import { offline } from './peer.js';
import type { Topology } from './topology.js';
import { interpreterIdSchema } from './wire.js';
import type { QueueSubscription, Reply } from './wire.js';

export type ServeQueue = (address: { user: string; shareManager: boolean; origin: string; interpreterId: string }, notify: (event: unknown) => void) => QueueSubscription;

export type QueuePeers = {
  origins(): Array<string>;
  request(origin: string, command: unknown): Promise<Reply>;
  close(): void;
};

type Binding = { path: ReadonlyArray<string>; subscription: QueueSubscription };

/** A call follows the currently selected data routes, never an alternate route
 * that happens to offer different permissions or a newer protocol. */
export class QueueLink {
  constructor(
    private readonly topology: Topology,
    private readonly control: Control,
  ) {}

  displayName(origin: string) {
    return this.topology.displayName(origin);
  }

  follow(user: string, interpreterId: string, changed: (origin: string, event: unknown) => void): QueuePeers {
    if (!Value.Check(interpreterIdSchema, interpreterId)) {
      throw new Error('Expected a native interpreter conversation ID');
    }
    const peers = new Map<string, Binding>();
    const reconcile = (initial = false) => {
      const updates = new Set<string>();
      for (const [origin, binding] of peers) {
        if (binding.path !== this.topology.queueRoute(origin)) {
          peers.delete(origin);
          binding.subscription.close();
          updates.add(origin);
        }
      }
      for (const origin of this.topology.routes()) {
        const path = this.topology.queueRoute(origin);
        if (!path || peers.has(origin)) {
          continue;
        }
        const spec = { watch: randomUUID(), path: [...path], origin, user, interpreterId, shareManager: this.topology.sharesManager(origin) };
        const subscription = this.control.watchQueue(spec, (notice) => {
          if (peers.get(origin)?.subscription !== subscription) {
            return;
          }
          if ('queueEvent' in notice) {
            changed(origin, notice.queueEvent);
          } else {
            peers.delete(origin);
            subscription?.close();
            changed(origin, undefined);
          }
        });
        if (subscription) {
          peers.set(origin, { path, subscription });
          updates.add(origin);
        }
      }
      if (!initial) {
        for (const origin of updates) {
          changed(origin, undefined);
        }
      }
    };
    reconcile(true);
    const unsubscribe = this.topology.onChange(reconcile);
    return {
      origins: () => [...peers.keys()].sort(),
      request: async (origin, command) => {
        const binding = peers.get(origin);
        if (!binding) {
          return offline;
        }
        const result = await binding.subscription.request(command);
        return peers.get(origin) === binding ? result : offline;
      },
      close: () => {
        unsubscribe();
        for (const { subscription } of peers.values()) {
          subscription.close();
        }
        peers.clear();
      },
    };
  }
}
