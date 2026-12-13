// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { RotationRow, SubagentNodeSnapshot } from '@pimote/shared';
import { connection } from '#lib/stores/connection.svelte.js';
import { rotation } from '#lib/stores/rotation.svelte.js';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
import RotationIdle from './RotationIdle.svelte';

const root = 'session';
const row: RotationRow = { sessionId: root, workspacePath: '/app', phase: 'working', since: Date.now(), revision: '1' };
let component: ReturnType<typeof mount>;

beforeEach(() => {
  vi.spyOn(connection, 'send').mockResolvedValue({ id: 'test', success: true });
  sessionRegistry.addSession(root, row.workspacePath, 'Shop');
  sessionRegistry.sessions[root].sessionName = 'Checkout';
  rotation.snapshot = { autoAdvance: false, rows: [row], tasks: [], archives: [] };
  component = mount(RotationIdle, { target: document.body });
});

afterEach(async () => {
  await unmount(component);
  sessionRegistry.clearSubagentRoot(root);
  sessionRegistry.removeSession(root);
  connection.status = 'disconnected';
  rotation.snapshot = { ...rotation.snapshot, rows: [] };
  vi.restoreAllMocks();
});

it('follows the active request and nested tool calls without exposing hidden messages or tool output', async () => {
  const session = sessionRegistry.sessions[root];
  session.messages = [
    { role: 'assistant', content: [{ type: 'text', text: 'Earlier request' }] },
    { role: 'user', content: [{ type: 'text', text: 'Check the totals' }] },
    { role: 'assistant', content: [{ type: 'tool_call', toolName: 'read', args: { path: 'prices.ts' } }] },
    { role: 'toolResult', content: [{ type: 'tool_result', text: 'raw output' }] },
    { role: 'assistant', display: false, content: [{ type: 'text', text: 'hidden' }] },
  ];
  session.streamingMessage = { role: 'assistant', content: [{ type: 'thinking', text: 'internal' }] };
  await tick();
  const tile = document.querySelector<HTMLButtonElement>('button[aria-label="Open Checkout"]')!;
  expect(tile.textContent).toMatch(/prices\.ts.*Check the totals/);
  expect(tile.textContent).not.toMatch(/Earlier request|internal|raw output|hidden/);

  sessionRegistry.handleEvent({ type: 'message_start', role: 'assistant', cursor: 1, sessionId: root });
  sessionRegistry.handleEvent({ type: 'message_update', subtype: 'start', contentIndex: 0, content: { type: 'text', text: '' }, cursor: 2, sessionId: root });
  sessionRegistry.handleEvent({ type: 'message_update', subtype: 'delta', contentIndex: 0, content: { type: 'text', text: 'Checking rounding' }, cursor: 3, sessionId: root });
  await tick();
  expect(tile.textContent).toMatch(/Checking rounding.*prices\.ts/);
  sessionRegistry.handleEvent({
    type: 'message_update',
    subtype: 'start',
    contentIndex: 1,
    content: { type: 'tool_call', text: '' },
    toolName: 'codemode',
    toolCallId: 'script',
    cursor: 4,
    sessionId: root,
  });
  sessionRegistry.handleEvent({
    type: 'message_update',
    subtype: 'delta',
    contentIndex: 1,
    content: { type: 'tool_call', text: '{"code":"await tools.bash(' },
    cursor: 5,
    sessionId: root,
  });
  await tick();
  expect(tile.textContent).toContain('await tools.bash(');
  sessionRegistry.handleEvent({
    type: 'codemode_call_update',
    parentToolCallId: 'script',
    call: { id: 'nested', name: 'bash', argsPreview: 'npm test', status: 'running' },
    cursor: 6,
    sessionId: root,
  });
  await tick();
  expect(tile.textContent).toMatch(/npm test.*Checking rounding/);
  const select = vi.spyOn(rotation, 'select').mockImplementation(() => {});
  tile.click();
  expect(select).toHaveBeenCalledWith(root);

  rotation.snapshot = { ...rotation.snapshot, rows: [{ ...row, phase: 'done' }] };
  await tick();
  expect(document.body.textContent).not.toContain('npm test');
  expect(document.body.textContent).toContain('Open next');
});

it('adds recorded changes and usage in a large tile without reloading Git data as the agent streams', async () => {
  const send = vi.mocked(connection.send);
  send.mockResolvedValue({
    id: 'preview',
    success: true,
    data: {
      preview: {
        historyId: 'root',
        repositories: [
          { label: '.', counts: { addedFiles: 1, modifiedFiles: 2, deletedFiles: 0, renamedFiles: 0, unknownContents: false } },
          { label: 'api', counts: { addedFiles: 1, modifiedFiles: 1, deletedFiles: 0, renamedFiles: 0, unknownContents: false } },
        ],
      },
    },
  });
  connection.status = 'connected';
  await tick();
  expect(send).not.toHaveBeenCalled();

  rotation.snapshot = { ...rotation.snapshot, rows: [] };
  await tick();
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(820);
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(960);
  const session = sessionRegistry.sessions[root];
  session.gitBranch = 'fix/prices';
  session.contextUsage = { percent: 54, contextWindow: 200_000 };
  session.usageBreakdown = { tokens: { input: 50, output: 100, cacheRead: 450, cacheWrite: 0, total: 600 }, cost: { input: 0.04, output: 0.13, cacheRead: 0.01, cacheWrite: 0 } };
  rotation.snapshot = { ...rotation.snapshot, rows: [row] };
  await vi.waitFor(() => expect(document.body.textContent).toContain('2 added · 3 modified'));
  expect(document.body.textContent).toContain('54% of 200k');
  expect(document.body.textContent).toContain('90% cache hit');
  session.streamingMessage = { role: 'assistant', content: [{ type: 'text', text: 'Checking the invoice' }] };
  await tick();
  expect(document.body.textContent).toContain('Checking the invoice');
  expect(send.mock.calls).toEqual([[{ type: 'get_change_history_preview', sessionId: root }]]);
});

it('monitors active descendants without opening them and keeps activity scoped to one incarnation', async () => {
  const node: SubagentNodeSnapshot = {
    path: ['review', 'tests'],
    incarnation: 'first',
    sessionId: 'child',
    state: 'running',
    task: 'Test refunds',
    activity: 'read(refunds.ts)',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0, cost: 0 },
    channels: [],
    waitingFor: [],
    hasSubgroup: false,
    held: false,
  };
  const open = vi.spyOn(sessionRegistry, 'openSubagentView').mockResolvedValue(null);
  sessionRegistry.handleEvent({ type: 'subagent_snapshot', sessionId: root, sequence: 1, ready: true, nodes: [node] });
  function update(sequence: number, change: Partial<SubagentNodeSnapshot>) {
    sessionRegistry.handleEvent({ type: 'subagent_event', sessionId: root, sequence, cursor: sequence, kind: 'node_updated', node: { ...node, ...change } });
  }
  update(2, { activity: 'bash(npm test)' });
  update(3, { state: 'waiting', waitingFor: [['review']], activity: 'bash(npm test)' });
  await tick();
  const child = () => document.querySelector<HTMLButtonElement>('button[aria-label="Open Checkout / review / tests"]');
  expect(child()?.textContent).toMatch(/Waiting for.*review.*npm test.*refunds\.ts/);
  expect(open).not.toHaveBeenCalled();
  update(4, { incarnation: 'second', sessionId: 'replacement', activity: 'Checking cancellation' });
  await tick();
  expect(child()?.textContent).toContain('Checking cancellation');
  expect(child()?.textContent).not.toContain('npm test');
  vi.spyOn(rotation, 'select').mockImplementation(() => {});
  child()?.click();
  expect(rotation.select).toHaveBeenCalledWith(root);
  expect(open).toHaveBeenCalledWith(root, node.path);
  update(5, { state: 'idle', incarnation: 'second', sessionId: 'replacement' });
  await tick();
  expect(child()).toBeNull();
});
