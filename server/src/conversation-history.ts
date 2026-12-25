import { contentText } from '@earendil-works/pi-ai';
import { truncateTail } from '@earendil-works/pi-coding-agent';
import { attachmentPreview } from '../../shared/dist/index.js';
import type { PimoteAgentMessage, SessionInfo, TaskResult } from '../../shared/dist/index.js';
import type { ManagedSlot } from './session-manager.js';
import { projectChatEntries } from './session-chat-posts.js';
import type { SessionRecords } from './session-records.js';
import { readTaskTranscript, taskTranscript } from './task-runtime.js';

export interface ConversationMessage {
  role: 'user' | 'assistant';
  text: string;
}

export interface RecentConversation {
  messages: Array<ConversationMessage>;
  truncated: boolean;
}

export interface SettledReply {
  anchor: string;
  message?: string;
}

export interface RecapRow {
  entryId: string;
  label: string;
  text: string;
}

export interface ExternalTranscriptSource {
  getSummary(id: string): Pick<SessionInfo, 'cwd' | 'name' | 'archived'> | undefined;
  savedTranscript(id: string): ReadonlyArray<PimoteAgentMessage> | undefined;
}

export function externalMessageText(message: PimoteAgentMessage): string {
  return message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
}

export function externalFirstPrompt(messages: ReadonlyArray<PimoteAgentMessage>): string | undefined {
  const text = messages.find((row) => row.role === 'user')?.content.find((block) => block.type === 'text')?.text;
  return text ? attachmentPreview(text) : undefined;
}

export function externalSettledReply(messages: ReadonlyArray<PimoteAgentMessage> | undefined): SettledReply | undefined {
  const last = messages?.at(-1);
  if (last?.role === 'assistant' && last.entryId && !last.aborted) {
    return { anchor: last.entryId, message: externalMessageText(last) || last.errorMessage };
  }
  return undefined;
}

export function* externalMessagesNewestFirst(messages: ReadonlyArray<PimoteAgentMessage>): Generator<ConversationMessage> {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === 'user' || message.role === 'assistant') {
      const text = externalMessageText(message);
      if (text) {
        yield { role: message.role, text };
      }
    }
  }
}

export function* livePiMessagesNewestFirst(slot: ManagedSlot): Generator<ConversationMessage> {
  const branch = slot.session.sessionManager.getBranch();
  const entries = projectChatEntries(branch, branch);
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.type !== 'message' || (entry.message.role !== 'user' && entry.message.role !== 'assistant')) {
      continue;
    }
    const text = contentText(entry.message.content);
    if (text) {
      yield { role: entry.message.role, text };
    }
  }
}

export function recentConversationMessages(newestFirst: Iterable<ConversationMessage>, limit: number, maxBytes = 16 * 1024): RecentConversation {
  const messages: Array<ConversationMessage> = [];
  let remaining = maxBytes;
  for (const { role, text } of newestFirst) {
    if (messages.length >= limit || !remaining) {
      return { messages, truncated: true };
    }
    const preview = truncateTail(text, { maxBytes: remaining, maxLines: remaining });
    if (preview.content) {
      messages.unshift({ role, text: preview.content });
    }
    if (preview.truncated) {
      return { messages, truncated: true };
    }
    remaining -= preview.outputBytes;
  }
  return { messages, truncated: false };
}

export interface RecentConversationSources {
  livePiSlot(id: string): ManagedSlot | undefined;
  isLivePiAvailable(id: string): boolean;
  external?: ExternalTranscriptSource;
  records: Pick<SessionRecords, 'resolveSessionPath'>;
}

export async function readRecentConversation(
  sources: RecentConversationSources,
  id: string,
  workspacePath: string,
  limit: number,
  signal?: AbortSignal,
  recheck?: () => void,
): Promise<RecentConversation> {
  const slot = sources.livePiSlot(id);
  if (slot) {
    if (slot.workspacePath !== workspacePath || !sources.isLivePiAvailable(id)) {
      throw new Error('This session is unavailable.');
    }
    return recentConversationMessages(livePiMessagesNewestFirst(slot), limit);
  }
  const summary = sources.external?.getSummary(id);
  if (summary) {
    const messages = sources.external?.savedTranscript(id);
    if (summary.archived || summary.cwd !== workspacePath || !messages) {
      throw new Error('This session is unavailable.');
    }
    return recentConversationMessages(externalMessagesNewestFirst(messages), limit);
  }
  const file = await sources.records.resolveSessionPath(workspacePath, id);
  signal?.throwIfAborted();
  if (!file) {
    throw new Error('No saved conversation is available.');
  }
  const rows = await readTaskTranscript(file, workspacePath, id);
  signal?.throwIfAborted();
  recheck?.();
  return recentConversationMessages(rows.reverse(), limit);
}

export async function readFullTaskTranscript(
  sources: { external?: ExternalTranscriptSource; records: Pick<SessionRecords, 'resolveSessionPath'> },
  workspacePath: string,
  id: string,
): Promise<NonNullable<TaskResult['transcript']>> {
  if (sources.external?.getSummary(id)?.cwd === workspacePath) {
    const messages = sources.external.savedTranscript(id);
    if (messages) {
      return taskTranscript(messages, externalMessageText);
    }
  }
  const file = await sources.records.resolveSessionPath(workspacePath, id);
  if (!file) {
    throw new Error('Session not found');
  }
  return readTaskTranscript(file, workspacePath, id);
}

/** Select parent-visible rows from a linear external transcript for private recap. */
export function selectExternalRecapConversation(
  messages: ReadonlyArray<PimoteAgentMessage>,
  anchorId: string | null,
  username: string,
): { rows: { before: Array<RecapRow>; after: Array<RecapRow> }; throughId: string } | undefined {
  const other = (author?: string) => !!author?.trim() && author !== username;
  const shared = messages.some((message) => message.role === 'user' && other(message.username));
  if (!shared) {
    return undefined;
  }
  const anchor = anchorId ? messages.findIndex((message) => message.entryId === anchorId) : -1;
  const before: Array<RecapRow> = [];
  const after: Array<RecapRow> = [];
  let throughId: string | undefined;
  for (const [index, message] of messages.entries()) {
    if (message.entryId) {
      throughId = message.entryId;
    }
    if (!message.entryId) {
      continue;
    }
    const target = index <= anchor ? before : after;
    const text = externalMessageText(message).trim();
    if (!text) {
      continue;
    }
    if (message.role === 'user') {
      target.push({ entryId: message.entryId, label: message.username ? `User ${message.username}` : 'User', text });
    } else if (message.role === 'assistant') {
      target.push({ entryId: message.entryId, label: 'Assistant', text });
    }
  }
  return after.length && throughId ? { rows: { before, after }, throughId } : undefined;
}
