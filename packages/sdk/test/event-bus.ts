import type { EventBus } from '@earendil-works/pi-coding-agent';

export function createMockEventBus(): EventBus & { handlers: Map<string, Set<(data: unknown) => void>> } {
  const handlers = new Map<string, Set<(data: unknown) => void>>();
  return {
    handlers,
    emit(channel: string, data: unknown): void {
      const set = handlers.get(channel);
      if (set) {
        for (const handler of set) {
          handler(data);
        }
      }
    },
    on(channel: string, handler: (data: unknown) => void): () => void {
      let set = handlers.get(channel);
      if (!set) {
        set = new Set();
        handlers.set(channel, set);
      }
      set.add(handler);
      return () => {
        set.delete(handler);
      };
    },
  };
}
