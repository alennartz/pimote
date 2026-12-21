// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import { formatForDisplay } from '@tanstack/svelte-hotkeys';
import { onRotationLauncherRequest } from '#lib/launcher/rotation-launcher.js';
import '#lib/nav.js';
import type { PimoteEvent, RotationRow, SubagentNodeSnapshot } from '@pimote/shared';
import { connection } from '#lib/stores/connection.svelte.js';
import { rotation } from '#lib/stores/rotation.svelte.js';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
import { domRect } from '../../test/dom-fixtures.js';
import RotationIdle from './RotationIdle.svelte';

vi.mock('$app/state', () => ({ page: { route: { id: '/sessions' }, params: {} }, navigating: { to: null } }));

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
  sessionRegistry.adoptHomeRoute();
  sessionRegistry.clearSubagentRoot(root);
  sessionRegistry.removeSession(root);
  connection.status = 'disconnected';
  connection.ready = false;
  rotation.snapshot = { ...rotation.snapshot, rows: [] };
  vi.restoreAllMocks();
});

it('keeps the last working tile through reconnect until a fresh queue replaces it', async () => {
  const tile = document.querySelector('button[aria-label="Open Checkout"]');
  expect(tile).not.toBeNull();
  vi.stubGlobal(
    'WebSocket',
    class {
      onclose?: () => void;
      close() {
        this.onclose?.();
      }
    },
  );
  try {
    connection.connect();
    await tick();
    expect(document.querySelector('button[aria-label="Open Checkout"]')).toBe(tile);
    connection.ready = true;
    vi.mocked(connection.send).mockResolvedValueOnce({ id: 'fresh', success: true, data: { autoAdvance: false, rows: [], tasks: [], archives: [] } });
    await rotation.refresh();
    await tick();
    expect(document.querySelector('article')).toBeNull();
  } finally {
    connection.disconnect();
    vi.unstubAllGlobals();
  }
});

it('offers the desktop launcher shortcut only while caught up', async () => {
  const launch = vi.fn();
  const off = onRotationLauncherRequest(launch);
  try {
    const hint = Array.from(document.querySelectorAll('button')).find((button) => button.textContent.includes('start something new'));
    expect(hint?.textContent).toContain(formatForDisplay('Mod+K'));
    hint?.click();
    expect(launch).toHaveBeenCalledWith({ view: 'pick' });
    rotation.snapshot = { ...rotation.snapshot, rows: [{ ...row, phase: 'waiting' }] };
    await tick();
    expect(document.body.textContent).not.toContain('start something new');
  } finally {
    off();
  }
});

it('keeps parked sessions off Live on desktop and mobile', async () => {
  rotation.snapshot = { ...rotation.snapshot, rows: [{ ...row, park: { kind: 'manual' } }] };
  await tick();
  expect(document.body.textContent).not.toContain('Checkout');

  await unmount(component);
  vi.spyOn(await import('#lib/mobile-viewport.svelte.js'), 'isMobileViewport').mockReturnValue(true);
  component = mount(RotationIdle, { target: document.body });
  await tick();
  expect(document.body.textContent).not.toMatch(/Parked|Checkout/);
});

it('moves Open next out of mobile navigation and shows queue counts when work stops', async () => {
  await unmount(component);
  vi.spyOn(await import('#lib/mobile-viewport.svelte.js'), 'isMobileViewport').mockReturnValue(true);
  component = mount(RotationIdle, { target: document.body });
  rotation.snapshot = { ...rotation.snapshot, rows: [{ ...row, phase: 'waiting' }] };
  await tick();

  const navigation = document.querySelector('[data-mobile-session-navigation]')!;
  expect(navigation.querySelector('[aria-label="Back to workspaces"]')).not.toBeNull();
  expect(navigation.textContent).not.toContain('Open next');
  expect(document.querySelector('dl')?.textContent).toMatch(/Done\s*0\s*Waiting\s*1\s*Drafts\s*0/);
  const select = vi.spyOn(rotation, 'select').mockImplementation(() => {});
  Array.from(document.querySelectorAll('button'))
    .find((button) => button.textContent.includes('Open next'))!
    .click();
  expect(select).toHaveBeenCalledWith(root);
});

it('keeps the request above only the current step in a compact tile', async () => {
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
  const tile = document.querySelector('article')!;
  expect(tile.textContent).toMatch(/Check the totals.*prices\.ts/);
  expect(tile.textContent).not.toMatch(/Earlier request|internal|raw output|hidden/);

  sessionRegistry.handleEvent({ type: 'message_start', role: 'assistant', cursor: 1, sessionId: root });
  sessionRegistry.handleEvent({ type: 'message_update', subtype: 'start', contentIndex: 0, content: { type: 'text', text: '' }, cursor: 2, sessionId: root });
  sessionRegistry.handleEvent({ type: 'message_update', subtype: 'delta', contentIndex: 0, content: { type: 'text', text: 'Checking rounding' }, cursor: 3, sessionId: root });
  await tick();
  expect(tile.textContent).toMatch(/Check the totals.*Checking rounding/);
  expect(tile.textContent).not.toContain('prices.ts');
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
  expect(tile.textContent).toMatch(/Check the totals.*npm test/);
  expect(tile.textContent).not.toMatch(/Checking rounding|await tools.bash/);
  const select = vi.spyOn(rotation, 'select').mockImplementation(() => {});
  tile.querySelector<HTMLButtonElement>('button[aria-label="Open Checkout"]')!.click();
  expect(select).toHaveBeenCalledWith(root);

  rotation.snapshot = { ...rotation.snapshot, rows: [{ ...row, phase: 'done' }] };
  await tick();
  expect(document.body.textContent).not.toContain('npm test');
  expect(document.body.textContent).toContain('Open next');
});

it.each([
  { mobile: true, width: 360, height: 180 },
  { mobile: false, width: 760, height: 165 },
  { mobile: false, width: 210, height: 300 },
])('shows only the latest plain-text step in compact feeds at $width × $height', async ({ mobile, width, height }) => {
  await unmount(component);
  vi.spyOn(await import('#lib/mobile-viewport.svelte.js'), 'isMobileViewport').mockReturnValue(mobile);
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(width);
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(height);
  sessionRegistry.sessions[root].messages = [
    { role: 'user', content: [{ type: 'text', text: 'Check the totals' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Earlier step' }] },
    { role: 'assistant', content: [{ type: 'tool_call', toolName: 'bash', toolCallId: 'test', args: { command: 'npm test' } }] },
  ];
  component = mount(RotationIdle, { target: document.body });
  await tick();
  const tile = document.querySelector('article')!;
  expect(tile.textContent).toMatch(/You\s*Check the totals\s*Agent.*npm test/s);
  expect(tile.textContent).not.toContain('Earlier step');
  expect(tile.querySelector('[aria-expanded]')).toBeNull();
});

it.each([
  { mobile: true, width: 360, height: 520 },
  { mobile: false, width: 610, height: 420 },
])('keeps tool controls and earlier steps above live Bash output at $width × $height', async ({ mobile, width, height }) => {
  vi.spyOn(await import('#lib/mobile-viewport.svelte.js'), 'isMobileViewport').mockReturnValue(mobile);
  rotation.snapshot = { ...rotation.snapshot, rows: [] };
  await tick();
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(width);
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(height);
  const session = sessionRegistry.sessions[root];
  session.messages = [
    { role: 'user', content: [{ type: 'text', text: 'Fix the rounding' }] },
    {
      role: 'assistant',
      content: [{ type: 'tool_call', toolName: 'edit', toolCallId: 'edit', args: { path: 'totals.ts', edits: [{ oldText: 'roundDown()', newText: 'roundToNearest()' }] } }],
    },
  ];
  rotation.snapshot = { ...rotation.snapshot, rows: [row] };
  await tick();
  const edit = Array.from(document.querySelectorAll('button')).find((button) => button.textContent.includes('totals.ts'))!;
  expect(edit.getAttribute('aria-expanded')).toBe('false');
  edit.click();
  await tick();
  expect(document.querySelector('[aria-label="Edit preview"]')?.textContent).toContain('roundToNearest()');
  const args = { command: 'npm test' };
  session.messages.push({ role: 'assistant', content: [{ type: 'tool_call', toolName: 'bash', toolCallId: 'test', args }] });
  sessionRegistry.handleEvent({ type: 'tool_execution_start', sessionId: root, cursor: 1, toolCallId: 'test', toolName: 'bash', args });
  for (const [i, content] of ['Running tests', 'Running tests\nAll passed'].entries()) {
    sessionRegistry.handleEvent({ type: 'tool_execution_update', sessionId: root, cursor: i + 2, toolCallId: 'test', content, replace: true });
    await tick();
  }
  await vi.waitFor(() => expect(document.body.textContent).toContain('All passed'));
  expect(document.body.textContent?.match(/Running tests/g)).toHaveLength(1);
  expect(document.body.textContent).toContain('Fix the rounding');
  expect(document.body.textContent).toMatch(/Fix the rounding.*roundToNearest.*All passed/s);
});

it('updates total cost and its color band when spending or profile preferences change', async () => {
  const session = sessionRegistry.sessions[root];
  for (const [cost, band] of [
    [0.99, 'low'],
    [1, 'typical'],
    [3, 'elevated'],
    [10, 'high'],
    [29.99, 'high'],
    [30, 'very-high'],
  ] as const) {
    session.lifetimeCostUsd = cost;
    await tick();
    expect(document.querySelector(`[aria-label="Total cost: $${cost.toFixed(2)}"]`)?.getAttribute('data-band')).toBe(band);
  }
  rotation.snapshot = { ...rotation.snapshot, costBands: [10, 20, 50, 100] };
  await tick();
  expect(document.querySelector('[aria-label="Total cost: $30.00"]')?.getAttribute('data-band')).toBe('elevated');
});

it.each([
  { mobile: true, width: 730, height: 420, breakdown: false },
  { mobile: false, width: 820, height: 960, breakdown: true },
  { mobile: false, width: 1800, height: 420, breakdown: false },
])('shows changes and usage at $width × $height without reloading Git data as the agent streams', async ({ mobile, width, height, breakdown }) => {
  vi.spyOn(await import('#lib/mobile-viewport.svelte.js'), 'isMobileViewport').mockReturnValue(mobile);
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
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(width);
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(height);
  const session = sessionRegistry.sessions[root];
  session.gitBranch = 'fix/prices';
  session.contextUsage = { percent: 54, contextWindow: 200_000 };
  session.usageBreakdown = { tokens: { input: 50, output: 100, cacheRead: 450, cacheWrite: 0, total: 600 }, cost: { input: 0.04, output: 0.13, cacheRead: 0.01, cacheWrite: 0 } };
  rotation.snapshot = { ...rotation.snapshot, rows: [row] };
  await vi.waitFor(() => expect(document.body.textContent).toContain('2 added · 3 modified'));
  expect(document.body.textContent).toContain('54% of 200k');
  expect(document.body.textContent).toContain('90% cache hit');
  expect(document.body.textContent).toContain(breakdown ? 'Usage' : '↑50 ↓100');
  session.streamingMessage = { role: 'assistant', content: [{ type: 'text', text: 'Checking the invoice' }] };
  await tick();
  expect(document.body.textContent).toContain('Checking the invoice');
  expect(send.mock.calls).toEqual([[{ type: 'get_change_history_preview', sessionId: root }]]);
});

function runningChild(name: string): SubagentNodeSnapshot {
  return {
    path: [name],
    incarnation: name,
    sessionId: name,
    state: 'running',
    task: name,
    activity: 'Checking changes',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0, cost: 0 },
    channels: [],
    waitingFor: [],
    hasSubgroup: false,
    held: false,
  };
}

it('inspects all registered descendants without leaving Live, and opens the chosen nested chat only on request', async () => {
  expect(document.querySelector('article [aria-haspopup="dialog"]')).toBeNull();
  const parent = { ...runningChild('tests'), hasSubgroup: true };
  const nested = { ...runningChild('audit'), path: ['tests', 'audit'], state: 'idle' as const };
  sessionRegistry.handleEvent({ type: 'subagent_snapshot', sessionId: root, sequence: 1, ready: true, nodes: [parent, nested] });
  await tick();
  const trigger = document.querySelector<HTMLButtonElement>('button[aria-label="All 2 subagents for Checkout"]')!;
  trigger.focus();
  trigger.click();
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')?.contains(document.activeElement)).toBe(true));
  expect(sessionRegistry.canAutoAdvance()).toBe(false);
  expect(document.querySelector('[aria-label="Inspect tests/audit"]')).not.toBeNull();
  document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
  expect(sessionRegistry.canAutoAdvance()).toBe(true);

  trigger.click();
  await tick();
  document.querySelector<HTMLButtonElement>('[aria-label="Inspect tests/audit"]')!.click();
  await tick();
  expect(sessionRegistry.viewedSessionId).toBeNull();
  expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'subagent_open_view' }));
  document.querySelector<HTMLButtonElement>('[aria-label="Open tests/audit chat"]')!.click();
  await tick();
  expect(sessionRegistry.viewedSessionId).toBe(root);
  expect(connection.send).toHaveBeenCalledWith({ type: 'subagent_open_view', sessionId: root, path: nested.path });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it('keeps the mobile tree open when the last agent settles and can return to the root instead of a previous child', async () => {
  await unmount(component);
  vi.spyOn(await import('#lib/mobile-viewport.svelte.js'), 'isMobileViewport').mockReturnValue(true);
  const node = runningChild('review');
  sessionRegistry.handleEvent({ type: 'subagent_snapshot', sessionId: root, sequence: 1, ready: true, nodes: [node] });
  sessionRegistry.selectSubagentView(root, node.path);
  component = mount(RotationIdle, { target: document.body });
  await tick();
  document.querySelector<HTMLButtonElement>('[aria-label="1 subagent for Checkout"]')!.click();
  await tick();
  sessionRegistry.handleEvent({ type: 'subagent_snapshot', sessionId: root, sequence: 2, ready: true, nodes: [{ ...node, state: 'idle' }] });
  rotation.snapshot = { ...rotation.snapshot, rows: [{ ...row, phase: 'done' }] };
  await tick();
  expect(document.querySelector('[aria-label="Open Checkout"]')).toBeNull();
  expect(document.querySelector('[aria-label="Inspect review"]')).not.toBeNull();
  document.querySelector<HTMLButtonElement>('[aria-label="Show root session"]')!.click();
  await tick();
  expect(sessionRegistry.viewedSessionId).toBe(root);
  expect(sessionRegistry.getSelectedSubagentPath(root)).toBeNull();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it('traces live mentions only between visible teammates and clears them when a tile is replaced', async () => {
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(360);
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(272);
  await unmount(component);
  const socket = { onmessage: null as ((event: MessageEvent) => void) | null, close() {} };
  vi.stubGlobal(
    'WebSocket',
    vi.fn(function () {
      return socket;
    }),
  );
  const deliver = (event: PimoteEvent) => socket.onmessage!(new MessageEvent('message', { data: JSON.stringify(event) }));
  try {
    connection.connect();
    component = mount(RotationIdle, { target: document.body });
    const nodes = ['tests', 'review', 'docs'].map(runningChild);
    deliver({ type: 'subagent_snapshot', sessionId: root, sequence: 1, ready: true, nodes });
    const board = { boardId: 'checkout', parentPath: [], members: ['parent', 'tests', 'review', 'docs'], latest: 0 };
    deliver({ type: 'subagent_boards', sessionId: root, boards: [board, { ...board, boardId: 'nested', parentPath: ['tests'] }] });
    await tick();
    const group = document.querySelector<HTMLElement>('[aria-label="Subagents of Checkout"]')!;
    group.style.columnGap = '6px';
    vi.spyOn(group, 'getBoundingClientRect').mockReturnValue(domRect({ y: 172, width: 360, height: 100 }));
    Array.from(group.children).forEach((tile, i) => {
      vi.spyOn(tile, 'getBoundingClientRect').mockReturnValue(domRect({ x: 6 + i * 177, y: 178, width: 171, height: 88 }));
    });
    const traces = () => document.querySelectorAll('.trace');
    const post = {
      boardId: board.boardId,
      sequence: 1,
      timestamp: Date.now(),
      kind: 'post' as const,
      author: 'tests',
      message: '@all ready',
      mentions: ['parent', 'review', 'docs'],
    };
    const event = { type: 'subagent_board_post' as const, sessionId: root, cursor: 1, post };
    deliver({ type: 'buffered_events', sessionId: root, events: [event] });
    deliver({ ...event, cursor: 2, post: { ...post, boardId: 'nested' } });
    deliver({ ...event, cursor: 3, post: { ...post, sequence: 2, author: 'docs', mentions: ['tests'] } });
    await tick();
    expect(traces()).toHaveLength(0);

    deliver({ ...event, cursor: 4, post: { ...post, sequence: 3 } });
    await tick();
    expect(traces()).toHaveLength(2);
    expect(sessionRegistry.subagentRoots[root].boards.current?.unread).toBe(3);

    deliver({ type: 'subagent_snapshot', sessionId: root, sequence: 2, ready: true, nodes: [nodes[0], nodes[2]] });
    await tick();
    expect(traces()).toHaveLength(0);
  } finally {
    connection.disconnect();
    vi.unstubAllGlobals();
  }
});

it('keeps a labeled task conversation and the chips that fit when another subagent starts on a phone', async () => {
  await unmount(component);
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(360);
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(210);
  const task = { id: 'refunds', name: 'Refunds', path: row.workspacePath, primary: '/repos/Shop' };
  rotation.snapshot = { ...rotation.snapshot, tasks: [task] };
  sessionRegistry.sessions[root].messages = [
    { role: 'user', content: [{ type: 'text', text: 'Check refunds' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Checking invoices' }] },
  ];
  component = mount(RotationIdle, { target: document.body });
  await tick();
  expect(document.body.textContent).toMatch(/Shop\s*›\s*Refunds/);
  expect(document.body.textContent).toMatch(/You\s*Check refunds\s*Agent\s*Checking invoices/);

  await unmount(component);
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(272);
  component = mount(RotationIdle, { target: document.body });
  const nodes = ['tests', 'review', 'docs'].map(runningChild);
  sessionRegistry.handleEvent({ type: 'subagent_snapshot', sessionId: root, sequence: 1, ready: true, nodes: nodes.slice(0, 2) });
  await tick();
  const chips = () => document.querySelectorAll<HTMLElement>('[aria-label="Subagents of Checkout"] > div');
  expect(chips()).toHaveLength(2);
  sessionRegistry.handleEvent({ type: 'subagent_snapshot', sessionId: root, sequence: 2, ready: true, nodes });
  await tick();
  expect(chips()).toHaveLength(2);
  expect(document.querySelector('[aria-label="All 3 subagents for Checkout"]')).not.toBeNull();

  await unmount(component);
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(380);
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(500);
  component = mount(RotationIdle, { target: document.body });
  await tick();
  expect(chips()).toHaveLength(3);
  expect(Array.from(chips(), (chip) => chip.style.gridColumn)).toEqual(['span 1', 'span 1', 'span 2']);
});

it('fills spare Live space with failures then recently idle agents without crowding active tiles', async () => {
  await unmount(component);
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1068);
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(720);
  const tests = runningChild('tests');
  const review = { ...runningChild('review'), state: 'waiting' as const };
  const mobile = { ...runningChild('mobile'), state: 'errored' as const, lastError: 'Emulator disconnected' };
  const trace = runningChild('trace');
  const nodes: Array<SubagentNodeSnapshot> = [{ ...runningChild('old'), state: 'idle' }, tests, { ...runningChild('gone'), state: 'dead' }, mobile, review, trace];
  sessionRegistry.handleEvent({ type: 'subagent_snapshot', sessionId: root, sequence: 1, ready: true, nodes });
  sessionRegistry.handleEvent({ type: 'subagent_boards', sessionId: root, boards: [{ boardId: 'board', parentPath: [], members: ['parent', 'tests'], latest: 4 }] });
  component = mount(RotationIdle, { target: document.body });
  const visible = () => Array.from(document.querySelectorAll<HTMLElement>('[data-member]'), (tile) => tile.dataset.member);
  async function settle(sequence: number, node: SubagentNodeSnapshot) {
    sessionRegistry.handleEvent({ type: 'subagent_event', sessionId: root, sequence, cursor: sequence, kind: 'node_updated', node: { ...node, state: 'idle' } });
    await tick();
  }
  await tick();
  expect(visible()).toEqual(['tests', 'review', 'trace']);
  await settle(2, trace);
  expect(visible()).toEqual(['tests', 'review', 'mobile']);
  expect(document.querySelector('[data-member="mobile"]')?.textContent).toMatch(/Errored.*Emulator disconnected/s);
  expect(document.body.textContent).toContain('2 active subagents');
  expect(document.body.textContent).toMatch(/6\s+subagents/);
  expect(document.body.textContent).not.toContain('unread');
  await settle(3, mobile);
  expect(visible()).toEqual(['tests', 'review', 'mobile']);
  expect(document.querySelector('[data-member="mobile"]')?.textContent).toContain('Idle');
  await settle(4, tests);
  await settle(5, review);
  expect(visible()).toEqual([]);
  rotation.snapshot = { ...rotation.snapshot, rows: [{ ...row, phase: 'done' }] };
  await tick();
  expect(document.querySelector('article')).toBeNull();
});

it('uses a tall side column for an idle teammate only while the active transcript still fits', async () => {
  const nodes: Array<SubagentNodeSnapshot> = [runningChild('tests'), { ...runningChild('trace'), state: 'idle' }, { ...runningChild('gone'), state: 'dead' }];
  sessionRegistry.handleEvent({ type: 'subagent_snapshot', sessionId: root, sequence: 1, ready: true, nodes });
  async function resize(height: number) {
    await unmount(component);
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1440);
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(height);
    component = mount(RotationIdle, { target: document.body });
    await tick();
    return Array.from(document.querySelectorAll<HTMLElement>('[data-member]'), (tile) => tile.dataset.member);
  }
  expect(await resize(900)).toEqual(['tests', 'trace']);
  expect(await resize(640)).toEqual(['tests']);
});

it('monitors active descendants without opening them and keeps activity scoped to one incarnation', async () => {
  const node: SubagentNodeSnapshot = {
    path: ['tests'],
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
  const listeners = new Set<(event: PimoteEvent) => void>();
  vi.spyOn(connection, 'onEvent').mockImplementation((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  });
  connection.ready = true;
  const nested = { ...node, path: ['tests', 'review'], sessionId: 'grandchild', task: 'Review refunds' };
  sessionRegistry.handleEvent({ type: 'subagent_snapshot', sessionId: root, sequence: 1, ready: true, nodes: [node, nested] });
  await tick();
  expect(document.querySelectorAll('article')).toHaveLength(1);
  expect(document.querySelector('article [aria-label="All 2 subagents for Checkout"]')).not.toBeNull();
  expect(connection.send).not.toHaveBeenCalled();

  await unmount(component);
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1000);
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(180);
  component = mount(RotationIdle, { target: document.body });
  await tick();
  const preview = document.querySelector('[aria-label="Subagents of Checkout"]');
  expect(preview?.textContent).toMatch(/Task\s*Test refunds\s*Agent\s*read\(refunds\.ts\)/);
  expect(connection.send).not.toHaveBeenCalled();

  await unmount(component);
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(760);
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(350);
  component = mount(RotationIdle, { target: document.body });
  await tick();
  const group = document.querySelector('[aria-label="Subagents of Checkout"]');
  expect(group?.querySelectorAll('article')).toHaveLength(2);
  expect(group?.textContent).toMatch(/Subagent\s*0 turns/);
  expect(group?.querySelector('[aria-label="1 subagent"]')).toBeNull();
  expect(group?.querySelector('[aria-label="Subagents of Checkout / tests"]')?.textContent).toContain('Review refunds');
  await tick();
  const watch = vi.mocked(connection.send).mock.calls.find(([command]) => command.type === 'subagent_watch_step' && command.expectedSessionId === 'child')?.[0];
  if (watch?.type !== 'subagent_watch_step') {
    throw new Error('Expected a passive child watch');
  }
  for (const listener of listeners) {
    listener({
      type: 'subagent_step',
      sessionId: root,
      watchId: watch.watchId,
      step: {
        block: { type: 'tool_call', toolName: 'bash', toolCallId: 'id', args: { command: 'npm test' } },
        status: 'running',
        output: 'Refund tests passed',
        recentCost: { turns: 3, meanUsd: 0.25 },
      },
    });
  }
  await tick();
  expect(document.body.textContent).toMatch(/Test refunds.*Refund tests passed/s);
  expect(document.body.textContent).toContain('Avg $0.25/turn · last 3');
  function update(sequence: number, change: Partial<SubagentNodeSnapshot>) {
    sessionRegistry.handleEvent({ type: 'subagent_event', sessionId: root, sequence, cursor: sequence, kind: 'node_updated', node: { ...node, ...change } });
  }
  update(2, { activity: 'bash(npm test)' });
  await tick();
  expect(group?.textContent).toContain('Refund tests passed');
  rotation.snapshot = { ...rotation.snapshot, rows: [{ ...row, revision: '2' }] };
  await tick();
  expect(group?.textContent).toContain('Refund tests passed');
  expect(connection.send).not.toHaveBeenCalledWith({ ...watch, enabled: false });
  update(3, { state: 'waiting', waitingFor: [['review']], activity: 'bash(npm test)' });
  await tick();
  const child = () => document.querySelector<HTMLButtonElement>('button[aria-label="Open Checkout / tests"]');
  expect(child()?.closest('article')?.textContent).toMatch(/Test refunds.*Waiting for review/);
  expect(child()?.closest('article')?.textContent).not.toMatch(/npm test|refunds\.ts|Refund tests passed/);
  expect(connection.send).toHaveBeenCalledWith({ ...watch, enabled: false });
  expect(open).not.toHaveBeenCalled();
  update(4, { incarnation: 'second', sessionId: 'replacement', activity: 'Checking cancellation' });
  await tick();
  expect(child()?.closest('article')?.textContent).toContain('Checking cancellation');
  expect(document.body.textContent).not.toContain('Waiting for review');
  vi.spyOn(rotation, 'select').mockImplementation(() => {});
  child()?.click();
  expect(rotation.select).toHaveBeenCalledWith(root);
  expect(open).toHaveBeenCalledWith(root, node.path);
  update(5, { state: 'idle', incarnation: 'second', sessionId: 'replacement' });
  await tick();
  expect(child()).toBeNull();
  rotation.snapshot = { ...rotation.snapshot, rows: [{ ...row, phase: 'done' }] };
  await tick();
  expect(document.querySelector('article [aria-label="All 2 subagents for Checkout"]')).not.toBeNull();
  expect(document.querySelector('[aria-label="Open Checkout"]')).not.toBeNull();
  expect(document.body.textContent).not.toContain('Review refunds');
});
