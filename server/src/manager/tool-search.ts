import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

export function enableToolSearch(pi: ExtensionAPI): void {
  pi.on('session_start', () => {
    const active = pi.getActiveTools();
    if (!active.includes('tool_search')) {
      pi.setActiveTools([...active, 'tool_search']);
    }
  });
}
