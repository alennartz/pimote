// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { ComponentProps } from 'svelte';
import type { PimoteResponse, SubagentNodeSnapshot } from '@pimote/shared';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
import AgentTree from './AgentTree.svelte';
import SubagentDialogs from './SubagentDialogs.svelte';

const { isMobileViewport, closeDrawer } = vi.hoisted(() => ({ isMobileViewport: vi.fn(() => false), closeDrawer: vi.fn() }));
vi.mock('#lib/mobile-viewport.svelte.js', () => ({ isMobileViewport }));
vi.mock('#lib/mobile-session-router.js', () => ({ mobileSessionNavigation: { close: closeDrawer } }));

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
  return { connection, isSessionNotFoundError: () => false };
});

const { connection } = await import('#lib/stores/connection.svelte.js');

const rootName = 'Root conversation';
const initialTask = 'Initial delegation task.';
let destroy: (() => Promise<void>) | undefined;

function node(path: ReadonlyArray<string>): SubagentNodeSnapshot {
  return {
    path,
    sessionId: `child-${path.join('/')}`,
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

function render(props: ComponentProps<typeof AgentTree> = { rootSessionId: 'root' }): HTMLElement {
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
  const button = target.querySelector<HTMLButtonElement>('button[aria-label="Show root session"]');
  expect(button).not.toBeNull();
  return button!;
}

function teardownButton(target: HTMLElement, path: string): HTMLButtonElement {
  const button = target.querySelector<HTMLButtonElement>(`button[aria-label="Remove ${path}"]`);
  expect(button).not.toBeNull();
  return button!;
}

beforeEach(() => {
  vi.clearAllMocks();
  isMobileViewport.mockReturnValue(false);
  sessionRegistry.addSession('root', '/workspace', 'workspace');
  sessionRegistry.sessions.root.sessionName = rootName;
  sessionRegistry.switchTo('root');
  sessionRegistry.handleEvent({
    type: 'subagent_snapshot',
    sessionId: 'root',
    sequence: 1,
    ready: true,
    rootCwd: '/workspace',
    nodes: [node(['worker']), node(['worker', 'scout'])],
  });
  sessionRegistry.handleEvent({
    type: 'subagent_view_snapshot',
    sessionId: 'root',
    childSessionId: 'child-worker',
    path: ['worker'],
    incarnation: 'inc-worker',
    viewCursor: 1,
    state: {
      sessionId: 'child-worker',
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
  sessionRegistry.setDraftText(sessionRegistry.getSubagentAttachment('root', ['worker'])!.sessionId, 'Child draft');
});

afterEach(async () => {
  await destroy?.();
  destroy = undefined;
  vi.useRealTimers();
  sessionRegistry.clearSubagentRoot('root');
  sessionRegistry.sessions = {};
  sessionRegistry.viewedSessionId = null;
  sessionRegistry.clearSubagentRoot('other');
  document.body.replaceChildren();
});

describe('AgentTree hierarchy navigation', () => {
  it('inspects another root without navigating and delegates full chat paths to its host', async () => {
    sessionRegistry.addSession('other', '/other', 'other');
    sessionRegistry.switchTo('other');
    const onOpenChat = vi.fn();
    const target = render({ rootSessionId: 'root', onOpenChat });
    await tick();
    target.querySelector<HTMLButtonElement>('button[aria-label="Inspect worker/scout"]')!.click();
    await tick();
    expect(target.textContent).toContain(rootName);
    expect(target.querySelector('[aria-label="Selected subagent details"]')).not.toBeNull();
    expect(onOpenChat).not.toHaveBeenCalled();

    target.querySelector<HTMLButtonElement>('button[aria-label="Open worker/scout chat"]')!.click();
    await tick();
    rootButton(target).click();
    await tick();
    expect(onOpenChat.mock.calls).toEqual([[['worker', 'scout']], [[]]]);
    expect(sessionRegistry.viewedSessionId).toBe('other');
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'subagent_open_view' }));
    expect(closeDrawer).not.toHaveBeenCalled();
  });

  it.each(['desktop', 'mobile'])('shows a new descendant under its parent before the next peer on %s', async (pane) => {
    sessionRegistry.handleEvent({
      type: 'subagent_snapshot',
      sessionId: 'root',
      sequence: 2,
      ready: true,
      rootCwd: '/workspace',
      nodes: [node(['worker']), node(['reviewer'])],
    });
    const target = pane === 'mobile' ? renderMobile() : render();
    await tick();

    sessionRegistry.handleEvent({
      type: 'subagent_event',
      sessionId: 'root',
      cursor: 3,
      sequence: 3,
      kind: 'node_added',
      node: node(['worker', 'scout']),
    });
    await tick();

    const inspectButtons = [...target.querySelectorAll('button[aria-label^="Inspect "]')];
    expect(inspectButtons.map((button) => button.getAttribute('aria-label'))).toEqual(['Inspect worker', 'Inspect worker/scout', 'Inspect reviewer']);
    const [parent, child, peer] = inspectButtons.map((button) => button.closest('li'));
    expect(parent?.contains(child)).toBe(true);
    expect(parent?.contains(peer)).toBe(false);
  });

  it('shows the root once without an empty inspector or task instructions', async () => {
    const target = render();
    await tick();

    expect(target.textContent?.split(rootName)).toHaveLength(2);
    expect(target.querySelector('[aria-label="Selected subagent details"]')).toBeNull();
    expect(target.textContent).not.toContain('Select a child');
  });

  it('shows the settle error as the last activity of a halted child', async () => {
    sessionRegistry.handleEvent({
      type: 'subagent_snapshot',
      sessionId: 'root',
      sequence: 2,
      ready: true,
      rootCwd: '/workspace',
      nodes: [node(['worker']), { ...node(['worker', 'scout']), state: 'errored', lastError: 'Child rejected its initial task' }],
    });
    const target = render();
    await tick();

    const scoutRow = target.querySelector<HTMLElement>('[data-node="worker/scout"]')!;
    expect(scoutRow.textContent).toContain('Child rejected its initial task');
    expect(scoutRow.textContent).not.toContain('checking callback ownership');

    target.querySelector<HTMLButtonElement>('button[aria-label="Inspect worker/scout"]')!.click();
    await tick();

    const details = target.querySelector('[aria-label="Selected subagent details"]')!;
    const command = details.querySelector('dl.agent-inspector-command');
    expect(command?.querySelector('dt')?.textContent).toBe('Last activity');
    expect(command?.querySelector('dd')?.textContent).toContain('Child rejected its initial task');
    expect(command?.querySelector('dd')?.textContent).not.toContain('checking callback ownership');
  });

  it('names the root session when a child waits for its response', async () => {
    sessionRegistry.handleEvent({
      type: 'subagent_snapshot',
      sessionId: 'root',
      sequence: 2,
      ready: true,
      rootCwd: '/workspace',
      nodes: [{ ...node(['worker']), waitingFor: [[]] }],
    });
    const target = render();
    await tick();
    target.querySelector<HTMLButtonElement>('button[aria-label="Inspect worker"]')!.click();
    await tick();

    const details = target.querySelector('[aria-label="Selected subagent details"]');
    expect(details?.textContent).toMatch(/Waiting on\s*Root session/);
  });

  it('inspects the assignment, latest activity and usage without switching the conversation', async () => {
    const target = render();
    await tick();
    const inspect = target.querySelector<HTMLButtonElement>('button[aria-label="Inspect worker"]')!;
    expect(inspect.textContent).toContain('Waiting on scout');
    expect(inspect.getAttribute('aria-expanded')).toBe('false');
    inspect.click();
    await tick();
    expect(inspect.getAttribute('aria-expanded')).toBe('true');
    const details = target.querySelector('[aria-label="Selected subagent details"]')!;
    const disclosure = details.querySelector('summary')!;
    expect(disclosure.textContent).toContain('$0.04');
    expect(disclosure.textContent).toContain('31% context');
    disclosure.click();
    await tick();
    expect(details.textContent).toContain(initialTask);
    expect(details.textContent).toContain('checking callback ownership');
    expect(details.textContent).toContain('provider/review-model · high');
    expect(details.textContent).toContain('Turns');
    const breakdown = details.querySelector('[aria-label="Cost and token breakdown"]');
    const expand = breakdown?.querySelector<HTMLButtonElement>('button[aria-label="Expand usage breakdown"]');
    expect(expand?.getAttribute('aria-expanded')).toBe('false');
    expect(breakdown?.textContent).not.toContain('500 tok');
    expect(breakdown?.textContent).not.toContain('Category');
    expect(breakdown?.textContent).not.toContain('Tokens');
    expect(breakdown?.textContent).not.toContain('Cost');
    const collapsedSummary = expand?.querySelector('[aria-label="Usage preview"]');
    const collapsedChevron = expand?.querySelector('.cost-breakdown-chevron');
    expect(collapsedSummary).not.toBeNull();
    expect(collapsedChevron).not.toBeNull();
    expect(collapsedSummary!.compareDocumentPosition(collapsedChevron!) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(breakdown?.querySelector('[aria-label="Usage preview"]')?.textContent).toContain('↑500');
    expect(breakdown?.querySelector('[aria-label="Usage preview"]')?.textContent).toContain('↓200');
    expect(breakdown?.querySelector('[aria-label="Usage preview"]')?.textContent).toContain('cache: 7.7%');
    expect(breakdown?.querySelector('[aria-label="Usage preview"]')?.textContent).not.toContain('150');
    expect(breakdown?.querySelector('[aria-label="Usage preview"]')?.textContent).toContain('4.00¢');
    expand?.click();
    await tick();
    expect(expand?.textContent).toContain('Category');
    expect(expand?.textContent).toContain('Tokens');
    expect(expand?.textContent).toContain('Cost');
    expect(breakdown?.querySelector('[aria-label="Usage preview"]')).toBeNull();
    expect(breakdown?.textContent).toContain('Input');
    expect(breakdown?.textContent).toContain('500 tok');
    expect(breakdown?.textContent).toContain('Output');
    expect(breakdown?.textContent).toContain('200 tok');
    expect(breakdown?.textContent).toContain('Cache read');
    expect(breakdown?.textContent).toContain('50 tok');
    expect(breakdown?.textContent).toContain('Cache write');
    expect(breakdown?.textContent).toContain('100 tok');
    expect(breakdown?.textContent).toContain('850 tok');
    expect(breakdown?.textContent).toContain('4.00¢');
    breakdown?.querySelector<HTMLButtonElement>('button[aria-label="Collapse usage breakdown"]')?.click();
    await tick();
    expect(breakdown?.textContent).not.toContain('500 tok');
    expect(breakdown?.querySelector('[aria-label="Usage preview"]')).not.toBeNull();
    expect(sessionRegistry.viewedSurface?.kind).toBe('root');

    inspect.click();
    await tick();
    expect(target.querySelector('[aria-label="Selected subagent details"]')).toBeNull();
    expect(inspect.getAttribute('aria-expanded')).toBe('false');
    expect(sessionRegistry.getSubagentAttachment('root', ['worker'])?.messages[0].content[0]).toMatchObject({ type: 'text', text: initialTask });
  });

  it('collapses details for a child whose view is already selected without closing that view', async () => {
    sessionRegistry.selectSubagentView('root', ['worker']);
    const target = render();
    await tick();

    const row = target.querySelector<HTMLElement>('[data-node="worker"]')!;
    const inspectButton = row.querySelector<HTMLButtonElement>('button[aria-label="Inspect worker"]')!;
    expect(inspectButton.getAttribute('aria-expanded')).toBe('true');
    const details = row.querySelector('[aria-label="Selected subagent details"]');
    expect(details).not.toBeNull();
    expect([...details!.querySelectorAll('.metadata-label')].some((label) => label.textContent === 'View')).toBe(true);
    expect(details?.textContent).not.toContain('View closed');

    inspectButton.click();
    await tick();

    expect(row.querySelector('[aria-label="Selected subagent details"]')).toBeNull();
    expect(inspectButton.getAttribute('aria-expanded')).toBe('false');
    expect(sessionRegistry.viewedSurface?.kind).toBe('child');
    expect(sessionRegistry.getSelectedSubagentPath('root')).toEqual(['worker']);
  });

  it('previews tokens when collapsed and shows their rows when category costs are missing', async () => {
    const worker = node(['worker']);
    const workerWithoutCostBreakdown: SubagentNodeSnapshot = {
      ...worker,
      usage: {
        input: worker.usage.input,
        output: worker.usage.output,
        cacheRead: worker.usage.cacheRead,
        cacheWrite: worker.usage.cacheWrite,
        cost: worker.usage.cost,
        turns: worker.usage.turns,
      },
    };
    sessionRegistry.handleEvent({
      type: 'subagent_snapshot',
      sessionId: 'root',
      sequence: 2,
      ready: true,
      nodes: [workerWithoutCostBreakdown, node(['worker', 'scout'])],
    });
    const target = render();
    await tick();
    target.querySelector<HTMLButtonElement>('button[aria-label="Inspect worker"]')!.click();
    await tick();

    const breakdown = target.querySelector('[aria-label="Cost and token breakdown"]');
    const preview = breakdown?.querySelector('[aria-label="Usage preview"]');
    expect(preview?.textContent).toContain('↑500');
    expect(preview?.textContent).toContain('↓200');
    expect(preview?.textContent).toContain('cache: 7.7%');
    expect(preview?.textContent).toContain('4.00¢');
    const expand = breakdown?.querySelector<HTMLButtonElement>('button[aria-label="Expand usage breakdown"]');
    expand?.click();
    await tick();
    expect(breakdown?.textContent).toContain('500 tok');
    expect(breakdown?.textContent).toContain('200 tok');
    expect(breakdown?.textContent).toContain('50 tok');
    expect(breakdown?.textContent).toContain('100 tok');
    expect(breakdown?.textContent).toContain('Category costs unavailable');
    expect(target.querySelector('button.cost-disclosure-trigger')).toBeNull();
  });

  it('keeps the inspected agent and shows its current model after a live update', async () => {
    const target = render();
    await tick();
    target.querySelector<HTMLButtonElement>('[aria-label="Inspect worker"]')!.click();
    await tick();
    target.querySelector('summary')!.click();
    sessionRegistry.handleEvent({
      type: 'subagent_event',
      sessionId: 'root',
      cursor: 2,
      sequence: 2,
      kind: 'node_updated',
      node: { ...node(['worker']), model: 'changed/model', thinkingLevel: 'low' },
    });
    await tick();
    expect(target.querySelector('details[open]')?.textContent).toContain('changed/model · low');
  });

  it('folds descendants and follows a wait back into the branch without navigating', async () => {
    const target = render();
    await tick();
    target.querySelector<HTMLButtonElement>('[aria-label="Collapse worker team"]')!.click();
    await tick();
    expect(target.querySelector('[aria-label="Inspect worker/scout"]')).toBeNull();
    target.querySelector<HTMLButtonElement>('[aria-label="Inspect worker"]')!.click();
    await tick();
    const wait = [...target.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'worker/scout')!;
    wait.click();
    await tick();
    expect(target.querySelector('[aria-label="Inspect worker/scout"]')?.getAttribute('aria-expanded')).toBe('true');
    expect(sessionRegistry.viewedSurface?.kind).toBe('root');
  });

  it('groups a held descendant independently of its parent and follows it after release', async () => {
    const scout = node(['worker', 'scout']);
    sessionRegistry.handleEvent({
      type: 'subagent_snapshot',
      sessionId: 'root',
      sequence: 2,
      ready: true,
      nodes: [
        node(['worker']),
        { ...scout, state: 'idle', held: true, heldSettlement: 'idle', activity: 'Tests passed.' },
        { ...node(['build']), state: 'errored', lastError: 'Build failed' },
      ],
    });
    const target = render();
    await tick();
    const tab = (name: string) => [...target.querySelectorAll('button')].find((button) => button.textContent?.trim() === name)!;
    tab('By status').click();
    await tick();
    const issues = () => target.querySelector('[aria-label="Held results & errors"]')!;
    expect(issues().textContent).toContain('Build failed');
    expect(target.querySelector('[aria-label="Active"]')?.textContent).toContain('Waiting on scout');
    issues().querySelector<HTMLButtonElement>('[aria-label="Inspect worker/scout"]')!.click();
    await tick();
    expect(issues().textContent).toContain('Tests passed.');
    expect(issues().textContent).toContain('Release to worker');
    sessionRegistry.handleEvent({ type: 'subagent_event', sessionId: 'root', sequence: 3, cursor: 3, kind: 'node_updated', node: { ...scout, state: 'idle' } });
    await tick();
    expect(issues().querySelector('[aria-label="Inspect worker/scout"]')).toBeNull();
    expect(target.querySelector('[aria-label="Inactive"] [aria-label="Inspect worker/scout"]')?.getAttribute('aria-expanded')).toBe('true');
    tab('Tree').click();
    await tick();
    expect(target.querySelector('[aria-label="Inspect worker/scout"]')?.getAttribute('aria-expanded')).toBe('true');
  });

  it('shows a working directory only when it differs from the parent agent', async () => {
    const target = render();
    await tick();

    target.querySelector<HTMLButtonElement>('button[aria-label="Inspect worker"]')!.click();
    await tick();
    let details = target.querySelector('[aria-label="Selected subagent details"]')!;
    expect(details.textContent).not.toContain('Working directory');

    target.querySelector<HTMLButtonElement>('button[aria-label="Inspect worker/scout"]')!.click();
    await tick();
    details = target.querySelector('[aria-label="Selected subagent details"]')!;
    const directoryLabel = [...details.querySelectorAll('.metadata-label')].find((label) => label.textContent === 'Working directory');
    expect(directoryLabel?.nextElementSibling?.textContent).toBe('/workspace/scout');
    expect(directoryLabel?.nextElementSibling?.getAttribute('title')).toBe('/workspace/scout');
  });

  it('hides the waits field when the agent has no wait targets', async () => {
    const worker = node(['worker']);
    sessionRegistry.handleEvent({
      type: 'subagent_snapshot',
      sessionId: 'root',
      sequence: 2,
      ready: true,
      nodes: [{ ...worker, waitingFor: [] }, node(['worker', 'scout'])],
    });
    const target = render();
    await tick();
    target.querySelector<HTMLButtonElement>('button[aria-label="Inspect worker"]')!.click();
    await tick();

    const details = target.querySelector('[aria-label="Selected subagent details"]');
    expect(details?.textContent).not.toContain('Waiting on');
  });

  it('still offers the root chat when the last child disappears', async () => {
    sessionRegistry.handleEvent({
      type: 'subagent_snapshot',
      sessionId: 'root',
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

  it('requests a new view rather than selecting a stale attachment after a session rebind', async () => {
    const target = render();
    sessionRegistry.handleEvent({
      type: 'subagent_event',
      sessionId: 'root',
      cursor: 2,
      sequence: 2,
      kind: 'node_updated',
      node: { ...node(['worker']), sessionId: 'replacement' },
    });
    await tick();
    target.querySelector<HTMLButtonElement>('button[aria-label="Open worker chat"]')!.click();
    expect(sessionRegistry.viewedSurface?.kind).toBe('root');
    expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'subagent_open_view', path: ['worker'], sessionId: 'root' }));
  });

  it.each(['sidebar', 'drawer'] as const)('returns to the root from the %s without releasing the child', async (presentation) => {
    isMobileViewport.mockReturnValue(presentation === 'drawer');
    sessionRegistry.selectSubagentView('root', ['worker']);
    const target = render();
    await tick();
    target.querySelector<HTMLButtonElement>('button[aria-label="Inspect worker"]')!.click();
    await tick();

    rootButton(target).click();
    await tick();

    expect(sessionRegistry.viewedSurface?.kind).toBe('root');
    expect(sessionRegistry.viewedSessionId).toBe('root');
    expect(rootButton(target).getAttribute('aria-current')).toBe('page');
    expect(target.querySelector('[aria-label="Selected subagent details"]')).toBeNull();
    expect(sessionRegistry.getSubagentAttachment('root', ['worker'])?.closed).toBe(false);
    expect(closeDrawer).toHaveBeenCalledTimes(presentation === 'drawer' ? 1 : 0);

    target.querySelector<HTMLButtonElement>('[data-node="worker"] button[aria-label="Open worker chat"]')!.click();
    await tick();
    expect(sessionRegistry.viewedSurface?.kind).toBe('child');
    expect(sessionRegistry.getSubagentAttachment('root', ['worker'])?.draftText).toBe('Child draft');
    expect(sessionRegistry.getSubagentAttachment('root', ['worker'])?.messages[0].content[0]).toMatchObject({ type: 'text', text: initialTask });
  });
});

describe('AgentTree row teardown', () => {
  function settleTeardown(): void {
    sessionRegistry.handleEvent({
      type: 'subagent_event',
      sessionId: 'root',
      cursor: 2,
      sequence: 2,
      kind: 'node_removed',
      node: node(['worker']),
      reason: 'removed',
    });
  }

  it('keeps view actions in the main row and teardown in inspected details', async () => {
    const target = render();
    await tick();

    expect(target.querySelector('[data-node="worker"] button[aria-label="Open worker chat"]')).not.toBeNull();
    expect(target.querySelector('[data-node="worker"] button[aria-label="Remove worker"]')).toBeNull();
    expect(target.querySelector('[aria-label="Selected subagent details"]')).toBeNull();

    target.querySelector<HTMLButtonElement>('button[aria-label="Inspect worker"]')!.click();
    await tick();

    const details = target.querySelector('[aria-label="Selected subagent details"]');
    expect(details?.querySelector('button[aria-label="Open worker chat"]')).toBeNull();
    expect(details?.querySelector('button[aria-label="Remove worker"]')).not.toBeNull();
  });

  it('hides the teardown affordance on a dead inspected agent', async () => {
    sessionRegistry.handleEvent({
      type: 'subagent_event',
      sessionId: 'root',
      cursor: 2,
      sequence: 2,
      kind: 'node_updated',
      node: { ...node(['worker']), state: 'dead' },
    });
    const target = render();
    await tick();

    target.querySelector<HTMLButtonElement>('button[aria-label="Inspect worker"]')!.click();
    await tick();
    expect(target.querySelector('[aria-label="Selected subagent details"] button[aria-label="Remove worker"]')).toBeNull();

    target.querySelector<HTMLButtonElement>('button[aria-label="Inspect worker/scout"]')!.click();
    await tick();
    expect(target.querySelector('[aria-label="Selected subagent details"] button[aria-label="Remove worker/scout"]')).not.toBeNull();
  });

  it('interrupts an inspected child without opening its view', async () => {
    const target = render();
    await tick();
    await sessionRegistry.closeSubagentView('root', ['worker']);
    await tick();
    vi.mocked(connection.send).mockClear();

    target.querySelector<HTMLButtonElement>('button[aria-label="Inspect worker"]')!.click();
    await tick();
    const details = target.querySelector('[aria-label="Selected subagent details"]');
    expect(target.querySelector('[data-node="worker"] button[aria-label="Open worker chat"]')).not.toBeNull();
    expect(details?.querySelector('button[aria-label="Open worker chat"]')).toBeNull();
    details?.querySelector<HTMLButtonElement>('button[aria-label="Interrupt worker"]')!.click();
    await tick();
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'subagent_stop' }));
    document.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Interrupt worker"]')!.click();
    await tick();
    await Promise.resolve();

    expect(connection.send).toHaveBeenCalledWith({
      type: 'subagent_stop',
      sessionId: 'root',
      path: ['worker'],
      incarnation: 'inc-worker',
      expectedSessionId: 'child-worker',
    });
    expect(sessionRegistry.getSubagentAttachment('root', ['worker'])?.closed).toBe(true);
  });

  it('opens the confirmation dialog from the inspector and tears down on confirm', async () => {
    sessionRegistry.selectSubagentView('root', ['worker']);
    const target = render();
    await tick();

    teardownButton(target, 'worker').click();
    await tick();

    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('Remove worker?');
    // The dialog names the row's child; the inspected view stays untouched.
    expect(sessionRegistry.getSelectedSubagentPath('root')).toEqual(['worker']);

    document.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Remove worker"]')!.click();
    await tick();
    await Promise.resolve();
    await Promise.resolve();

    expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'subagent_teardown', sessionId: 'root', path: ['worker'], incarnation: 'inc-worker' }));
    settleTeardown();
    await tick();

    expect(target.querySelector('[aria-label="Remove worker"]')).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(target.querySelector('[role="status"]')).toBeNull();
    expect(sessionRegistry.getLatestSubagentClosedNotice('root')).not.toBeNull();
  });

  it('keeps the child when the row teardown is canceled', async () => {
    sessionRegistry.selectSubagentView('root', ['worker']);
    const target = render();
    await tick();

    teardownButton(target, 'worker').click();
    await tick();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    const cancel = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((button) => button.textContent?.trim() === 'Cancel');
    cancel!.click();
    await tick();

    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'subagent_teardown' }));
    expect(sessionRegistry.getSubagentAttachment('root', ['worker'])?.closed).toBe(false);
  });
});

describe('SubagentDialogs', () => {
  it('shows only requests for the viewed session and cancels without sending', async () => {
    sessionRegistry.addSession('other', '/other', 'other');
    sessionRegistry.requestSubagentResurrection('other', ['worker'], { savedSessionId: 'other-worker' });
    const target = renderDialogs();
    await tick();
    expect(target.querySelector('[role="dialog"]')).toBeNull();
    sessionRegistry.switchTo('other');
    await tick();
    expect(target.querySelector<HTMLInputElement>('[aria-label="Saved session ID"]')?.value).toBe('other-worker');
    const cancel = [...target.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((button) => button.textContent?.trim() === 'Cancel');
    cancel!.click();
    await tick();
    expect(sessionRegistry.getPendingSubagentResurrection('other')).toBeNull();
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'subagent_resurrect' }));
  });

  function removeWorkerNode(): void {
    sessionRegistry.handleEvent({
      type: 'subagent_event',
      sessionId: 'root',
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
    expect(sessionRegistry.getLatestSubagentClosedNotice('root')).not.toBeNull();
  });

  it('auto-dismisses an unavailable notice after ten seconds', async () => {
    vi.useFakeTimers();
    const target = renderDialogs();
    await tick();

    sessionRegistry.handleEvent({
      type: 'subagent_view_closed',
      sessionId: 'root',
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

    sessionRegistry.requestSubagentResurrection('root', ['worker'], {
      savedSessionId: 'saved-worker',
      task: 'Original review task',
      channels: ['parent'],
      model: 'provider/model',
    });
    await tick();

    expect(target.querySelector('[role="status"]')).toBeNull();
    expect(target.querySelector('[role="dialog"]')?.textContent).toContain('Resurrect child session');
    expect(target.querySelector<HTMLInputElement>('[aria-label="Saved session ID"]')?.value).toBe('saved-worker');
    expect(target.querySelector<HTMLTextAreaElement>('[aria-label="Task"]')?.value).toBe('');
    expect(target.querySelector('[aria-label="Communication channels"]')).toBeNull();
    expect(target.querySelector<HTMLInputElement>('[aria-label="Model"]')?.value).toBe('provider/model');
    expect(sessionRegistry.getPendingSubagentResurrection('root')).not.toBeNull();
  });

  it.each([
    { savedModel: 'provider/model', initialLevel: '', selectedLevel: 'off', sentModel: 'provider/model:off' },
    { savedModel: 'provider/model:variant:low', initialLevel: 'low', selectedLevel: 'high', sentModel: 'provider/model:variant:high' },
    { savedModel: 'provider/model:low', initialLevel: 'low', selectedLevel: '', sentModel: 'provider/model' },
  ])('sends $sentModel when resurrecting $savedModel', async ({ savedModel, initialLevel, selectedLevel, sentModel }) => {
    const target = renderDialogs();
    await tick();
    sessionRegistry.requestSubagentResurrection('root', ['worker'], { model: savedModel });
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

  it('prefills saved session details but not the task after reload', async () => {
    const root = sessionRegistry.sessions.root;
    sessionRegistry.clearSubagentRoot('root');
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
                    sessionId: 'saved-worker',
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
    sessionRegistry.requestSubagentResurrection('root', ['worker']);
    await tick();

    const dialog = target.querySelector('[role="dialog"]');
    expect(dialog?.querySelector<HTMLInputElement>('[aria-label="Saved session ID"]')?.value).toBe('saved-worker');
    expect(dialog?.querySelector<HTMLInputElement>('[aria-label="Local ID"]')?.value).toBe('worker');
    expect(dialog?.querySelector<HTMLTextAreaElement>('[aria-label="Task"]')?.value).toBe('');
    expect(dialog?.querySelector('[aria-label="Communication channels"]')).toBeNull();
    expect(dialog?.querySelector<HTMLInputElement>('[aria-label="Model"]')?.value).toBe('provider/model');
  });
});

describe('AgentTree identity menu', () => {
  it('copies a child session id from the desktop row menu', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const target = render();
    await tick();

    const row = target.querySelector<HTMLElement>('[data-node="worker"]');
    expect(row).not.toBeNull();
    row!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }));
    await tick();

    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"], [data-slot="context-menu-item"]')].find(
      (candidate) => candidate.textContent?.trim() === 'Copy session ID',
    );
    expect(item).not.toBeUndefined();
    item!.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith('child-worker'));
  });
});

describe('AgentTree explicit hold', () => {
  function updateWorker(sequence: number, overrides: Partial<SubagentNodeSnapshot>): void {
    sessionRegistry.handleEvent({
      type: 'subagent_event',
      sessionId: 'root',
      cursor: sequence,
      sequence,
      kind: 'node_updated',
      node: { ...node(['worker']), ...overrides },
    });
  }

  function holdButton(scope: ParentNode, label: string): HTMLButtonElement | null {
    return scope.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  }

  it('offers Hold in the expanded inspector and waits for the node to report its state', async () => {
    const target = render();
    await tick();

    const row = target.querySelector('[data-node="worker"]')!;
    expect(holdButton(row, 'Hold worker results')).toBeNull();
    target.querySelector<HTMLButtonElement>('button[aria-label="Inspect worker"]')!.click();
    await tick();

    const details = target.querySelector('[aria-label="Selected subagent details"]')!;
    const button = holdButton(details, 'Hold worker results');
    expect(button?.getAttribute('aria-pressed')).toBe('false');
    button!.click();
    await tick();

    expect(connection.send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'subagent_set_hold', sessionId: 'root', path: ['worker'], incarnation: 'inc-worker', held: true }),
    );
    expect(holdButton(details, 'Hold worker results')?.getAttribute('aria-pressed')).toBe('false');
  });

  it('shows the held settlement in the collapsed row and releases it from the inspector', async () => {
    const target = render();
    await tick();

    updateWorker(2, { state: 'idle', held: true, heldSettlement: 'idle' });
    await tick();

    const row = target.querySelector('[data-node="worker"]')!;
    expect(row.textContent).toContain('Result held');
    expect(row.textContent).not.toMatch(/\bidle\b/i);
    expect(holdButton(row, 'Release worker results')).toBeNull();
    target.querySelector<HTMLButtonElement>('button[aria-label="Inspect worker"]')!.click();
    await tick();

    const details = target.querySelector('[aria-label="Selected subagent details"]')!;
    const release = holdButton(details, 'Release worker results');
    expect(release?.getAttribute('aria-pressed')).toBe('true');
    release!.click();
    await tick();

    expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'subagent_set_hold', path: ['worker'], held: false }));
  });

  it('shows the hold state and toggle in the inspector', async () => {
    updateWorker(2, { held: true, heldSettlement: 'errored', state: 'errored' });
    const target = render();
    await tick();

    target.querySelector<HTMLButtonElement>('button[aria-label="Inspect worker"]')!.click();
    await tick();

    const details = target.querySelector('[aria-label="Selected subagent details"]')!;
    expect(details.textContent).toContain('Result held');
    holdButton(details, 'Release worker results')!.click();
    await tick();
    expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'subagent_set_hold', held: false }));
  });

  it('offers no hold in the inspector for a settled child that holds nothing', async () => {
    updateWorker(2, { state: 'dead' });
    const target = render();
    await tick();

    target.querySelector<HTMLButtonElement>('button[aria-label="Inspect worker"]')!.click();
    await tick();
    expect(holdButton(target.querySelector('[aria-label="Selected subagent details"]')!, 'Hold worker results')).toBeNull();
  });
});

describe('Mobile AgentTree', () => {
  function action(target: ParentNode, label: string): HTMLButtonElement {
    const button = target.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
    expect(button).not.toBeNull();
    return button!;
  }

  it('shows the assignment on mobile and prioritizes a failure when work halts', async () => {
    const target = renderMobile();
    await tick();
    const row = action(target, 'Inspect worker/scout');
    sessionRegistry.handleEvent({
      type: 'subagent_event',
      sessionId: 'root',
      cursor: 2,
      sequence: 2,
      kind: 'node_updated',
      node: { ...node(['worker', 'scout']), state: 'running', waitingFor: [] },
    });
    await tick();
    expect(row.textContent).toContain(initialTask);

    sessionRegistry.handleEvent({
      type: 'subagent_event',
      sessionId: 'root',
      cursor: 3,
      sequence: 3,
      kind: 'node_updated',
      node: { ...node(['worker', 'scout']), state: 'errored', lastError: 'Child rejected its initial task' },
    });
    await tick();

    expect(row.textContent).toContain('Child rejected its initial task');
    expect(row.textContent).not.toContain('checking callback ownership');
  });

  it('shows persona icons, names and readable state labels', async () => {
    sessionRegistry.handleEvent({
      type: 'subagent_snapshot',
      sessionId: 'root',
      sequence: 2,
      ready: true,
      nodes: [{ ...node(['worker']), personaIcon: '◆', state: 'running' }, node(['worker', 'scout']), { ...node(['examples']), persona: undefined, state: 'idle' }],
    });
    const target = renderMobile();
    await tick();

    const worker = action(target, 'Inspect worker');
    expect(worker.textContent).toMatch(/◆\s*reviewer\s*:\s*worker/);
    const descriptions = (worker.getAttribute('aria-describedby') ?? '').split(' ').map((id) => document.getElementById(id));
    expect(descriptions.some((element) => element?.textContent?.includes('Running'))).toBe(true);
    expect(action(target, 'Inspect worker/scout').querySelector('[data-workspace-icon="persona"]')).not.toBeNull();
    const examples = action(target, 'Inspect examples');
    expect(examples.textContent).toContain('examples');
    expect(examples.querySelector('[data-persona-icon]')).toBeNull();
    expect(examples.textContent).toContain('Idle');
  });

  it('toggles the inline inspector from the row and opens chat from its Chat button', async () => {
    const target = renderMobile();
    await tick();

    const inspect = action(target, 'Inspect worker');
    inspect.click();
    await tick();
    const activity = target.querySelector('[aria-label="Selected subagent details"]')!;
    expect(activity.querySelector('summary')?.textContent).toContain('31% context');
    activity.querySelector('summary')!.click();
    expect(activity.textContent).toContain('checking callback ownership');
    expect(action(activity, 'Expand usage breakdown')).not.toBeNull();
    expect(sessionRegistry.getSelectedSubagentPath('root')).toBeNull();
    expect(closeDrawer).not.toHaveBeenCalled();

    inspect.click();
    await tick();
    expect(target.querySelector('[aria-label="Selected subagent details"]')).toBeNull();

    const chat = action(target, 'Open worker chat');
    expect(chat.textContent?.trim()).toBe('Chat');
    chat.click();
    await tick();
    expect(sessionRegistry.getSelectedSubagentPath('root')).toEqual(['worker']);
    expect(closeDrawer).toHaveBeenCalledTimes(1);
  });

  it('groups hold and remove actions and updates the hold control from live state', async () => {
    const target = renderMobile();
    await tick();
    action(target, 'Inspect worker').click();
    await tick();

    const actions = target.querySelector('[role="group"][aria-label="Subagent actions"]')!;
    expect(actions).not.toBeNull();
    const hold = action(actions, 'Hold worker results');
    expect(hold.getAttribute('aria-pressed')).toBe('false');
    expect(action(actions, 'Remove worker')).not.toBeNull();
    expect(actions.textContent).not.toContain('until you release it');
    hold.click();
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'subagent_set_hold', path: ['worker'], held: true })));
    await vi.waitFor(() => expect(hold.disabled).toBe(false));

    sessionRegistry.handleEvent({
      type: 'subagent_event',
      sessionId: 'root',
      cursor: 2,
      sequence: 2,
      kind: 'node_updated',
      node: { ...node(['worker']), held: true, heldSettlement: 'idle', state: 'idle' },
    });
    await tick();
    const release = action(actions, 'Release worker results');
    expect(release.getAttribute('aria-pressed')).toBe('true');
    release.click();
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'subagent_set_hold', path: ['worker'], held: false })));
    await vi.waitFor(() => expect(release.disabled).toBe(false));
  });

  it('interrupts the inspected agent from the action group without switching chat', async () => {
    const target = renderMobile();
    await tick();
    action(target, 'Inspect worker').click();
    await tick();

    const actions = target.querySelector('[role="group"][aria-label="Subagent actions"]')!;
    const interrupt = action(actions, 'Interrupt worker');
    expect(interrupt.textContent?.trim()).toBe('Interrupt');
    interrupt.click();
    await tick();
    action(document.querySelector('[role="dialog"]')!, 'Interrupt worker').click();

    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'subagent_stop', path: ['worker'] })));
    expect(sessionRegistry.getSelectedSubagentPath('root')).toBeNull();
    expect(closeDrawer).not.toHaveBeenCalled();
  });

  it('confirms removal before tearing down an inspected agent', async () => {
    const target = renderMobile();
    await tick();
    action(target, 'Inspect worker').click();
    await tick();
    action(target, 'Remove worker').click();

    await vi.waitFor(() => expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain('Remove worker?'));
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'subagent_teardown' }));
    const confirm = [...document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((button) => button.textContent?.trim() === 'Remove agent');
    expect(confirm).toBeDefined();
    confirm!.click();
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'subagent_teardown', path: ['worker'], incarnation: 'inc-worker' })));
    await vi.waitFor(() => expect(document.body.querySelector('[role="dialog"]')).toBeNull());
  });

  it('offers release but not removal for an unavailable held agent', async () => {
    sessionRegistry.handleEvent({
      type: 'subagent_event',
      sessionId: 'root',
      cursor: 2,
      sequence: 2,
      kind: 'node_updated',
      node: { ...node(['worker']), state: 'errored', held: true, heldSettlement: 'errored' },
    });
    const target = renderMobile();
    await tick();
    action(target, 'Inspect worker').click();
    await tick();

    expect(action(target, 'Release worker results')).not.toBeNull();
    expect(target.querySelector('button[aria-label="Remove worker"]')).toBeNull();
  });
});
