import { mount, unmount } from 'svelte';
import Mermaid from './Mermaid.svelte';

export function mountMermaid(host: HTMLElement, source: string): (() => void) | undefined {
  if (source.length > 16_000 || !source.trim() || /^\s*---/.test(source) || /%%\s*\{/.test(source)) {
    return;
  }
  const diagram = mount(Mermaid, { target: host, props: { source } });
  return () => void unmount(diagram);
}
