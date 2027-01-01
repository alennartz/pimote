// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { flushSync } from 'svelte';
import { toStore } from 'svelte/store';
import type { DownloadItem, DownloadUpdateEvent } from '@pimote/shared';
import { coordinateDownloadUpdate } from '../download-coordinator.js';
import { DownloadUiStore } from './download-ui.svelte.js';

const itemA: DownloadItem = { id: 'offer-a', filename: 'report-a.pdf', sizeBytes: 42, href: '/d/offer-a' };
const itemB: DownloadItem = { id: 'offer-b', filename: 'report-b.pdf', sizeBytes: 43, href: '/d/offer-b' };

function offered(conversationId: string, item: DownloadItem): DownloadUpdateEvent {
  return { type: 'download_update', conversationId, cause: 'offered', offeredDownloadId: item.id, downloads: [item] };
}

function snapshot(conversationId: string, downloads: Array<DownloadItem>): DownloadUpdateEvent {
  return { type: 'download_update', conversationId, cause: 'consumed', downloads };
}

describe('DownloadUiStore toast scoping', () => {
  it('updates reactive consumers when offers are added and removed', () => {
    const store = new DownloadUiStore();
    let current: string | null = null;
    const unsubscribe = toStore(() => store.currentToastFor('conversation-a')?.item.id ?? null).subscribe((id) => {
      current = id;
    });

    try {
      coordinateDownloadUpdate(offered('conversation-b', itemB), store);
      flushSync();
      expect(current).toBeNull();

      coordinateDownloadUpdate(offered('conversation-a', itemA), store);
      flushSync();
      expect(current).toBe('offer-a');

      store.reconcileDownloadUpdate(snapshot('conversation-b', []));
      flushSync();
      expect(current).toBe('offer-a');

      store.reconcileDownloadUpdate(snapshot('conversation-a', []));
      flushSync();
      expect(current).toBeNull();

      coordinateDownloadUpdate(offered('conversation-a', itemA), store);
      flushSync();
      expect(current).toBe('offer-a');

      store.clearConversation('conversation-a');
      flushSync();
      expect(current).toBeNull();
    } finally {
      unsubscribe();
    }
  });

  it("surfaces the viewed conversation's offer even when another conversation's heads the queue", () => {
    const store = new DownloadUiStore();
    coordinateDownloadUpdate(offered('conversation-b', itemB), store);
    coordinateDownloadUpdate(offered('conversation-a', itemA), store);

    expect(store.currentToastFor('conversation-a')?.item.id).toBe('offer-a');
    expect(store.currentToastFor('conversation-b')?.item.id).toBe('offer-b');
    expect(store.currentToastFor('conversation-c')).toBeNull();
    expect(store.currentToastFor(null)).toBeNull();
  });

  it('dismisses by offer id wherever the offer sits in the queue', () => {
    const store = new DownloadUiStore();
    coordinateDownloadUpdate(offered('conversation-b', itemB), store);
    coordinateDownloadUpdate(offered('conversation-a', itemA), store);

    store.dismissDownloadToast('offer-a');

    expect(store.currentToastFor('conversation-a')).toBeNull();
    expect(store.currentToastFor('conversation-b')?.item.id).toBe('offer-b');
  });

  it("keeps other conversations' offers when one conversation's snapshot consumes them", () => {
    const store = new DownloadUiStore();
    coordinateDownloadUpdate(offered('conversation-b', itemB), store);
    coordinateDownloadUpdate(offered('conversation-a', itemA), store);

    store.reconcileDownloadUpdate(snapshot('conversation-b', []));

    expect(store.currentToastFor('conversation-b')).toBeNull();
    expect(store.currentToastFor('conversation-a')?.item.id).toBe('offer-a');
  });
});
