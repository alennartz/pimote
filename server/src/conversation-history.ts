import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { contentText } from '@earendil-works/pi-ai';
import { parseSessionEntries, SessionManager, truncateTail } from '@earendil-works/pi-coding-agent';
import type { AgentSession, FileEntry, SessionEntry } from '@earendil-works/pi-coding-agent';
import { attachmentPreview } from '../../shared/dist/index.js';
import type { PimoteAgentMessage, ConversationInfo, TaskResult } from '../../shared/dist/index.js';
import type { ManagedSlot } from './conversation-manager.js';
import { CHAT_POST, CHAT_POST_HANDLED, CHAT_POST_REWOUND, projectChatEntries } from './conversation-chat-posts.js';
import type { ConversationRecords } from './conversation-records.js';
import { checkedBranch } from './conversation-change-history/transcript.js';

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
  getSummary(id: string): Pick<ConversationInfo, 'cwd' | 'name' | 'archived'> | undefined;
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

export function livePiMessagesNewestFirst(slot: ManagedSlot): Generator<ConversationMessage> {
  return piConversationMessages(slot.session.sessionManager.getBranch(), 'newestFirst');
}

export function firstPrompt(session: Pick<AgentSession, 'messages'>): string | undefined {
  const content = session.messages.find((message) => message.role === 'user')?.content;
  const text = typeof content === 'string' ? content : Array.isArray(content) ? content.find((block) => block.type === 'text')?.text : undefined;
  return text === undefined ? undefined : attachmentPreview(text);
}

export function* piConversationMessages(branch: ReadonlyArray<SessionEntry>, order: 'oldestFirst' | 'newestFirst'): Generator<ConversationMessage> {
  const entries = projectChatEntries(branch, branch);
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[order === 'oldestFirst' ? i : entries.length - 1 - i];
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

const transcriptLimits = {
  task: { bytes: 64 * 1024 * 1024, lines: 100_000 },
  archive: { bytes: 128 * 1024 * 1024, lines: 200_000 },
};
const MAX_TRANSCRIPT_TEXT_BYTES = 8 * 1024 * 1024;

async function transcriptEntries(path: string, limits: { bytes: number; lines: number }): Promise<Array<FileEntry>> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || !info.size) {
      throw new Error('Invalid session file');
    }
    if (info.size > limits.bytes) {
      throw new Error('Conversation file is too large to read as a transcript');
    }
    const entries: Array<FileEntry> = [];
    const ids = new Set<string>();
    let lines = 0;
    for await (const line of file.readLines({ end: info.size - 1, autoClose: false })) {
      if (++lines > limits.lines) {
        throw new Error('Conversation file is too large to read as a transcript');
      }
      if (!line.trim()) {
        continue;
      }
      // A skipped malformed line can silently select an abandoned leaf.
      const [entry] = parseSessionEntries(line);
      if (!entry?.type || !entry.id || typeof entry.id !== 'string' || ids.has(entry.id) || (entries.length && entry.type === 'session')) {
        throw new Error('Invalid session entry');
      }
      ids.add(entry.id);
      // Static transcripts need the links through extension state, not its potentially large payload.
      if (entry.type === 'custom' && ![CHAT_POST, CHAT_POST_HANDLED, CHAT_POST_REWOUND].includes(entry.customType)) {
        entry.data = undefined;
      }
      entries.push(entry);
    }
    return entries;
  } finally {
    await file.close();
  }
}

export async function readPiTranscript(path: string, cwd: string, id: string, mode: keyof typeof transcriptLimits) {
  const entries = await transcriptEntries(path, transcriptLimits[mode]);
  const header = entries[0];
  if (header?.type !== 'session' || header.id !== id || header.cwd !== cwd) {
    throw new Error('Session file does not match the requested conversation and workspace');
  }
  const manager = SessionManager.inMemory(undefined, undefined, entries);
  const branch = checkedBranch(manager, manager.getLeafId());
  if (!branch) {
    throw new Error('Invalid session branch');
  }
  return { name: manager.getSessionName(), branch };
}

export async function readTaskTranscript(path: string, cwd: string, id: string): Promise<NonNullable<TaskResult['transcript']>> {
  const { branch } = await readPiTranscript(path, cwd, id, 'task');
  return taskTranscript(piConversationMessages(branch, 'oldestFirst'), (message) => message.text);
}

export function taskTranscript<T extends { role: string }>(messages: Iterable<T>, textOf: (message: T) => string): NonNullable<TaskResult['transcript']> {
  const transcript: NonNullable<TaskResult['transcript']> = [];
  let bytes = 0;
  for (const m of messages) {
    if (m.role !== 'user' && m.role !== 'assistant') {
      continue;
    }
    const text = textOf(m);
    if (text) {
      bytes += Buffer.byteLength(text);
      if (bytes > MAX_TRANSCRIPT_TEXT_BYTES) {
        throw new Error('Conversation is too large for a transcript');
      }
      transcript.push({ role: m.role, text });
    }
  }
  return transcript;
}

export interface RecentConversationSources {
  livePiSlot(id: string): ManagedSlot | undefined;
  isLivePiAvailable(id: string): boolean;
  external?: ExternalTranscriptSource;
  records: Pick<ConversationRecords, 'resolveConversationPath'>;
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
      throw new Error('This conversation is unavailable.');
    }
    return recentConversationMessages(livePiMessagesNewestFirst(slot), limit);
  }
  const summary = sources.external?.getSummary(id);
  if (summary) {
    const messages = sources.external?.savedTranscript(id);
    if (summary.archived || summary.cwd !== workspacePath || !messages) {
      throw new Error('This conversation is unavailable.');
    }
    return recentConversationMessages(externalMessagesNewestFirst(messages), limit);
  }
  const file = await sources.records.resolveConversationPath(workspacePath, id);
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
  sources: { external?: ExternalTranscriptSource; records: Pick<ConversationRecords, 'resolveConversationPath'> },
  workspacePath: string,
  id: string,
): Promise<NonNullable<TaskResult['transcript']>> {
  if (sources.external?.getSummary(id)?.cwd === workspacePath) {
    const messages = sources.external.savedTranscript(id);
    if (messages) {
      return taskTranscript(messages, externalMessageText);
    }
  }
  const file = await sources.records.resolveConversationPath(workspacePath, id);
  if (!file) {
    throw new Error('Conversation not found');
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
