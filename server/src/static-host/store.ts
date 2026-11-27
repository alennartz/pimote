import type { CardColor } from '../../../shared/dist/index.js';
import { FileSessionJsonStore } from '../session-json-store.js';
import type { SessionJsonStore } from '../session-json-store.js';

/** One persisted entry; the in-memory `StaticHostRegistration.sessionId` is implicit from the filename. */
export interface StaticHostStoreEntry {
  slug: string;
  folderPath: string;
  cardMetadata: { title: string; tag?: string; color?: CardColor };
}

/** The on-disk shape of `<storeDir>/<sessionId>.json`. */
export interface StaticHostStoreFile {
  version: 1;
  entries: Array<StaticHostStoreEntry>;
}

/**
 * Per-session JSON persistence for the static-host extension.
 *
 * Static hosting owns the persisted document shape while the common session
 * store owns filesystem mechanics such as atomic replacement and corrupt-file
 * handling.
 */
function isRecord(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

function isUnknownArray(value: unknown): value is ReadonlyArray<unknown> {
  return Array.isArray(value);
}

function isCardColor(value: unknown): value is CardColor {
  return value === 'accent' || value === 'active' || value === 'success' || value === 'warning' || value === 'error' || value === 'muted';
}

function isStaticHostStoreEntry(value: unknown): value is StaticHostStoreEntry {
  if (
    !isRecord(value) ||
    !('slug' in value) ||
    typeof value.slug !== 'string' ||
    !('folderPath' in value) ||
    typeof value.folderPath !== 'string' ||
    !('cardMetadata' in value) ||
    !isRecord(value.cardMetadata)
  ) {
    return false;
  }
  const metadata = value.cardMetadata;
  return (
    'title' in metadata &&
    typeof metadata.title === 'string' &&
    (!('tag' in metadata) || metadata.tag === undefined || typeof metadata.tag === 'string') &&
    (!('color' in metadata) || metadata.color === undefined || isCardColor(metadata.color))
  );
}

function isStaticHostStoreFile(value: unknown): value is StaticHostStoreFile {
  return isRecord(value) && 'version' in value && value.version === 1 && 'entries' in value && isUnknownArray(value.entries) && value.entries.every(isStaticHostStoreEntry);
}

export type StaticHostStore = SessionJsonStore<StaticHostStoreFile>;

/** Filesystem-backed adapter for the static-host persistence contract. */
export class FileStaticHostStore implements StaticHostStore {
  private readonly delegate: SessionJsonStore<StaticHostStoreFile>;

  constructor(storeDir: string) {
    this.delegate = new FileSessionJsonStore<StaticHostStoreFile>(storeDir, isStaticHostStoreFile);
  }

  read(sessionId: string): Promise<StaticHostStoreFile | undefined> {
    return this.delegate.read(sessionId);
  }

  write(sessionId: string, file: StaticHostStoreFile): Promise<void> {
    return this.delegate.write(sessionId, file);
  }

  remove(sessionId: string): Promise<void> {
    return this.delegate.remove(sessionId);
  }
}
