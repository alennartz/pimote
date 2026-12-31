import { randomUUID } from 'node:crypto';
import type { DownloadItem, DownloadUpdateEvent } from '../../../shared/dist/index.js';
import type { ConversationJsonStore } from '../conversation-json-store.js';
import { validateDownloadSource } from './source.js';

export type { DownloadItem, DownloadOfferedUpdateEvent, DownloadSnapshotUpdateEvent, DownloadUpdateCause, DownloadUpdateEvent } from '../../../shared/dist/index.js';

/** Persisted server-only registration data. Never sent over the wire. */
export interface DownloadStoreEntry {
  id: string;
  sourcePath: string;
  workspaceRoot: string;
  filename: string;
  sizeBytes: number;
}

/** On-disk document for one owning conversation. */
export interface DownloadStoreDocument {
  version: 1;
  downloads: Array<DownloadStoreEntry>;
}

export interface OfferDownloadInput {
  conversationId: string;
  workspaceRoot: string;
  path: string;
}

/** Server-only result of atomically consuming one registration. */
export interface DownloadClaim {
  conversationId: string;
  sourcePath: string;
  workspaceRoot: string;
  filename: string;
}

export interface DownloadManager {
  activate(conversationId: string, publish: (update: DownloadUpdateEvent) => void): Promise<void>;
  deactivate(conversationId: string): void;
  /** Detach an ephemeral chat's publisher while keeping its offers claimable. */
  detach(conversationId: string): void;
  offer(input: OfferDownloadInput): Promise<DownloadItem>;
  cancel(conversationId: string, id: string): Promise<{ cancelled: boolean }>;
  /** Rejects when durable single-use removal cannot complete; callers must serve no bytes. */
  claim(id: string): Promise<DownloadClaim | undefined>;
  snapshot(conversationId: string): Array<DownloadItem>;
}

export interface CreateDownloadManagerOptions {
  store: ConversationJsonStore<DownloadStoreDocument>;
}

type SnapshotCause = 'restored' | 'consumed' | 'revoked';

function cloneEntry(entry: DownloadStoreEntry): DownloadStoreEntry {
  return {
    id: entry.id,
    sourcePath: entry.sourcePath,
    workspaceRoot: entry.workspaceRoot,
    filename: entry.filename,
    sizeBytes: entry.sizeBytes,
  };
}

function isDownloadStoreEntry(value: unknown): value is DownloadStoreEntry {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const entry = value as Partial<DownloadStoreEntry>;
  return (
    typeof entry.id === 'string' &&
    typeof entry.sourcePath === 'string' &&
    typeof entry.workspaceRoot === 'string' &&
    typeof entry.filename === 'string' &&
    typeof entry.sizeBytes === 'number' &&
    Number.isFinite(entry.sizeBytes) &&
    entry.sizeBytes >= 0
  );
}

function entriesFrom(document: DownloadStoreDocument | undefined): Array<DownloadStoreEntry> {
  if (!document || document.version !== 1 || !Array.isArray(document.downloads)) {
    return [];
  }
  return document.downloads.filter(isDownloadStoreEntry).map(cloneEntry);
}

function toDownloadItem(entry: DownloadStoreEntry): DownloadItem {
  return {
    id: entry.id,
    filename: entry.filename,
    sizeBytes: entry.sizeBytes,
    href: `/d/${entry.id}`,
  };
}

/** Build the process-lifetime manager used by the extension and HTTP route. */
export function createDownloadManager(options: CreateDownloadManagerOptions): DownloadManager {
  const activeEntriesByConversation = new Map<string, Array<DownloadStoreEntry>>();
  const publishersByConversation = new Map<string, (update: DownloadUpdateEvent) => void>();
  const activeConversationById = new Map<string, string>();
  const persistenceQueues = new Map<string, Promise<void>>();
  const reservedClaimIds = new Set<string>();
  const lifecycleVersions = new Map<string, number>();
  const detachedConversations = new Set<string>();

  function serializeConversation<T>(conversationId: string, operation: () => Promise<T>): Promise<T> {
    const previous = persistenceQueues.get(conversationId) ?? Promise.resolve();
    const result = previous.then(operation, operation);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    persistenceQueues.set(conversationId, settled);
    void settled.then(() => {
      if (persistenceQueues.get(conversationId) === settled) {
        persistenceQueues.delete(conversationId);
      }
    });
    return result;
  }

  function advanceLifecycle(conversationId: string): number {
    const version = (lifecycleVersions.get(conversationId) ?? 0) + 1;
    lifecycleVersions.set(conversationId, version);
    return version;
  }

  function removeActiveEntries(conversationId: string): void {
    const entries = activeEntriesByConversation.get(conversationId);
    if (entries) {
      for (const entry of entries) {
        if (activeConversationById.get(entry.id) === conversationId) {
          activeConversationById.delete(entry.id);
        }
      }
    }
    activeEntriesByConversation.delete(conversationId);
  }

  function replaceActiveEntries(conversationId: string, entries: Array<DownloadStoreEntry>): void {
    removeActiveEntries(conversationId);
    const copiedEntries = entries.map(cloneEntry);
    activeEntriesByConversation.set(conversationId, copiedEntries);
    for (const entry of copiedEntries) {
      activeConversationById.set(entry.id, conversationId);
    }
  }

  function activeSnapshot(conversationId: string): Array<DownloadItem> {
    return (activeEntriesByConversation.get(conversationId) ?? []).map(toDownloadItem);
  }

  function publishSnapshot(conversationId: string, cause: SnapshotCause): void {
    const publish = publishersByConversation.get(conversationId);
    if (!publish) {
      return;
    }
    publish({ type: 'download_update', conversationId, cause, downloads: activeSnapshot(conversationId) });
  }

  function publishOffer(conversationId: string, offeredDownloadId: string): void {
    const publish = publishersByConversation.get(conversationId);
    if (!publish) {
      return;
    }
    publish({ type: 'download_update', conversationId, cause: 'offered', offeredDownloadId, downloads: activeSnapshot(conversationId) });
  }

  async function persistEntries(conversationId: string, entries: Array<DownloadStoreEntry>): Promise<void> {
    if (entries.length === 0) {
      await options.store.remove(conversationId);
      return;
    }
    await options.store.write(conversationId, { version: 1, downloads: entries.map(cloneEntry) });
  }

  function nextOpaqueId(entries: Array<DownloadStoreEntry>): string {
    let id: string;
    do {
      id = randomUUID();
    } while (activeConversationById.has(id) || reservedClaimIds.has(id) || entries.some((entry) => entry.id === id));
    return id;
  }

  return {
    async activate(conversationId, publish): Promise<void> {
      const lifecycleVersion = advanceLifecycle(conversationId);
      detachedConversations.delete(conversationId);
      await serializeConversation(conversationId, async () => {
        const entries = entriesFrom(await options.store.read(conversationId));
        if (lifecycleVersions.get(conversationId) !== lifecycleVersion) {
          return;
        }
        replaceActiveEntries(conversationId, entries);
        if (!detachedConversations.has(conversationId)) {
          publishersByConversation.set(conversationId, publish);
        }
        publishSnapshot(conversationId, 'restored');
      });
    },

    deactivate(conversationId): void {
      advanceLifecycle(conversationId);
      detachedConversations.delete(conversationId);
      publishersByConversation.delete(conversationId);
      removeActiveEntries(conversationId);
    },

    detach(conversationId): void {
      detachedConversations.add(conversationId);
      publishersByConversation.delete(conversationId);
    },

    async offer(input): Promise<DownloadItem> {
      const source = await validateDownloadSource({ sourcePath: input.path, workspaceRoot: input.workspaceRoot });
      return serializeConversation(input.conversationId, async () => {
        const entries = entriesFrom(await options.store.read(input.conversationId));
        const entry: DownloadStoreEntry = {
          id: nextOpaqueId(entries),
          sourcePath: input.path,
          workspaceRoot: input.workspaceRoot,
          filename: source.filename,
          sizeBytes: source.sizeBytes,
        };
        const nextEntries = [...entries, entry];
        await persistEntries(input.conversationId, nextEntries);

        if (activeEntriesByConversation.has(input.conversationId)) {
          replaceActiveEntries(input.conversationId, nextEntries);
          publishOffer(input.conversationId, entry.id);
        }
        return toDownloadItem(entry);
      });
    },

    async cancel(conversationId, id): Promise<{ cancelled: boolean }> {
      return serializeConversation(conversationId, async () => {
        const entries = entriesFrom(await options.store.read(conversationId));
        const entryIndex = entries.findIndex((entry) => entry.id === id);
        if (entryIndex === -1) {
          return { cancelled: false };
        }

        const nextEntries = entries.filter((entry) => entry.id !== id);
        await persistEntries(conversationId, nextEntries);

        if (activeEntriesByConversation.has(conversationId)) {
          replaceActiveEntries(conversationId, nextEntries);
          publishSnapshot(conversationId, 'revoked');
        }
        return { cancelled: true };
      });
    },

    claim(id): Promise<DownloadClaim | undefined> {
      const conversationId = activeConversationById.get(id);
      if (!conversationId || reservedClaimIds.has(id)) {
        return Promise.resolve(undefined);
      }

      reservedClaimIds.add(id);
      return serializeConversation(conversationId, async () => {
        try {
          const entries = entriesFrom(await options.store.read(conversationId));
          const entryIndex = entries.findIndex((entry) => entry.id === id);
          if (entryIndex === -1) {
            return undefined;
          }

          const entry = entries[entryIndex];
          const nextEntries = entries.filter((candidate) => candidate.id !== id);
          await persistEntries(conversationId, nextEntries);

          if (activeEntriesByConversation.has(conversationId)) {
            replaceActiveEntries(conversationId, nextEntries);
            publishSnapshot(conversationId, 'consumed');
          } else if (activeConversationById.get(id) === conversationId) {
            activeConversationById.delete(id);
          }

          return {
            conversationId,
            sourcePath: entry.sourcePath,
            workspaceRoot: entry.workspaceRoot,
            filename: entry.filename,
          };
        } finally {
          reservedClaimIds.delete(id);
        }
      });
    },

    snapshot(conversationId): Array<DownloadItem> {
      return activeSnapshot(conversationId);
    },
  };
}
