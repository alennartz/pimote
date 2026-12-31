import type { DownloadOfferedUpdateEvent, PimoteEvent } from '../../shared/dist/index.js';
import type { DownloadManager } from './file-download/manager.js';
import { executeCancelFileSendTool, executeSendFileTool } from './file-download/tools.js';
import type { DeliveryActions } from './pimote-mcp-delivery.js';
import { createStaticHostConversation } from './static-host/index.js';
import type { StaticHostRegistry, StaticHostStore } from './static-host/index.js';

export interface DeliveryServices {
  downloads: DownloadManager;
  registry: StaticHostRegistry;
  store: StaticHostStore;
  notifyDownload?: (scope: DeliveryScope, event: DownloadOfferedUpdateEvent) => void;
}

export interface DeliveryScope {
  conversationId: string;
  cwd: string;
  signal: AbortSignal;
  acceptsToolCalls(this: void): boolean;
  send(this: void, event: PimoteEvent): void;
}

interface DeliveryConversation {
  scopes: Set<DeliveryScope>;
  ready: ReturnType<typeof activateDelivery>;
  closing?: Promise<void>;
}

// A replacement harness can open before its predecessor closes. Routes and downloads belong to the conversation, not either MCP bearer.
export function createDeliveryConversations(services: DeliveryServices) {
  const conversations = new Map<string, DeliveryConversation>();
  return async function acquire(scope: DeliveryScope) {
    const { conversationId } = scope;
    let conversation = conversations.get(conversationId);
    if (!conversation || conversation.closing) {
      const scopes = new Set<DeliveryScope>();
      conversation = { scopes, ready: activateDelivery(services, conversationId, scopes, conversation?.closing) };
      conversations.set(conversationId, conversation);
    }
    conversation.scopes.add(scope);
    const delivery = await conversation.ready.catch((error: unknown) => {
      if (conversations.get(conversationId) === conversation) {
        conversations.delete(conversationId);
      }
      throw error;
    });
    return {
      actions: delivery.actions(scope),
      snapshot: delivery.snapshot,
      dispose: async () => {
        if (conversation.scopes.delete(scope) && !conversation.scopes.size) {
          conversation.closing = delivery.dispose();
          try {
            await conversation.closing;
          } finally {
            if (conversations.get(conversationId) === conversation) {
              conversations.delete(conversationId);
            }
          }
        }
      },
    };
  };
}

async function activateDelivery(services: DeliveryServices, conversationId: string, scopes: ReadonlySet<DeliveryScope>, closing?: Promise<void>) {
  await closing;
  const { downloads, registry, store } = services;
  function send(event: PimoteEvent) {
    for (const scope of scopes) {
      if (!scope.signal.aborted) {
        scope.send(event);
      }
    }
  }
  const reports = createStaticHostConversation({
    registry,
    store,
    conversationId,
    emitCards: (cards) => send({ type: 'panel_update', conversationId, cards }),
    emitNavigate: (url) => send({ type: 'pimote_navigate', conversationId, url }),
  });
  const active = new Set<Promise<unknown>>();

  async function run<T>(scope: DeliveryScope, operation: () => Promise<T>): Promise<T> {
    scope.signal.throwIfAborted();
    if (!scopes.has(scope) || !scope.acceptsToolCalls()) {
      throw new Error('Delivery tools require an active conversation turn.');
    }
    const result = operation();
    active.add(result);
    try {
      return await result;
    } finally {
      active.delete(result);
    }
  }

  async function dispose(): Promise<void> {
    await Promise.allSettled(active);
    downloads.deactivate(conversationId);
    await reports.deactivate();
  }

  try {
    await reports.activate();
    await downloads.activate(conversationId, (update) => {
      send(update);
      if (update.cause === 'offered') {
        const scope = [...scopes].find((candidate) => !candidate.signal.aborted);
        if (scope) {
          services.notifyDownload?.(scope, update);
        }
      }
    });
  } catch (error) {
    await dispose();
    throw error;
  }

  return {
    actions(scope: DeliveryScope): DeliveryActions {
      const files = { manager: downloads, conversationId, workspaceRoot: scope.cwd };
      return {
        offer: (input) => run(scope, () => executeSendFileTool(input, files)),
        cancel: (input) => run(scope, () => executeCancelFileSendTool(input, files)),
        host: (input) => run(scope, () => reports.register(input)),
        remove: (input) => run(scope, () => reports.remove(input)),
      };
    },
    snapshot: (): Array<PimoteEvent> => [
      { type: 'panel_update', conversationId, cards: reports.cards() },
      { type: 'download_update', conversationId, cause: 'restored', downloads: downloads.snapshot(conversationId) },
    ],
    dispose,
  };
}
