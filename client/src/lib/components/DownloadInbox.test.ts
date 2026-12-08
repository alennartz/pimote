// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import { StubResizeObserver, queryHtml } from '../../test/dom-fixtures.js';
import DownloadInbox from './DownloadInbox.svelte';

vi.mock('#lib/stores/session-registry.svelte.js', () => ({
  sessionRegistry: {
    viewed: {
      sessionId: 'viewed',
      downloads: [{ id: 'file', filename: 'report.pdf', sizeBytes: 3, href: '/d/file' }],
    },
  },
}));

it('lets a keyboard user reach the native download from the inbox trigger', async () => {
  vi.stubGlobal('ResizeObserver', StubResizeObserver);
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
  const target = document.createElement('div');
  document.body.append(target);
  const component = mount(DownloadInbox, { target });
  try {
    flushSync();
    const trigger = queryHtml(target, 'button');
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await vi.waitFor(() => expect(document.activeElement?.getAttribute('href')).toBe('/d/file'));
    expect(document.activeElement?.hasAttribute('download')).toBe(true);
  } finally {
    await unmount(component);
    target.remove();
    vi.unstubAllGlobals();
  }
});
