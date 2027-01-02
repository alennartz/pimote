export type WorkItemState = 'new' | 'active' | 'blocked' | 'done';

/** Source-owned metadata. An external ID is stable within one source. */
export interface WorkItemImport {
  externalId: string;
  title: string;
  description?: string;
  url?: string;
  priority?: number;
}

export interface WorkItemSourceClient {
  /** Aborted on reload or shutdown. Requests from an old client are rejected. */
  readonly signal: AbortSignal;
  /** Replace metadata for these IDs only. Does not change local state or queue membership. */
  upsert(items: ReadonlyArray<WorkItemImport>): Promise<void>;
  requestState(externalId: string, state: WorkItemState): Promise<void>;
  /** Park manually or clear the current park. */
  requestPark(externalId: string, parked: boolean): Promise<void>;
}

export type WorkItemEvent = {
  /** Stable across delivery attempts. */
  eventId: string;
  source: string;
  externalId: string;
  /** Pimote's persisted work item ID. */
  id: string;
  origin: 'pimote' | 'source';
} & (
  | { kind: 'state'; state: WorkItemState }
  | { kind: 'park'; parked: boolean }
  | { kind: 'task'; taskId: string | null }
  /** One person added or removed the item, not an exclusive claim. */
  | { kind: 'queue'; queued: boolean }
);

export interface WorkItemSource {
  readonly id: string;
  /** Called in the background after the extension runtime is installed. */
  start(client: WorkItemSourceClient): void | Promise<void>;
  /** At least once, in order within this source. Throw to retry. */
  onEvent?(event: WorkItemEvent, signal: AbortSignal): void | Promise<void>;
}
