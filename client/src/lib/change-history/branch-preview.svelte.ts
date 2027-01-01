import { untrack } from 'svelte';
import type { ChangeHistoryBranchPreview, GetChangeHistoryPreviewResponseData, PimoteEvent } from '@pimote/shared';
import { connection } from '#lib/stores/connection.svelte.js';
import { isObject } from '#lib/wire-guards.js';

function isPreviewData(data: unknown): data is GetChangeHistoryPreviewResponseData {
  return isObject(data) && 'preview' in data && (data.preview === null || (isObject(data.preview) && 'repositories' in data.preview && Array.isArray(data.preview.repositories)));
}

export function fileCount({ counts }: ChangeHistoryBranchPreview['repositories'][number]) {
  return counts ? counts.addedFiles + counts.modifiedFiles + counts.deletedFiles + counts.renamedFiles : 0;
}

/** Read once while visible; coalesce invalidations received during the read. */
export function watchBranchPreview(target: () => { conversationId: string; childConversationId?: string; details?: boolean } | null, visible: () => boolean = () => true) {
  let preview = $state.raw<ChangeHistoryBranchPreview | null>();
  let message = $state<string | null>(null);

  $effect(() => {
    const scope = target();
    preview = undefined;
    message = null;
    if (!scope || connection.status !== 'connected') {
      return;
    }

    const request = { type: 'get_change_history_preview' as const, ...scope };
    let active = true;
    let pending = false;
    let invalidated = false;
    let historyId: string | undefined;
    let unsubscribe: (() => void) | undefined;

    function invalidate(event: PimoteEvent): void {
      if (event.type !== 'change_history_changed' || event.conversationId !== request.conversationId || (historyId && event.historyId !== historyId)) {
        return;
      }
      invalidated = true;
      if (visible()) {
        void load();
      }
    }

    async function load(): Promise<void> {
      if (pending || (!invalidated && preview !== undefined)) {
        return;
      }
      unsubscribe ??= connection.onEvent(invalidate);
      pending = true;
      do {
        invalidated = false;
        message = null;
        try {
          const result = await connection.send(request);
          if (!result.success) {
            throw new Error(result.error ?? 'Conversation changes are unavailable.');
          }
          const data = result.data;
          if (!isPreviewData(data)) {
            throw new Error('Conversation changes are unavailable.');
          }
          if (active && !invalidated) {
            preview = data.preview;
            historyId = preview?.historyId;
          }
        } catch (error) {
          if (active && !invalidated) {
            preview = undefined;
            message = error instanceof Error ? error.message : 'Conversation changes are unavailable.';
          }
        }
      } while (active && visible() && invalidated);
      pending = false;
    }

    $effect(() => {
      if (visible()) {
        void untrack(load);
      }
    });

    return () => {
      active = false;
      unsubscribe?.();
    };
  });
  return {
    get preview() {
      return preview;
    },
    get message() {
      return message;
    },
  };
}
