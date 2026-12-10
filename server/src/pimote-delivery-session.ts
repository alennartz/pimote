import type { DownloadOfferedUpdateEvent, PimoteEvent } from '../../shared/dist/index.js';
import type { DownloadManager } from './file-download/manager.js';
import { executeCancelFileSendTool, executeSendFileTool } from './file-download/tools.js';
import type { DeliveryActions } from './pimote-mcp-delivery.js';
import { createStaticHostSession } from './static-host/index.js';
import type { StaticHostRegistry, StaticHostStore } from './static-host/index.js';

export interface DeliveryServices {
  downloads: DownloadManager;
  registry: StaticHostRegistry;
  store: StaticHostStore;
  notifyDownload?: (scope: DeliveryScope, event: DownloadOfferedUpdateEvent) => void;
}

export interface DeliveryScope {
  sessionId: string;
  cwd: string;
  signal: AbortSignal;
  acceptsToolCalls(this: void): boolean;
  send(this: void, event: PimoteEvent): void;
}

export async function openDeliverySession(services: DeliveryServices, scope: DeliveryScope) {
  const { sessionId, cwd, signal, send } = scope;
  const { downloads, registry, store } = services;
  const reports = createStaticHostSession({
    registry,
    store,
    sessionId,
    emitCards: (cards) => send({ type: 'panel_update', sessionId, cards }),
    emitNavigate: (url) => send({ type: 'pimote_navigate', sessionId, url }),
  });
  const active = new Set<Promise<unknown>>();

  async function run<T>(operation: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    if (!scope.acceptsToolCalls()) {
      throw new Error('Delivery tools require an active session turn.');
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
    downloads.deactivate(sessionId);
    await reports.deactivate();
  }

  try {
    await reports.activate();
    await downloads.activate(sessionId, (update) => {
      send(update);
      if (update.cause === 'offered') {
        services.notifyDownload?.(scope, update);
      }
    });
    signal.throwIfAborted();
  } catch (error) {
    await dispose();
    throw error;
  }

  const actions: DeliveryActions = {
    offer: (input) => run(() => executeSendFileTool(input, { manager: downloads, sessionId, workspaceRoot: cwd })),
    cancel: (input) => run(() => executeCancelFileSendTool(input, { manager: downloads, sessionId, workspaceRoot: cwd })),
    host: (input) => run(() => reports.register(input)),
    remove: (input) => run(() => reports.remove(input)),
  };
  return {
    actions,
    snapshot: (): Array<PimoteEvent> => [
      { type: 'panel_update', sessionId, cards: reports.cards() },
      { type: 'download_update', sessionId, cause: 'restored', downloads: downloads.snapshot(sessionId) },
    ],
    dispose,
  };
}
