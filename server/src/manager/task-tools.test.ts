import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { readFile, rm } from 'node:fs/promises';
import { afterAll, expect, it, vi } from 'vitest';
import type { TaskIndexRequest, TaskRequest, TaskResult, TaskWorkspace, WorkspaceInfo } from '../../../shared/dist/index.js';
import { buildTaskIndex } from '../task-index.js';
import type { JsonToolResult } from '../tool-result.js';
import { registerManagerTaskTools } from './task-tools.js';

const spillDir = vi.hoisted(async () => {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return mkdtemp(join(tmpdir(), 'task-tool-spill-'));
});
vi.mock('../paths.js', async (original) => ({ ...(await original<Record<string, unknown>>()), PIMOTE_TOOL_SPILL_DIR: await spillDir }));
afterAll(async () => rm(await spillDir, { force: true, recursive: true }));

function register() {
  const primaries: Array<WorkspaceInfo> = ['server', 'client'].map((name) => ({
    name,
    path: `/${name}`,
    nature: 'code',
    shortcutCount: 0,
    tags: [],
    missing: false,
    archived: false,
    favorite: false,
  }));
  const tasks: Array<TaskWorkspace> = primaries.flatMap(({ path }) =>
    (['active', 'ready', 'archived'] as const).map((state, index) => ({
      primary: path,
      name: `Fix ${state}`,
      id: `${path}-${state}`,
      path: `/tasks${path}-${state}`,
      state,
      createdAt: index,
      checkouts: [],
    })),
  );
  const index = (req: TaskIndexRequest) => Promise.resolve(buildTaskIndex(req, { offset: req.offset ?? 0, limit: req.limit ?? 100 }, primaries, tasks, new Map(), undefined));
  const request = vi.fn(async (_req: TaskRequest): Promise<TaskResult> => ({}));
  const openConversation = vi.fn(async () => 'opened');
  type Tool = { name: string; execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<JsonToolResult> };
  const tools = new Map<string, Tool>();
  const pi = { registerTool: (tool: Tool) => tools.set(tool.name, tool) } as unknown as ExtensionAPI;
  registerManagerTaskTools(pi, { request, paths: () => [], primaryFor: () => '/server', decorate: (rows) => rows }, { openConversation }, index);
  const call = (name: string, params: unknown, signal?: AbortSignal) => tools.get(name)!.execute('call', params, signal);
  return { call, openConversation, request, tasks };
}

it('pages through matching tasks across primaries and narrows by primary and state', async () => {
  const { call } = register();
  const search = async (args: Partial<TaskIndexRequest>) => (await call('pimote_search_tasks', args)).structuredContent;
  expect(await search({ query: ' FIX ', limit: 1 })).toMatchObject({ rows: [{ primary: '/client', state: 'ready' }], total: 4, truncated: true, nextOffset: 1 });
  expect(await search({ query: 'fix', offset: 1, limit: 1 })).toMatchObject({ rows: [{ primary: '/server', state: 'ready' }], nextOffset: 2 });
  expect(await search({ tab: 'archived', primary: '/server' })).toMatchObject({ rows: [{ primary: '/server', state: 'archived' }], total: 1, truncated: false });
  expect(await search({ includeArchived: true, offset: 6 })).toMatchObject({ total: 6, rows: [], truncated: false, message: expect.any(String) });
});

it('previews an oversized first message without reopening the task and preserves the complete transcript', async () => {
  const { call, openConversation, request } = register();
  const transcript = [
    { role: 'user' as const, text: `Request ${'🐝'.repeat(20_000)}` },
    { role: 'assistant' as const, text: 'Delivered.' },
  ];
  request.mockResolvedValueOnce({ transcript });
  const result = await call('pimote_task_transcript', { taskId: '/server-archived', conversationId: 's1' });
  expect(request).toHaveBeenCalledWith({ op: 'transcript', id: '/server-archived', conversationId: 's1' });
  expect(openConversation).not.toHaveBeenCalled();
  expect(result.structuredContent).toEqual({ transcript });
  expect(result.content[0].text).toContain('Request');
  expect(Buffer.byteLength(result.content[0].text)).toBeLessThan(20_000);
  const { spill } = JSON.parse(result.content[0].text);
  expect(await readFile(spill.file, 'utf8')).toEqual(transcript.map((row) => `${JSON.stringify(row)}\n`).join(''));
  request.mockRejectedValueOnce(new Error('Conversation not found in task'));
  expect(await call('pimote_task_transcript', { taskId: '/client-archived', conversationId: 's1' })).toMatchObject({
    isError: true,
    structuredContent: { error: 'Conversation not found in task' },
  });
});

it('does not start a new conversation after cancellation during task creation', async () => {
  const { call, request, openConversation, tasks } = register();
  const abort = new AbortController();
  request.mockImplementationOnce(async () => {
    abort.abort();
    return { task: tasks[0] };
  });
  await expect(call('pimote_create_task', { primary: '/server', name: 'Fix', firstMessage: 'Start' }, abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(openConversation).not.toHaveBeenCalled();
});
