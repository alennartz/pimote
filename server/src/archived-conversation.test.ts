import { appendFile, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { archivedConversationSnapshot } from './archived-conversation.js';
import { ExternalConversationStorage } from './external-conversation-storage.js';

async function archive() {
  const directory = await mkdtemp(join(tmpdir(), 'archived-conversation-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  return { directory, workspacePath: join(directory, 'retired-checkout') };
}

it('reads the selected Pi branch as a full transcript without restoring a checkout or changing the session', async () => {
  const { directory, workspacePath } = await archive();
  const sessionFilePath = join(directory, 'history.jsonl');
  const submission = { id: 'question', username: 'alice' };
  const entries = [
    { type: 'session', version: 3, id: 'history', cwd: workspacePath },
    { type: 'custom', id: 'post', parentId: null, customType: 'pimote:chat-post', data: { submission, message: 'Find it', delivery: 'nextTurn', timestamp: 1 } },
    { type: 'message', id: 'input', parentId: 'post', submission, message: { role: 'user', content: 'model-only instructions' } },
    { type: 'message', id: 'discarded', parentId: 'input', message: { role: 'assistant', content: [{ type: 'text', text: 'Earlier answer' }] } },
    { type: 'message', id: 'call', parentId: 'input', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'lookup', name: 'read', arguments: { path: 'note' } }] } },
    { type: 'message', id: 'result', parentId: 'call', message: { role: 'toolResult', toolCallId: 'lookup', toolName: 'read', content: [{ type: 'text', text: 'Found' }] } },
    { type: 'compaction', id: 'summary', parentId: 'result', firstKeptEntryId: 'call', summary: 'Located note', systemMessage: { role: 'system', content: 'private' } },
    { type: 'session_info', id: 'title', parentId: 'summary', name: 'Search' },
  ];
  const original = entries.map((entry) => JSON.stringify(entry)).join('\n');
  await writeFile(sessionFilePath, original);
  const snapshot = await archivedConversationSnapshot({ id: 'history', workspacePath, sessionFilePath }, true);
  expect(snapshot).toMatchObject({
    type: 'full_resync',
    conversationId: 'history',
    state: { conversationId: 'history', cwd: workspacePath, conversationName: 'Search', messageCount: 4, isStreaming: false, features: ['changeHistory'] },
    branchEntryIds: ['post', 'input', 'call', 'result', 'summary', 'title'],
    messages: [
      { role: 'user', entryId: 'input', username: 'alice', content: [{ type: 'text', text: 'Find it' }] },
      { role: 'assistant', entryId: 'call', content: [{ type: 'tool_call', toolCallId: 'lookup', toolName: 'read', args: { path: 'note' } }] },
      { role: 'toolResult', entryId: 'result', content: [{ type: 'tool_result', toolCallId: 'lookup', result: 'Found' }] },
      { role: 'compactionSummary', entryId: 'summary', content: [{ type: 'text', text: 'Located note' }] },
    ],
  });
  expect(await readFile(sessionFilePath, 'utf8')).toBe(original);
  await expect(stat(workspacePath)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('reads a saved history larger than the task transcript limits without sending hidden extension state', async () => {
  const { directory, workspacePath } = await archive();
  const sessionFilePath = join(directory, 'large.jsonl');
  await writeFile(sessionFilePath, JSON.stringify({ type: 'session', version: 3, id: 'large', cwd: workspacePath }) + '\n');
  const data = 'x'.repeat(1024 * 1024);
  for (let i = 0; i < 64; i++) {
    await appendFile(sessionFilePath, JSON.stringify({ type: 'custom', customType: 'state', id: String(i), parentId: i ? String(i - 1) : null, data }) + '\n');
  }
  await appendFile(sessionFilePath, '\n'.repeat(100_000) + JSON.stringify({ type: 'message', id: 'last', parentId: '63', message: { role: 'user', content: 'Still here' } }));
  const snapshot = await archivedConversationSnapshot({ id: 'large', workspacePath, sessionFilePath });
  expect(snapshot.messages).toMatchObject([{ entryId: 'last', content: [{ text: 'Still here' }] }]);
});

it('rejects a resolved Pi file that no longer belongs to the requested conversation or workspace', async () => {
  const { directory, workspacePath } = await archive();
  const sessionFilePath = join(directory, 'session.jsonl');
  await writeFile(sessionFilePath, JSON.stringify({ type: 'session', version: 3, id: 'history', cwd: workspacePath }));
  await expect(archivedConversationSnapshot({ id: 'wrong', workspacePath, sessionFilePath })).rejects.toThrow();
  await expect(archivedConversationSnapshot({ id: 'history', workspacePath: directory, sessionFilePath })).rejects.toThrow();
});

it('replays saved external messages without exposing resume context or treating an interrupted turn as live', async () => {
  const { directory, workspacePath } = await archive();
  const storage = new ExternalConversationStorage(directory);
  const id = 'external-a1d4a635-8044-466e-b927-0ae3a7f44d14';
  const timestamp = new Date().toISOString();
  await storage.write(id, {
    version: 1,
    id,
    workspacePath,
    harnessId: 'other',
    harnessLabel: 'Other',
    harnessTitle: 'Investigation',
    externalId: 'backend',
    archived: true,
    created: timestamp,
    modified: timestamp,
    turnPending: true,
    pendingSeedContext: 'not for display',
    messages: [
      { role: 'user', entryId: 'ask', username: 'bob', content: [{ type: 'text', text: 'Where?' }] },
      { role: 'assistant', entryId: 'answer', content: [{ type: 'text', text: 'Here' }], aborted: true },
    ],
  });
  const [record] = await storage.list();
  const snapshot = await archivedConversationSnapshot(record);
  expect(snapshot).toMatchObject({
    type: 'full_resync',
    conversationId: id,
    state: { conversationId: id, cwd: workspacePath, conversationName: 'Investigation', harnessId: 'other', messageCount: 2, isStreaming: false, features: [] },
    messages: record.messages,
  });
  expect(JSON.stringify(snapshot)).not.toContain('not for display');
  expect(await storage.read(id)).toEqual(record);
  await expect(stat(workspacePath)).rejects.toMatchObject({ code: 'ENOENT' });
});
