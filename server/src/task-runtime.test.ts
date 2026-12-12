import { appendFile, mkdtemp, writeFile, rm, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, onTestFinished } from 'vitest';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { createTaskExtension, readTaskTranscript } from './task-runtime.js';

async function transcriptFile(entries: Array<unknown>) {
  const dir = await mkdtemp(join(tmpdir(), 'task-transcript-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'log.jsonl');
  const cwd = join(dir, 'gone');
  const header = { type: 'session', id: 'history', cwd, version: 3 };
  await writeFile(path, [header, ...entries].map((entry) => JSON.stringify(entry) + '\n').join(''));
  return { path, cwd };
}

describe('task agent runtime', () => {
  it('marks only the task at the calling cwd, with optional landed evidence', async () => {
    const registerTool = vi.fn(),
      request = vi.fn().mockResolvedValue({});
    await createTaskExtension({ getByPath: (path) => (path === '/task' ? { id: 'owned' } : undefined), request })({ registerTool } as unknown as ExtensionAPI);
    const tool = registerTool.mock.calls[0][0];
    await tool.execute('call', { landed: [{ name: 'pimote', commit: 'a'.repeat(40) }] }, undefined, undefined, { cwd: '/task' });
    expect(request).toHaveBeenCalledWith({ op: 'ready', id: 'owned', landed: { pimote: 'a'.repeat(40) } });
    const blocked = await tool.execute('call', {}, undefined, undefined, { cwd: '/wrong' });
    expect(blocked.isError).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
  });
  it('reads only the active conversation from disk without running a session or exposing hidden text', async () => {
    const { path, cwd } = await transcriptFile([
      { type: 'message', id: 'a', parentId: null, message: { role: 'user', content: 'Question' } },
      { type: 'message', id: 'b', parentId: 'a', message: { role: 'assistant', content: [{ type: 'text', text: 'old' }] } },
      {
        type: 'message',
        id: 'c',
        parentId: 'a',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'private' },
            { type: 'text', text: 'Answer' },
          ],
        },
      },
    ]);
    expect(await readTaskTranscript(path, cwd, 'history')).toEqual([
      { role: 'user', text: 'Question' },
      { role: 'assistant', text: 'Answer' },
    ]);
    await expect(readTaskTranscript(path, cwd, 'wrong')).rejects.toThrow();
  });

  it('shows posted chat once, including an undelivered post, rather than the text sent to the model', async () => {
    const submission = { id: 'first', username: 'alice' };
    const post = { type: 'custom', customType: 'pimote:chat-post' };
    const { path, cwd } = await transcriptFile([
      { ...post, id: 'a', parentId: null, data: { submission, message: 'Question', delivery: 'steer', timestamp: 1 } },
      { type: 'message', id: 'b', parentId: 'a', submission, message: { role: 'user', content: 'model-only instructions' } },
      { type: 'message', id: 'c', parentId: 'b', message: { role: 'toolResult', content: [{ type: 'text', text: 'private tool result' }] } },
      { type: 'message', id: 'd', parentId: 'c', message: { role: 'assistant', content: [{ type: 'text', text: 'Answer' }] } },
      { ...post, id: 'e', parentId: 'd', data: { submission: { id: 'second', username: 'bob' }, message: 'Follow-up', delivery: 'nextTurn', timestamp: 2 } },
    ]);
    await expect(readTaskTranscript(path, cwd, 'history')).resolves.toEqual([
      { role: 'user', text: 'Question' },
      { role: 'assistant', text: 'Answer' },
      { role: 'user', text: 'Follow-up' },
    ]);
  });

  it('rejects broken or cyclic active branches rather than returning a partial conversation', async () => {
    for (const parentId of ['missing', 'leaf']) {
      const { path, cwd } = await transcriptFile([{ type: 'message', id: 'leaf', parentId, message: { role: 'user', content: 'orphan' } }]);
      await expect(readTaskTranscript(path, cwd, 'history')).rejects.toThrow();
    }
  });

  it('does not mistake an earlier branch for the active one after a corrupted tail', async () => {
    const { path, cwd } = await transcriptFile([{ type: 'message', id: 'a', parentId: null, message: { role: 'user', content: 'abandoned' } }]);
    await appendFile(path, '{"type":"message","id":"b","parentId":null,');
    await expect(readTaskTranscript(path, cwd, 'history')).rejects.toThrow();
  });

  it('rejects conversations too large for a single transcript response', async () => {
    const { path, cwd } = await transcriptFile([{ type: 'message', id: 'a', parentId: null, message: { role: 'user', content: 'a'.repeat(10 * 1024 * 1024) } }]);
    await expect(readTaskTranscript(path, cwd, 'history').then((rows) => rows.length)).rejects.toThrow(/too large/i);
  });

  it('rejects oversized session files', async () => {
    const { path, cwd } = await transcriptFile([]);
    await truncate(path, 96 * 1024 * 1024);
    await expect(readTaskTranscript(path, cwd, 'history')).rejects.toThrow(/too large/i);
  });
});
