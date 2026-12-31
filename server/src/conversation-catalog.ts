import { firstPrompt } from './conversation-history.js';
import type { ConversationInfo } from '../../shared/dist/index.js';
import type { ManagedSlot } from './conversation-manager.js';
import type { FileConversationMetadataStore } from './conversation-metadata.js';
import type { ConversationRecords } from './conversation-records.js';
import { NATIVE_CONVERSATION_FEATURES } from './conversation-features.js';

interface Sources {
  records: Pick<ConversationRecords, 'listConversationRecords'>;
  metadata: Pick<FileConversationMetadataStore, 'getArchivedLookup'>;
  live?: () => ReadonlyArray<ManagedSlot>;
  external: (workspacePath: string) => ReadonlyArray<ConversationInfo>;
}

type CatalogEntry = ConversationInfo & { archived: boolean; firstMessage: string };

/** One workspace's saved conversations, optionally including live Pi drafts without a file yet. */
export async function listWorkspaceConversations(workspacePath: string, sources: Sources, signal?: AbortSignal): Promise<Array<CatalogEntry>> {
  const records = await sources.records.listConversationRecords(workspacePath, { signal });
  const archived = sources.metadata.getArchivedLookup(records.map(({ path }) => path));
  const live = new Map(sources.live?.().map((slot) => [slot.conversationState.id, slot]));
  const externalRows = sources.external(workspacePath);
  // Active external harness records own their conversation ID when a conversation switched from Pi to External.
  const externalIds = new Set(externalRows.map((row) => row.id));
  const rows: Array<CatalogEntry> = [];
  for (const record of records) {
    if (externalIds.has(record.id)) {
      live.delete(record.id);
      continue;
    }
    const slot = live.get(record.id);
    live.delete(record.id);
    rows.push({
      id: record.id,
      name: record.name,
      features: NATIVE_CONVERSATION_FEATURES,
      created: record.created.toISOString(),
      modified: record.modified.toISOString(),
      messageCount: record.messageCount,
      firstMessage: record.firstMessage,
      archived: archived.get(record.path) === true,
      liveStatus: slot?.conversationState.status ?? null,
      cwd: record.cwd,
    });
  }
  for (const [id, slot] of live) {
    if (slot.workspacePath !== workspacePath || externalIds.has(id)) {
      continue;
    }
    const now = new Date().toISOString();
    rows.push({
      id,
      features: NATIVE_CONVERSATION_FEATURES,
      name: slot.session.sessionName ?? '',
      created: now,
      modified: now,
      messageCount: slot.session.messages.length,
      firstMessage: firstPrompt(slot.session) ?? '',
      archived: false,
      liveStatus: slot.conversationState.status,
      cwd: workspacePath,
    });
  }
  for (const row of externalRows) {
    rows.push({ ...row, firstMessage: row.firstMessage ?? '', archived: row.archived === true });
  }
  return rows;
}
