import type { FullResyncEvent } from '../../shared/dist/index.js';
import { NATIVE_HARNESS_ID } from './conversation-features.js';
import { readPiTranscript } from './conversation-history.js';
import type { ConversationRecordLocation } from './conversation-records.js';
import type { ExternalConversationRecord } from './external-conversation-storage.js';
import { savedTranscriptMessages } from './transcript-history.js';

type PiRecord = ConversationRecordLocation & { id: string };

async function piTranscript(record: PiRecord) {
  const { name, branch } = await readPiTranscript(record.sessionFilePath, record.workspacePath, record.id, 'archive');
  return {
    messages: savedTranscriptMessages(branch),
    branchEntryIds: branch.map((entry) => entry.id),
    harnessId: NATIVE_HARNESS_ID,
    harnessLabel: 'Pi',
    conversationName: name,
  };
}

export async function archivedConversationSnapshot(record: PiRecord | ExternalConversationRecord, changeHistoryAvailable = false): Promise<FullResyncEvent> {
  const { messages, branchEntryIds, ...metadata } =
    'messages' in record
      ? {
          messages: record.messages.filter((message) => message.role !== 'custom' || message.display !== false),
          branchEntryIds: undefined,
          harnessId: record.harnessId,
          harnessLabel: record.harnessLabel,
          conversationName: record.name ?? record.harnessTitle,
          tokenUsage: record.tokenUsage,
        }
      : await piTranscript(record);
  return {
    type: 'full_resync',
    conversationId: record.id,
    messages,
    branchEntryIds,
    state: {
      ...metadata,
      conversationId: record.id,
      cwd: record.workspacePath,
      messageCount: messages.length,
      features: changeHistoryAvailable ? ['changeHistory'] : [],
      sessionFile: undefined,
      model: null,
      thinkingLevel: 'off',
      availableThinkingLevels: [],
      isStreaming: false,
      isCompacting: false,
      autoCompactionEnabled: false,
    },
  };
}
