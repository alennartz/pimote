// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type { DownloadItem } from '@pimote/shared';
import { coordinateDownloadUpdate } from '#lib/download-coordinator.js';
import { downloadUi } from '#lib/stores/download-ui.svelte.js';

// The toast derives its offer from the viewed conversation; drive the registry
// seam through a mutable holder so each test sets it before mounting.
const { viewedConversation } = vi.hoisted(() => ({ viewedConversation: { value: null as { conversationId: string } | null } }));

vi.mock('#lib/stores/conversation-registry.svelte.js', () => ({
  conversationRegistry: {
    get viewed() {
      return viewedConversation.value;
    },
  },
}));

const { default: DownloadToast } = await import('./DownloadToast.svelte');

let destroy: (() => void) | null = null;

function render() {
  const target = document.createElement('div');
  document.body.append(target);
  const component = mount(DownloadToast, { target });
  destroy = () => unmount(component);
}

function offer(conversationId: string, item: DownloadItem): void {
  coordinateDownloadUpdate({ type: 'download_update', conversationId, cause: 'offered', offeredDownloadId: item.id, downloads: [item] }, downloadUi);
}

afterEach(() => {
  destroy?.();
  destroy = null;
  downloadUi.toastQueue = [];
  viewedConversation.value = null;
});

describe('download offer toasts are scoped to their conversation', () => {
  it("renders only the viewed conversation's offer", () => {
    offer('background-conversation', { id: 'bg-1', filename: 'background-report.pdf', sizeBytes: 1, href: '/d/bg-1' });
    offer('viewed-conversation', { id: 'fg-1', filename: 'viewed-report.pdf', sizeBytes: 2, href: '/d/fg-1' });
    viewedConversation.value = { conversationId: 'viewed-conversation' };
    render();
    flushSync();

    const text = document.body.textContent ?? '';
    expect(text).toContain('viewed-report.pdf');
    expect(document.querySelector('a[download][href="/d/fg-1"]')).not.toBeNull();
    expect(text).not.toContain('background-report.pdf');
  });

  it('renders nothing when no conversation is viewed', () => {
    offer('background-conversation', { id: 'bg-2', filename: 'orphan-report.pdf', sizeBytes: 1, href: '/d/bg-2' });
    viewedConversation.value = null;
    render();
    flushSync();

    expect(document.body.textContent ?? '').not.toContain('File ready to download');
  });
});
