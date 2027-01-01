import { SvelteMap } from 'svelte/reactivity';
import type { DownloadUpdateEvent } from '@pimote/shared';
import type { DownloadToastSink } from '../download-coordinator.js';
import type { DownloadToastModel } from '../download-presentation.js';

/**
 * Ephemeral UI state for offered downloads.
 *
 * Download snapshots remain owned by ConversationRegistry. This holder only queues
 * actionable toast models (surfaced only while their owning conversation is viewed)
 * and carries a one-conversation request to open the viewed conversation's fallback inbox.
 */
export class DownloadUiStore implements DownloadToastSink {
  toastQueue: Array<DownloadToastModel> = $state([]);
  inboxOpenConversationId: string | null = $state(null);
  private readonly toastConversationIds = new SvelteMap<string, string>();

  /** First queued offer owned by the viewed conversation. Offers from background
   *  conversations stay queued but hidden until their conversation is viewed. */
  currentToastFor(viewedConversationId: string | null): DownloadToastModel | null {
    if (!viewedConversationId) {
      return null;
    }
    return this.toastQueue.find((toast) => this.toastConversationIds.get(toast.item.id) === viewedConversationId) ?? null;
  }

  showDownloadToast(toast: DownloadToastModel): void {
    this.toastQueue = [...this.toastQueue, toast];
  }

  reconcileDownloadUpdate(event: DownloadUpdateEvent): void {
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- ephemeral comparison set, not UI state
    const liveIds = new Set(event.downloads.map((item) => item.id));
    for (const item of event.downloads) {
      this.toastConversationIds.set(item.id, event.conversationId);
    }

    // Every protocol update is a full replacement snapshot. Remove only
    // queued offers belonging to this conversation that are no longer actionable;
    // offers from other conversations remain visible.
    this.toastQueue = this.toastQueue.filter((toast) => {
      const owner = this.toastConversationIds.get(toast.item.id);
      return owner !== event.conversationId || liveIds.has(toast.item.id);
    });

    for (const [id, owner] of this.toastConversationIds) {
      if (owner === event.conversationId && !liveIds.has(id)) {
        this.toastConversationIds.delete(id);
      }
    }
  }

  /** Remove actionable offers when their owning conversation leaves the registry. */
  clearConversation(conversationId: string): void {
    this.toastQueue = this.toastQueue.filter((toast) => this.toastConversationIds.get(toast.item.id) !== conversationId);
    for (const [id, owner] of this.toastConversationIds) {
      if (owner === conversationId) {
        this.toastConversationIds.delete(id);
      }
    }
    if (this.inboxOpenConversationId === conversationId) {
      this.inboxOpenConversationId = null;
    }
  }

  /** Dismiss the offer identified by id, wherever it sits in the queue. */
  dismissDownloadToast(toastId: string): void {
    this.toastQueue = this.toastQueue.filter((toast) => toast.item.id !== toastId);
  }

  openDownloadInbox(conversationId: string): void {
    this.inboxOpenConversationId = conversationId;
  }

  /**
   * Claim a notification-driven open request only when its owner is viewed.
   * A compact desktop and mobile presenter can both exist, so the active
   * viewport claims the request before it opens its own dropdown.
   */
  takeDownloadInboxOpenRequest(conversationId: string): boolean {
    if (this.inboxOpenConversationId !== conversationId) {
      return false;
    }
    this.inboxOpenConversationId = null;
    return true;
  }
}

export const downloadUi = new DownloadUiStore();
