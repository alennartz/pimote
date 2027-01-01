import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { contentText } from '@earendil-works/pi-ai';
import { ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable';
import type { Cursor } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { recentConversationMessages } from '../conversation-history.js';
import type { ConversationMessage } from '../conversation-history.js';
import { replyText, visibleMessage } from './stream.js';

/** Reading the queue must not start an Agent, load its extensions or resume durable tasks. */
export async function readAgentHistory(folder: string, limit: number, signal?: AbortSignal) {
  const file = join(folder, '.pimote', 'agent', 'thread.sqlite');
  const info = await lstat(file);
  if (!info.isFile() || info.nlink !== 1 || (await realpath(file)) !== file) {
    throw new Error('Expected a private Agent database');
  }
  // pi-durable initializes its SQLite schema even for readers. Scan the stored
  // entries directly; never open a Harness or run the scheduler for a queue read.
  const storage = await openNodeSqliteStorage(file);
  try {
    const rows: Array<ConversationMessage> = [];
    let cursor: Cursor | undefined;
    do {
      signal?.throwIfAborted();
      const page = await storage.scanEntries({ conversationId: ROOT_CONVERSATION_ID, order: 'descending' }, 50, cursor, ctx);
      for (const entry of page.items) {
        const message = visibleMessage(entry);
        if (!message || message.role === 'toolResult') {
          continue;
        }
        const text = message.role === 'user' ? contentText(message.content) : replyText(message);
        if (text) {
          rows.push({ role: message.role, text });
        }
        if (rows.length > limit) {
          break;
        }
      }
      cursor = page.next;
    } while (cursor !== undefined && rows.length <= limit);
    return recentConversationMessages(rows, limit);
  } finally {
    await storage.close(ctx);
  }
}
