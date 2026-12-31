import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { FileConversationJsonStore, gcConversationJsonStore } from '../conversation-json-store.js';
import type { ConversationJsonStore } from '../conversation-json-store.js';
import { createFileDownloadExtension } from './index.js';
import { createDownloadManager } from './manager.js';
import type { CreateDownloadManagerOptions, DownloadManager, DownloadStoreDocument, DownloadStoreEntry } from './manager.js';

/** Process-lifetime resources shared by the HTTP route and every pi conversation. */
export interface FileDownloadBootstrap {
  manager: DownloadManager;
  extensionFactory: ExtensionFactory;
}

export interface FileDownloadBootstrapDependencies {
  createStore(storeDir: string): ConversationJsonStore<DownloadStoreDocument>;
  gc(args: { storeDir: string; validConversationIds: Set<string> }): Promise<void>;
  createManager(options: CreateDownloadManagerOptions): DownloadManager;
  createExtension(options: { manager: DownloadManager }): ExtensionFactory;
}

interface DownloadStoreCandidate {
  version?: unknown;
  downloads?: unknown;
  id?: unknown;
  sourcePath?: unknown;
  workspaceRoot?: unknown;
  filename?: unknown;
  sizeBytes?: unknown;
}

function isDownloadStoreObject(value: unknown): value is DownloadStoreCandidate {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUnknownArray(value: unknown): value is ReadonlyArray<unknown> {
  return Array.isArray(value);
}

function isDownloadStoreEntry(value: unknown): value is DownloadStoreEntry {
  return (
    isDownloadStoreObject(value) &&
    typeof value.id === 'string' &&
    typeof value.sourcePath === 'string' &&
    typeof value.workspaceRoot === 'string' &&
    typeof value.filename === 'string' &&
    typeof value.sizeBytes === 'number' &&
    Number.isFinite(value.sizeBytes) &&
    value.sizeBytes >= 0
  );
}

function isDownloadStoreDocument(value: unknown): value is DownloadStoreDocument {
  return isDownloadStoreObject(value) && value.version === 1 && isUnknownArray(value.downloads) && value.downloads.every(isDownloadStoreEntry);
}

const defaultDependencies: FileDownloadBootstrapDependencies = {
  createStore: (storeDir) => new FileConversationJsonStore<DownloadStoreDocument>(storeDir, isDownloadStoreDocument),
  gc: gcConversationJsonStore,
  createManager: createDownloadManager,
  createExtension: createFileDownloadExtension,
};

/**
 * Build the single download manager and extension factory for one server
 * process. A null allow-list means conversation enumeration failed, so GC is
 * deliberately skipped rather than treating every persisted registration as
 * an orphan.
 */
export async function bootstrapFileDownloads(
  args: { storeDir: string; validConversationIds: Set<string> | null },
  dependencies: FileDownloadBootstrapDependencies = defaultDependencies,
): Promise<FileDownloadBootstrap> {
  const store = dependencies.createStore(args.storeDir);
  if (args.validConversationIds) {
    await dependencies.gc({ storeDir: args.storeDir, validConversationIds: args.validConversationIds });
  }
  const manager = dependencies.createManager({ store });
  return { manager, extensionFactory: dependencies.createExtension({ manager }) };
}
