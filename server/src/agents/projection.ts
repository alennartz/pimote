import { basename } from 'node:path';
import { AGENT_CONVERSATION_FEATURES } from '../../../shared/dist/index.js';
import type { SessionMessageEntry } from '@earendil-works/pi-coding-agent';
import type {
  FullResyncEvent,
  PimoteConversationEvent,
  ConversationMeta,
  ConversationSettingsChangedEvent,
  ConversationState,
  TranscriptAttachment,
  TranscriptSyncEvent,
  TranscriptWindow,
  TranscriptQuery,
} from '../../../shared/dist/index.js';
import { EventBuffer } from '../event-buffer.js';
import { mapAgentMessage, mapContextEntries } from '../message-mapper.js';
import { agentContent, agentWindow, asEntry, readBack, view } from './history.js';
import type { RecordMessage } from './history.js';
import type { AgentChat } from './runtime.js';

type Listener = (event: PimoteConversationEvent | ConversationSettingsChangedEvent) => void;
type Chat = Pick<
  AgentChat,
  'id' | 'folder' | 'historyPage' | 'totalUsage' | 'subscribe' | 'onClose' | 'settings' | 'isStreaming' | 'streamingMessage' | 'usage' | 'queue' | 'runningToolCallIds'
>;

const projections = new WeakMap<Chat, Promise<AgentProjection>>();

export function agentProjection(chat: Chat): Promise<AgentProjection> {
  let projection = projections.get(chat);
  if (!projection) {
    projection = createProjection(chat).catch((error: unknown) => {
      projections.delete(chat);
      throw error;
    });
    projections.set(chat, projection);
  }
  return projection;
}

export type AgentProjection = Awaited<ReturnType<typeof createProjection>>;

async function createProjection(chat: Chat) {
  const entries: Array<SessionMessageEntry> = [];
  const getLeafId = () => entries.at(-1)?.id ?? null;
  const tail = view(entries);
  const history = {
    reference: tail.reference,
    window: (query: TranscriptQuery) => agentWindow(chat, query),
    content: (ids: ReadonlyArray<string>, leaf?: string) => agentContent(chat, ids, leaf),
  };
  const limit = 200;
  let rows = 0;
  let hasOlder = false;
  function append(record: RecordMessage) {
    entries.push(asEntry(record, getLeafId()));
    if (record.message.role !== 'toolResult' && ++rows > limit) {
      do {
        entries.shift();
      } while (entries[0]?.message.role === 'toolResult');
      rows--;
      hasOlder = true;
    }
  }

  let workerCost = 0;
  function totalCost(usage: Chat['usage']) {
    return [...Object.values(usage.models), ...Object.values(usage.tools)].reduce((sum, u) => sum + u.cost.total, 0);
  }

  async function refreshMeta() {
    const total = await chat.totalUsage();
    // Snapshot worker spending separately so new foreground requests never subtract from it.
    workerCost = Math.max(0, totalCost(total) - totalCost(chat.usage));
    return meta();
  }

  function meta(): ConversationMeta {
    const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    let lifetimeCostUsd = 0;
    const { models, tools } = chat.usage;
    let classifiers = 0;
    for (const [key, usage] of [...Object.entries(models), ...Object.entries(tools)]) {
      if (key.startsWith('capture:') || key.startsWith('recall:')) {
        classifiers += usage.cost.total;
        continue;
      }
      for (const category of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) {
        tokens[category] += usage[category];
        cost[category] += usage.cost[category];
      }
      tokens.total += usage.totalTokens;
      lifetimeCostUsd += usage.cost.total;
    }
    return {
      durable: true,
      gitBranch: null,
      contextUsage: null,
      lifetimeCostUsd,
      backgroundCostUsd: workerCost + classifiers,
      usageBreakdown: { tokens, cost },
    };
  }

  function state(): ConversationState {
    return {
      conversationId: chat.id,
      features: AGENT_CONVERSATION_FEATURES,
      cwd: chat.folder,
      conversationName: basename(chat.folder),
      sessionFile: undefined,
      ...chat.settings,
      isStreaming: chat.isStreaming,
      isCompacting: false,
      autoCompactionEnabled: false,
      messageCount: entries.length,
    };
  }

  const listeners = new Set<Listener>();
  const events = new EventBuffer(1, undefined, 0, undefined, meta);

  const initial = readBack(chat, undefined, limit);
  let pending: Array<RecordMessage> | undefined = [];
  const unsubscribe = chat.subscribe((event) => {
    if (event.type === 'message_end' && event.entryId) {
      const record = { id: event.entryId, message: event.message };
      if (pending) {
        pending.push(record);
      } else {
        append(record);
      }
    }
    if (pending) {
      return;
    }
    const entryId = event.entryId;
    events.onEvent(event, chat.id, (mapped) => {
      if (mapped.type === 'message_end') {
        mapped.message.entryId = entryId;
      }
      if ((mapped.type === 'message_start' || mapped.type === 'message_end') && event.clientMessageId !== undefined) {
        mapped.clientMessageId = event.clientMessageId;
      }
      for (const listener of listeners) {
        listener(mapped);
      }
    });
  });
  try {
    const [records] = await Promise.all([initial, refreshMeta()]);
    for (const message of records) {
      append(message);
    }
    for (const message of pending) {
      append(message);
    }
    pending = undefined;
  } catch (error) {
    unsubscribe();
    throw error;
  }
  chat.onClose(() => {
    unsubscribe();
    listeners.clear();
    projections.delete(chat);
  });

  function baseline() {
    const streaming = chat.streamingMessage;
    return {
      conversationId: chat.id,
      state: state(),
      cursor: events.currentCursor,
      replayId: events.replayId,
      pendingSteeringMessages: [...chat.queue.steering, ...chat.queue.followUp],
      streamingMessage: streaming ? mapAgentMessage(streaming) : undefined,
      runningToolCallIds: [...chat.runningToolCallIds],
    };
  }

  return {
    state,
    meta,
    refreshMeta,
    history,
    prepareWindow: history.window,
    snapshot(): FullResyncEvent {
      return { ...baseline(), type: 'full_resync', hasOlder, messages: mapContextEntries(entries), branchEntryIds: entries.map((entry) => entry.id) };
    },
    transcriptSync(attachment?: TranscriptAttachment, prepared?: TranscriptWindow): TranscriptSyncEvent {
      const window = prepared ?? (attachment?.initial && tail.window(attachment.initial));
      if (window && !prepared && hasOlder) {
        window.hasOlder = true;
      }
      return { ...baseline(), type: 'transcript_sync', leafId: getLeafId(), window };
    },
    settingsChanged() {
      const settings = chat.settings;
      for (const listener of listeners) {
        listener({ type: 'conversation_settings_changed', conversationId: chat.id, ...settings, autoCompactionEnabled: false });
      }
      return settings;
    },
    subscribe(listener: Listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
