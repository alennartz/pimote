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

interface DeliverySession {
  scopes: Set<DeliveryScope>;
  ready: ReturnType<typeof activateDelivery>;
  closing?: Promise<void>;
}

// A replacement harness can open before its predecessor closes. Routes and downloads belong to the session, not either MCP bearer.
export function createDeliverySessions(services: DeliveryServices) {
  const sessions = new Map<string, DeliverySession>();
  return async function acquire(scope: DeliveryScope) {
    const { sessionId } = scope;
    let session = sessions.get(sessionId);
    if (!session || session.closing) {
      const scopes = new Set<DeliveryScope>();
      session = { scopes, ready: activateDelivery(services, sessionId, scopes, session?.closing) };
      sessions.set(sessionId, session);
    }
    session.scopes.add(scope);
    const delivery = await session.ready.catch((error: unknown) => {
      if (sessions.get(sessionId) === session) {
        sessions.delete(sessionId);
      }
      throw error;
    });
    return {
      actions: delivery.actions(scope),
      snapshot: delivery.snapshot,
      dispose: async () => {
        if (session.scopes.delete(scope) && !session.scopes.size) {
          session.closing = delivery.dispose();
          try {
            await session.closing;
          } finally {
            if (sessions.get(sessionId) === session) {
              sessions.delete(sessionId);
            }
          }
        }
      },
    };
  };
}

async function activateDelivery(services: DeliveryServices, sessionId: string, scopes: ReadonlySet<DeliveryScope>, closing?: Promise<void>) {
  await closing;
  const { downloads, registry, store } = services;
  function send(event: PimoteEvent) {
    for (const scope of scopes) {
      if (!scope.signal.aborted) {
        scope.send(event);
      }
    }
  }
  const reports = createStaticHostSession({
    registry,
    store,
    sessionId,
    emitCards: (cards) => send({ type: 'panel_update', sessionId, cards }),
    emitNavigate: (url) => send({ type: 'pimote_navigate', sessionId, url }),
  });
  const active = new Set<Promise<unknown>>();

  async function run<T>(scope: DeliveryScope, operation: () => Promise<T>): Promise<T> {
    scope.signal.throwIfAborted();
    if (!scopes.has(scope) || !scope.acceptsToolCalls()) {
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
      const files = { manager: downloads, sessionId, workspaceRoot: scope.cwd };
      return {
        offer: (input) => run(scope, () => executeSendFileTool(input, files)),
        cancel: (input) => run(scope, () => executeCancelFileSendTool(input, files)),
        host: (input) => run(scope, () => reports.register(input)),
        remove: (input) => run(scope, () => reports.remove(input)),
      };
    },
    snapshot: (): Array<PimoteEvent> => [
      { type: 'panel_update', sessionId, cards: reports.cards() },
      { type: 'download_update', sessionId, cause: 'restored', downloads: downloads.snapshot(sessionId) },
    ],
    dispose,
  };
}
