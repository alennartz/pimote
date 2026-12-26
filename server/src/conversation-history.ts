import { contentText } from '@earendil-works/pi-ai';
import { truncateTail } from '@earendil-works/pi-coding-agent';
import type { AgentSession, SessionEntry } from '@earendil-works/pi-coding-agent';
import { attachmentPreview } from '../../shared/dist/index.js';
import { projectChatEntries } from './session-chat-posts.js';

export interface ConversationMessage {
  role: 'user' | 'assistant';
  text: string;
}

export interface RecentConversation {
  messages: Array<ConversationMessage>;
  truncated: boolean;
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
