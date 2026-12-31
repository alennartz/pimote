// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { ComponentProps } from 'svelte';
import type { PimoteResponse, SubagentNodeSnapshot } from '@pimote/shared';
import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
import AgentTree from './AgentTree.svelte';
import SubagentDialogs from './SubagentDialogs.svelte';

const { isMobileViewport, closeDrawer } = vi.hoisted(() => ({ isMobileViewport: vi.fn(() => false), closeDrawer: vi.fn() }));
vi.mock('#lib/mobile-viewport.svelte.js', () => ({ isMobileViewport }));
vi.mock('#lib/mobile-conversation-router.js', () => ({ mobileConversationNavigation: { close: closeDrawer } }));

vi.mock('#lib/stores/connection.svelte.js', () => {
  const base = { status: 'connected', send: vi.fn(async () => ({ success: true, data: {} }) as PimoteResponse) };
  const connection = new Proxy<Record<string, unknown>>(base, {
    get(target, prop) {
      if (typeof prop !== 'string') {
        return undefined;
      }
      if (prop in target) {
        return target[prop];
      }
      const fn = vi.fn();
      target[prop] = fn;
      return fn;
    },
  });
  return { connection, isConversationNotFoundError: () => false };
});

const { connection } = await import('#lib/stores/connection.svelte.js');

const rootName = 'Root conversation';
const initialTask = 'Initial delegation task.';
let destroy: (() => Promise<void>) | undefined;

function node(path: ReadonlyArray<string>): SubagentNodeSnapshot {
  return {
    path,
    conversationId: `child-${path.join('/')}`,
    incarnation: `inc-${path.join('/')}`,
    cwd: path.length === 1 ? '/workspace' : '/workspace/scout',
    task: initialTask,
    persona: 'reviewer',
    model: 'provider/review-model',
    thinkingLevel: 'high',
    state: 'waiting',
    activity: 'checking callback ownership',
    usage: {
      input: 500,
      output: 200,
      cacheRead: 50,
      cacheWrite: 100,
      cost: 0.04,
      costBreakdown: { input: 0.02, output: 0.01, cacheRead: 0.005, cacheWrite: 0.005 },
      turns: 2,
    },
    contextFill: 31,
    channels: ['parent', 'worker/scout'],
    waitingFor: [['worker', 'scout']],
    hasSubgroup: path.length === 1,
    held: false,
  };
}

function render(props: ComponentProps<typeof AgentTree> = { rootConversationId: 'root' }): HTMLElement {
  const target = document.createElement('div');
  document.body.append(target);
  const component = mount(AgentTree, { target, props });
  destroy = () => unmount(component);
  return target;
}

function renderMobile(): HTMLElement {
  isMobileViewport.mockReturnValue(true);
  return render();
}

function renderDialogs(): HTMLElement {
  const component = mount(SubagentDialogs, { target: document.body });
  destroy = () => unmount(component);
  return document.body;
}

function rootButton(target: HTMLElement): HTMLButtonElement {
  const button = target.querySelector<HTMLButtonElement>('button[aria-label="Show root conversation"]');
  expect(button).not.toBeNull();
  return button!;
}

beforeEach(() => {
  vi.clearAllMocks();
  isMobileViewport.mockReturnValue(false);
  conversationRegistry.addConversation('root', '/workspace', 'workspace');
  conversationRegistry.conversations.root.conversationName = rootName;
  conversationRegistry.switchTo('root');
  conversationRegistry.handleEvent({
    type: 'subagent_snapshot',
    conversationId: 'root',
    sequence: 1,
    ready: true,
    rootCwd: '/workspace',
    nodes: [node(['worker']), node(['worker', 'scout'])],
  });
  conversationRegistry.handleEvent({
    type: 'subagent_view_snapshot',
    conversationId: 'root',
    childConversationId: 'child-worker',
    path: ['worker'],
    incarnation: 'inc-worker',
    viewCursor: 1,
    state: {
      conversationId: 'child-worker',
      sessionFile: undefined,
      model: null,
      thinkingLevel: 'off',
      availableThinkingLevels: [],
      isStreaming: false,
      isCompacting: false,
      autoCompactionEnabled: true,
      messageCount: 1,
    },
    messages: [{ role: 'user', content: [{ type: 'text', text: initialTask }] }],
  });
  conversationRegistry.setDraftText(conversationRegistry.getSubagentAttachment('root', ['worker'])!.conversationId, 'Child draft');
});

afterEach(async () => {
  await destroy?.();
  destroy = undefined;
  vi.useRealTimers();
  conversationRegistry.clearSubagentRoot('root');
  conversationRegistry.conversations = {};
  conversationRegistry.viewedConversationId = null;
  conversationRegistry.clearSubagentRoot('other');
  document.body.replaceChildren();
});

describe('AgentTree hierarchy navigation', () => {
  it('delegates full chat paths to its host', async () => {
    conversationRegistry.addConversation('other', '/other', 'other');
    conversationRegistry.switchTo('other');
    const onOpenChat = vi.fn();
    const target = render({ rootConversationId: 'root', onOpenChat });
    await tick();

    target.querySelector<HTMLButtonElement>('button[aria-label="Open worker/scout chat"]')!.click();
    await tick();
    rootButton(target).click();
    await tick();
    expect(onOpenChat.mock.calls).toEqual([[['worker', 'scout']], [[]]]);
    expect(conversationRegistry.viewedConversationId).toBe('other');
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'subagent_open_view' }));
    expect(closeDrawer).not.toHaveBeenCalled();
  });

  it.each(['desktop', 'mobile'])('shows a new descendant under its parent before the next peer on %s', async (pane) => {
    conversationRegistry.handleEvent({
      type: 'subagent_snapshot',
      conversationId: 'root',
      sequence: 2,
      ready: true,
      rootCwd: '/workspace',
      nodes: [node(['worker']), node(['reviewer'])],
    });
    const target = pane === 'mobile' ? renderMobile() : render();
    await tick();

    conversationRegistry.handleEvent({
      type: 'subagent_event',
      conversationId: 'root',
      cursor: 3,
      sequence: 3,
      kind: 'node_added',
      node: node(['worker', 'scout']),
    });
    await tick();

    expect([...target.querySelectorAll('[data-node]')].map((row) => row.getAttribute('data-node'))).toEqual(['worker', 'worker/scout', 'reviewer']);
  });

  it('shows only parent overrides alongside usage and held state', async () => {
    conversationRegistry.conversations.root.model = { provider: 'provider', id: 'review-model', name: 'Review' };
    conversationRegistry.handleEvent({
      type: 'subagent_snapshot',
      conversationId: 'root',
      sequence: 2,
      ready: true,
      rootCwd: '/workspace',
      nodes: [
        { ...node(['worker']), persona: undefined },
        { ...node(['worker', 'scout']), held: true, model: 'other/model' },
      ],
    });
    const target = render();
    await tick();
    expect(target.textContent).not.toContain('provider/review-model');
    expect(target.textContent).not.toContain(initialTask);
    const worker = target.querySelector('[data-node="worker"]')!;
    expect(worker.querySelector('[title="worker"]')?.textContent?.trim()).toBe('worker');
    expect(worker.textContent).not.toContain('/workspace');
    expect(worker.textContent).toContain('$0.04');
    expect(worker.textContent).toContain('31%');
    const scout = target.querySelector('[data-node="worker/scout"]')!;
    expect(scout.textContent).toMatch(/reviewer:\s*scout/);
    expect(scout.querySelector('[title="/workspace/scout"]')?.textContent).toBe('scout');
    expect(scout.textContent).toContain('model');
    expect(scout.textContent).not.toContain('other/');
    expect(scout.textContent).toContain('Held');
  });

  it.each([
    { rootCwd: '/workspace', separator: '/' },
    { rootCwd: String.raw`C:\workspace`, separator: '\\' },
  ])('shows hub shortcuts and nested directories relative to the parent at $rootCwd', async ({ rootCwd, separator }) => {
    const member = [rootCwd, 'member-link'].join(separator);
    const nested = ['packages', 'client'].join(separator);
    const outside = member + '-other';
    const orphan = [rootCwd, 'orphan-checkout'].join(separator);
    conversationRegistry.handleEvent({
      type: 'subagent_snapshot',
      conversationId: 'root',
      sequence: 2,
      ready: false,
      rootCwd,
      nodes: [
        { ...node(['worker']), cwd: member },
        { ...node(['worker', 'scout']), cwd: member + separator + nested },
        { ...node(['worker', 'reviewer']), cwd: outside },
        { ...node(['missing-parent', 'worker']), cwd: orphan },
      ],
    });
    const target = render();
    await tick();

    const label = (cwd: string) => [...target.querySelectorAll<HTMLElement>('[title]')].find((element) => element.title === cwd)?.textContent;
    expect(label(member)).toBe('member-link');
    expect(label(member + separator + nested)).toBe(nested);
    expect(label(outside)).toBe(outside);
    expect(label(orphan)).toBe(orphan);
  });

  it('preserves descendant folds until Expand all is used', async () => {
    conversationRegistry.handleEvent({
      type: 'subagent_snapshot',
      conversationId: 'root',
      sequence: 2,
      ready: true,
      nodes: [node(['worker']), node(['worker', 'scout']), node(['worker', 'scout', 'docs'])],
    });
    const target = render();
    const toggle = async (label: string) => {
      target.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click();
      await tick();
    };
    await tick();
    await toggle('Collapse worker/scout subagents');
    await toggle('Collapse worker subagents');
    expect(target.textContent).toContain('2 active');
    await toggle('Expand worker subagents');
    expect(target.textContent).not.toContain('docs');
    for (const label of ['Expand all', 'Collapse all', 'Expand all']) {
      await toggle(label);
      expect(target.querySelectorAll('[data-node]')).toHaveLength(label === 'Expand all' ? 3 : 1);
    }
  });

  it('still offers the root chat when the last child disappears', async () => {
    conversationRegistry.handleEvent({
      type: 'subagent_snapshot',
      conversationId: 'root',
      sequence: 2,
      ready: true,
      nodes: [],
    });
    const target = render();
    await tick();

    expect(rootButton(target).getAttribute('aria-current')).toBe('page');
    expect(target.querySelector('[aria-label="Subagents"]')).toBeNull();
    expect(target.textContent).not.toContain('Extensions');
  });

  it('requests a new view rather than selecting a stale attachment after a conversation rebind', async () => {
    const target = render();
    conversationRegistry.handleEvent({
      type: 'subagent_event',
      conversationId: 'root',
      cursor: 2,
      sequence: 2,
      kind: 'node_updated',
      node: { ...node(['worker']), conversationId: 'replacement' },
    });
    await tick();
    target.querySelector<HTMLButtonElement>('button[aria-label="Open worker chat"]')!.click();
    expect(conversationRegistry.viewedSurface?.kind).toBe('root');
    expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'subagent_open_view', path: ['worker'], conversationId: 'root' }));
  });

  it.each(['sidebar', 'drawer'] as const)('returns to the root from the %s without releasing the child', async (presentation) => {
    isMobileViewport.mockReturnValue(presentation === 'drawer');
    conversationRegistry.selectSubagentView('root', ['worker']);
    const target = render();
    await tick();

    rootButton(target).click();
    await tick();

    expect(conversationRegistry.viewedSurface?.kind).toBe('root');
    expect(conversationRegistry.viewedConversationId).toBe('root');
    expect(rootButton(target).getAttribute('aria-current')).toBe('page');
    expect(target.querySelector('[aria-label="Selected subagent details"]')).toBeNull();
    expect(conversationRegistry.getSubagentAttachment('root', ['worker'])?.closed).toBe(false);
    expect(closeDrawer).toHaveBeenCalledTimes(presentation === 'drawer' ? 1 : 0);

    target.querySelector<HTMLButtonElement>('[data-node="worker"] button[aria-label="Open worker chat"]')!.click();
    await tick();
    expect(conversationRegistry.viewedSurface?.kind).toBe('child');
    expect(conversationRegistry.getSubagentAttachment('root', ['worker'])?.draftText).toBe('Child draft');
    expect(conversationRegistry.getSubagentAttachment('root', ['worker'])?.messages[0].content[0]).toMatchObject({ type: 'text', text: initialTask });
  });
});

describe('Agent controls', () => {
  it('interrupts directly without opening chat', async () => {
    const target = render();
    await tick();
    target.querySelector<HTMLButtonElement>('[aria-label="Interrupt worker"]')!.click();
    await tick();
    expect(connection.send).toHaveBeenCalledWith({
      type: 'subagent_stop',
      conversationId: 'root',
      path: ['worker'],
      incarnation: 'inc-worker',
      expectedConversationId: 'child-worker',
    });
    expect(conversationRegistry.viewedSurface?.kind).toBe('root');
  });

  it('interrupts active agents including hidden descendants in one click', async () => {
    conversationRegistry.handleEvent({
      type: 'subagent_snapshot',
      conversationId: 'root',
      sequence: 2,
      ready: true,
      nodes: [node(['worker']), { ...node(['worker', 'scout']), state: 'running' }, { ...node(['other']), state: 'idle' }],
    });
    const target = render();
    await tick();
    target.querySelector<HTMLButtonElement>('[aria-label="Collapse worker subagents"]')!.click();
    await tick();
    target.querySelector<HTMLButtonElement>('button[aria-label="Interrupt all"]')!.click();
    await tick();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    const stops = vi.mocked(connection.send).mock.calls.filter(([cmd]) => cmd.type === 'subagent_stop');
    expect(stops).toHaveLength(2);
    expect(stops).toEqual(expect.arrayContaining([[expect.objectContaining({ path: ['worker'] })], [expect.objectContaining({ path: ['worker', 'scout'] })]]));
  });

  it('requires confirmation to remove an agent from its menu', async () => {
    const target = render();
    await tick();
    target.querySelector('[data-node="worker"]')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }));
    await tick();
    Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'))
      .find((b) => b.textContent?.trim() === 'Remove subagent')!
      .click();
    await tick();
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'subagent_teardown' }));
    document.querySelector<HTMLButtonElement>('[role="dialog"] [aria-label="Remove worker"]')!.click();
    await tick();
    expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'subagent_teardown', path: ['worker'] }));
  });
});

describe('SubagentDialogs', () => {
  it('shows only requests for the viewed conversation and cancels without sending', async () => {
    conversationRegistry.addConversation('other', '/other', 'other');
    conversationRegistry.requestSubagentResurrection('other', ['worker'], { savedConversationId: 'other-worker' });
    const target = renderDialogs();
    await tick();
    expect(target.querySelector('[role="dialog"]')).toBeNull();
    conversationRegistry.switchTo('other');
    await tick();
    expect(target.querySelector<HTMLInputElement>('[aria-label="Saved conversation ID"]')?.value).toBe('other-worker');
    const cancel = [...target.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((button) => button.textContent?.trim() === 'Cancel');
    cancel!.click();
    await tick();
    expect(conversationRegistry.getPendingSubagentResurrection('other')).toBeNull();
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'subagent_resurrect' }));
  });

  function removeWorkerNode(): void {
    conversationRegistry.handleEvent({
      type: 'subagent_event',
      conversationId: 'root',
      cursor: 2,
      sequence: 2,
      kind: 'node_removed',
      node: node(['worker']),
      reason: 'removed',
    });
  }

  it('does not render a teardown notice', async () => {
    const target = renderDialogs();
    await tick();

    removeWorkerNode();
    await tick();

    expect(target.querySelector('[role="status"]')).toBeNull();
    expect(conversationRegistry.getLatestSubagentClosedNotice('root')).not.toBeNull();
  });

  it('auto-dismisses an unavailable notice after ten seconds', async () => {
    vi.useFakeTimers();
    const target = renderDialogs();
    await tick();

    conversationRegistry.handleEvent({
      type: 'subagent_view_closed',
      conversationId: 'root',
      path: ['worker'],
      incarnation: 'inc-worker',
      reason: 'unavailable',
    });
    await tick();
    expect(target.querySelector('[role="status"]')?.textContent).toContain('is no longer available.');

    vi.advanceTimersByTime(10_000);
    await tick();
    expect(target.querySelector('[role="status"]')).toBeNull();
  });

  it('opens resurrection from a request without an unavailable notice', async () => {
    const target = renderDialogs();
    await tick();

    conversationRegistry.requestSubagentResurrection('root', ['worker'], {
      savedConversationId: 'saved-worker',
      task: 'Original review task',
      channels: ['parent'],
      model: 'provider/model',
    });
    await tick();

    expect(target.querySelector('[role="status"]')).toBeNull();
    expect(target.querySelector('[role="dialog"]')?.textContent).toContain('Resurrect child conversation');
    expect(target.querySelector<HTMLInputElement>('[aria-label="Saved conversation ID"]')?.value).toBe('saved-worker');
    expect(target.querySelector<HTMLTextAreaElement>('[aria-label="Task"]')?.value).toBe('');
    expect(target.querySelector('[aria-label="Communication channels"]')).toBeNull();
    expect(target.querySelector<HTMLInputElement>('[aria-label="Model"]')?.value).toBe('provider/model');
    expect(conversationRegistry.getPendingSubagentResurrection('root')).not.toBeNull();
  });

  it.each([
    { savedModel: 'provider/model', initialLevel: '', selectedLevel: 'off', sentModel: 'provider/model:off' },
    { savedModel: 'provider/model:variant:low', initialLevel: 'low', selectedLevel: 'high', sentModel: 'provider/model:variant:high' },
    { savedModel: 'provider/model:low', initialLevel: 'low', selectedLevel: '', sentModel: 'provider/model' },
  ])('sends $sentModel when resurrecting $savedModel', async ({ savedModel, initialLevel, selectedLevel, sentModel }) => {
    const target = renderDialogs();
    await tick();
    conversationRegistry.requestSubagentResurrection('root', ['worker'], { model: savedModel });
    await tick();

    const dialog = target.querySelector('[role="dialog"]')!;
    const thinking = dialog.querySelector<HTMLSelectElement>('[aria-label="Thinking level"]')!;
    expect(thinking.value).toBe(initialLevel);
    thinking.value = selectedLevel;
    thinking.dispatchEvent(new Event('change', { bubbles: true }));
    const task = dialog.querySelector<HTMLTextAreaElement>('[aria-label="Task"]')!;
    task.value = 'Continue the review';
    task.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();

    [...dialog.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Resurrect')!.click();

    expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'subagent_resurrect', model: sentModel }));
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ channels: expect.anything() }));
  });

  it('prefills saved conversation details but not the task after reload', async () => {
    const root = conversationRegistry.conversations.root;
    conversationRegistry.clearSubagentRoot('root');
    root.messages = [
      {
        role: 'assistant',
        content: [
          {
            type: 'tool_call',
            toolCallId: 'spawn-1',
            toolName: 'subagent',
            presentation: {
              kind: 'delegation',
              state: 'complete',
              path: [],
              data: {
                operation: 'delegation',
                parameters: { agents: [{ id: 'worker', task: 'Review the reconnect path', channels: ['parent'], model: 'provider/model' }], fork: false },
                result: { children: [{ path: ['worker'], task: 'Review the reconnect path' }] },
              },
            },
          },
        ],
      },
      {
        role: 'custom',
        customType: 'subagents',
        content: [{ type: 'text', text: 'worker removed' }],
        presentations: [
          {
            kind: 'teardown',
            state: 'complete',
            path: [],
            data: {
              operation: 'teardown',
              parameters: { agent: 'worker', source: 'model' },
              result: {
                affectedAgents: [
                  {
                    path: ['worker'],
                    conversationId: 'saved-worker',
                    incarnation: 'inc-worker',
                    state: 'removed',
                    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
                  },
                ],
              },
            },
          },
        ],
      },
    ];
    root.messageKeys = ['msg-a', 'msg-b'];

    const target = renderDialogs();
    await tick();
    conversationRegistry.requestSubagentResurrection('root', ['worker']);
    await tick();

    const dialog = target.querySelector('[role="dialog"]');
    expect(dialog?.querySelector<HTMLInputElement>('[aria-label="Saved conversation ID"]')?.value).toBe('saved-worker');
    expect(dialog?.querySelector<HTMLInputElement>('[aria-label="Local ID"]')?.value).toBe('worker');
    expect(dialog?.querySelector<HTMLTextAreaElement>('[aria-label="Task"]')?.value).toBe('');
    expect(dialog?.querySelector('[aria-label="Communication channels"]')).toBeNull();
    expect(dialog?.querySelector<HTMLInputElement>('[aria-label="Model"]')?.value).toBe('provider/model');
  });
});

describe('AgentTree identity menu', () => {
  it('copies a child conversation id from the desktop row menu', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const target = render();
    await tick();

    const row = target.querySelector<HTMLElement>('[data-node="worker"]');
    expect(row).not.toBeNull();
    row!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }));
    await tick();

    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"], [data-slot="context-menu-item"]')].find(
      (candidate) => candidate.textContent?.trim() === 'Copy conversation ID',
    );
    expect(item).not.toBeUndefined();
    item!.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith('child-worker'));
  });
});
