import type { ExtensionUiRequestEvent, PimoteEvent } from '@pimote/shared';
import { connection } from '#lib/stores/connection.svelte.js';
import { getExtensionUiQueue } from '#lib/stores/extension-ui-queue.svelte.js';
import { ExtensionEditorWorkspaceHost } from '#lib/extension-editor-workspace.js';
import type { EditorRequest, EditorWorkspaceKey, EditorWireAnswer } from '#lib/extension-editor-workspace.js';

let singleton: ExtensionEditorWorkspaceHost | null = null;

function editorRequest(event: ExtensionUiRequestEvent): EditorRequest {
  return {
    key: { conversationId: event.conversationId, requestId: event.requestId },
    ...(typeof event.title === 'string' && { title: event.title }),
    ...(typeof event.message === 'string' && { message: event.message }),
    ...(typeof event.prefill === 'string' && { prefill: event.prefill }),
  };
}

function sameKey(left: EditorWorkspaceKey, right: EditorWorkspaceKey): boolean {
  return left.conversationId === right.conversationId && left.requestId === right.requestId;
}

function createHost(): ExtensionEditorWorkspaceHost {
  const uiQueue = getExtensionUiQueue();
  const host = new ExtensionEditorWorkspaceHost({
    sendResponse: (key: EditorWorkspaceKey, answer: EditorWireAnswer) => uiQueue.sendResponse(key.requestId, key.conversationId, answer),
    isModalOwner: (key) => {
      const current = uiQueue.modalCurrent;
      return current !== null && sameKey(current, key);
    },
  });

  connection.onEvent((event: PimoteEvent) => {
    if (event.type === 'extension_ui_request') {
      if (event.method === 'editor') {
        host.ingestRequest(editorRequest(event));
      }
      host.refresh();
      return;
    }
    if (event.type === 'extension_ui_resolved') {
      host.resolved({ conversationId: event.conversationId, requestId: event.requestId });
      return;
    }
    if (event.type === 'conversation_restore') {
      if (event.status === 'started') {
        host.restoreStarted(event.conversationId);
      } else {
        host.restoreCompleted(event.conversationId);
      }
      return;
    }
    if (event.type === 'conversation_closed') {
      host.conversationClosed(event.conversationId);
      return;
    }
    if (event.type === 'conversation_replaced') {
      host.conversationReplaced(event.oldConversationId, event.newConversationId);
    }
  });

  // These callbacks cover local restore failures and profile-driven removal,
  // which do not always produce a conversation_closed wire event.
  connection.onConversationRestoreComplete?.((conversationId) => host.restoreBarrier(conversationId));
  connection.onConversationUnavailable?.((conversationId) => host.conversationClosed(conversationId));

  return host;
}

/** The route-independent editor workspace host. */
export function getExtensionEditorHost(): ExtensionEditorWorkspaceHost {
  return (singleton ??= createHost());
}
