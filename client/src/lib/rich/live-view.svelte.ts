import { unmount } from 'svelte';
import type { mount } from 'svelte';

export type LiveView = { update(source: string): boolean; dispose: () => void };

export function liveView<T>(parse: (source: string) => T | undefined, render: (host: HTMLElement, read: () => T) => ReturnType<typeof mount>) {
  return (host: HTMLElement, source: string): LiveView | undefined => {
    const first = parse(source);
    if (first === undefined) {
      return;
    }
    let value = $state.raw<T>(first);
    const view = render(host, () => value);
    return {
      update(next) {
        const data = parse(next);
        if (data === undefined) {
          return false;
        }
        value = data;
        return true;
      },
      dispose: () => void unmount(view),
    };
  };
}

export function parseObject(source: string): object | undefined {
  try {
    const data: unknown = JSON.parse(source);
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      return data;
    }
  } catch {
    return;
  }
}
