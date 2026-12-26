import { attachmentPreview } from '../../shared/dist/index.js';
import type { SessionInfo } from '../../shared/dist/index.js';
import { extractHandoffOriginFromEntries } from './message-mapper.js';
import type { ManagedSlot } from './session-manager.js';
import type { FileSessionMetadataStore } from './session-metadata.js';
import type { SessionRecords } from './session-records.js';
import { NATIVE_SESSION_FEATURES } from './session-features.js';

interface Sources {
  records: Pick<SessionRecords, 'listSessionRecords'>;
  metadata: Pick<FileSessionMetadataStore, 'getArchivedLookup'> & Partial<Pick<FileSessionMetadataStore, 'getHandedOffFrom'>>;
  live?: () => ReadonlyArray<ManagedSlot>;
  external: (workspacePath: string) => ReadonlyArray<SessionInfo>;
}

type CatalogEntry = SessionInfo & { archived: boolean; firstMessage: string };

export function firstPrompt(session: ManagedSlot['session']): string {
  const content = session.messages.find((message) => message.role === 'user')?.content;
  const text = typeof content === 'string' ? content : Array.isArray(content) ? content.find((block) => block.type === 'text')?.text : undefined;
  return text ? attachmentPreview(text) : '';
}

/** One workspace's saved conversations, optionally including live Pi drafts without a file yet. */
export async function listWorkspaceSessions(workspacePath: string, sources: Sources, signal?: AbortSignal): Promise<Array<CatalogEntry>> {
  const records = await sources.records.listSessionRecords(workspacePath, { signal });
  const archived = sources.metadata.getArchivedLookup(records.map(({ path }) => path));
  const live = new Map(sources.live?.().map((slot) => [slot.sessionState.id, slot]));
  const externalRows = sources.external(workspacePath);
  // Active external harness records own their session ID when a conversation switched from Pi to External.
  const externalIds = new Set(externalRows.map((row) => row.id));
  const rows: Array<CatalogEntry> = [];
  for (const record of records) {
    if (externalIds.has(record.id)) {
      live.delete(record.id);
      continue;
    }
    const slot = live.get(record.id);
    live.delete(record.id);
    const handedOffFrom = sources.metadata.getHandedOffFrom?.(record.path) ?? (slot ? extractHandoffOriginFromEntries(slot.session.sessionManager.getEntries()) : undefined);
    rows.push({
      id: record.id,
      name: record.name,
      ...(handedOffFrom && { handedOffFrom }),
      features: NATIVE_SESSION_FEATURES,
      created: record.created.toISOString(),
      modified: record.modified.toISOString(),
      messageCount: record.messageCount,
      firstMessage: record.firstMessage,
      archived: archived.get(record.path) === true,
      liveStatus: slot?.sessionState.status ?? null,
      cwd: record.cwd,
    });
  }
  for (const [id, slot] of live) {
    if (slot.workspacePath !== workspacePath || externalIds.has(id)) {
      continue;
    }
    const now = new Date().toISOString();
    const handedOffFrom = extractHandoffOriginFromEntries(slot.session.sessionManager.getEntries());
    rows.push({
      id,
      features: NATIVE_SESSION_FEATURES,
      name: slot.session.sessionName ?? '',
      ...(handedOffFrom && { handedOffFrom }),
      created: now,
      modified: now,
      messageCount: slot.session.messages.length,
      firstMessage: firstPrompt(slot.session),
      archived: false,
      liveStatus: slot.sessionState.status,
      cwd: workspacePath,
    });
  }
  for (const row of externalRows) {
    rows.push({ ...row, firstMessage: row.firstMessage ?? '', archived: row.archived === true });
  }
  return rows;
}
