// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { ComponentProps } from 'svelte';
import { fromStore, writable } from 'svelte/store';
import type { MobileSessionNavigation } from '#lib/mobile-session-navigation.js';
import type { PimoteResponse } from '@pimote/shared';
import Panel from './Panel.svelte';
import { panelStore } from '#lib/stores/panel-store.svelte.js';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
import type { SubagentNodeSnapshot } from '@pimote/shared';
import { availableComparison, history } from '#lib/change-history/fixtures.test-support.js';

// Panel imports the session registry, whose command paths flow through the
// connection. Mock it so teardown outcomes stay observable without a socket.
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

function render(onClose?: () => void, mobileSession?: ComponentProps<typeof Panel>['mobileSession']): HTMLElement {
  const target = document.createElement('div');
  document.body.append(target);
  const component = mount(Panel, { target, props: { onClose, mobileSession } });
  destroy = () => unmount(component);
  return target;
}

function renderMobile(): HTMLElement {
  panelStore.setContainerWidth(390);
  panelStore.openPanel();
  const screen = fromStore(writable<MobileSessionNavigation['screen']>('overview'));
  return render(() => panelStore.closePanel(), {
    get screen() {
      return screen.current;
    },
    openDetails() {
      screen.current = 'details';
    },
    back() {
      screen.current = 'overview';
    },
  });
}

function touch(element: Element, type: string, x: number, y: number, pointerId = 1, isPrimary = true): void {
  element.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerType: 'touch', pointerId, isPrimary, clientX: x, clientY: y }));
}

function rootButton(target: HTMLElement): HTMLButtonElement {
  const button = target.querySelector<HTMLButtonElement>('button[aria-label="Show root session"]');
  expect(button).not.toBeNull();
  return button!;
}

function teardownButton(target: HTMLElement, path: string): HTMLButtonElement {
  const button = target.querySelector<HTMLButtonElement>(`button[aria-label="Teardown ${path}"]`);
  expect(button).not.toBeNull();
  return button!;
}

beforeEach(() => {
  vi.clearAllMocks();
  panelStore.reset();
  panelStore.collapsed = false;
  panelStore.presentation = 'sidebar';
  panelStore.openPanel();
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
  panelStore.reset();
  panelStore.collapsed = false;
  panelStore.presentation = 'sidebar';
  panelStore.openPanel();
  document.body.replaceChildren();
});

describe('mobile Git branch entry', () => {
  it('does not offer root history while the selected child has no attachment', async () => {
    sessionRegistry.viewed!.gitBranch = 'root-branch';
    const target = renderMobile();
    await tick();
    expect(target.querySelector('button[aria-label="Git branch info: root-branch"]')).not.toBeNull();
    sessionRegistry.selectSubagentView('root', ['worker', 'scout']);
    await tick();
    expect(target.textContent).toContain('Subagent of');
    expect(target.querySelector('button[aria-label="Git branch info: root-branch"]')).toBeNull();
  });

  it('opens a child member history with the member filter', async () => {
    sessionRegistry.selectSubagentView('root', ['worker']);
    sessionRegistry.updateMeta('child-worker', { gitBranch: 'member-branch', gitScope: 'checkout', contextUsage: null, lifetimeCostUsd: 0 });
    const recorded = history('root');
    const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => {
      if (command.type === 'list_change_histories') {
        return {
          id: 'list',
          success: true,
          data: { histories: [{ id: 'root', kind: 'root', checkouts: recorded.scope }], selection: { kind: 'available', historyId: 'root', repoIds: ['b'] } },
        };
      }
      if (command.type === 'get_change_history') {
        return { id: 'history', success: true, data: { history: recorded } };
      }
      if (command.type === 'compare_change_history') {
        return availableComparison(command);
      }
      return { id: 'unexpected', success: false, error: 'Unexpected command' };
    });
    try {
      const target = renderMobile();
      await tick();
      const branch = target.querySelector<HTMLButtonElement>('button[aria-label="Git branch info: member-branch"]');
      expect(branch).not.toBeNull();
      branch!.click();
      await vi.waitFor(() => expect(document.body.querySelector('a[href="/change-history/root/root?repo=b"]')).not.toBeNull());
      expect(send).toHaveBeenCalledWith({ type: 'list_change_histories', sessionId: 'root', childSessionId: 'child-worker' });
      expect(target.textContent).toContain('Subagent of');
    } finally {
      send.mockRestore();
    }
  });
});

describe('Panel drawer gestures', () => {
  function renderDrawer(): HTMLElement {
    panelStore.setContainerWidth(390);
    panelStore.openPanel();
    return render(() => panelStore.closePanel());
  }

  it('closes the drawer when a touch swipes right across its content', async () => {
    const target = renderDrawer();
    await tick();
    const element = rootButton(target);

    touch(element, 'pointerdown', 100, 100);
    touch(element, 'pointermove', 160, 105);
    touch(element, 'pointerup', 210, 108);
    await tick();

    expect(panelStore.open).toBe(false);
  });

  it.each([
    ['a short drag', 125, 102],
    ['a leftward swipe', 0, 102],
    ['a vertical swipe', 110, 220],
    ['a vertical-leaning diagonal swipe', 200, 220],
  ])('keeps the drawer open after %s', async (_label, endX, endY) => {
    const target = renderDrawer();
    await tick();
    const element = rootButton(target);

    touch(element, 'pointerdown', 100, 100);
    touch(element, 'pointermove', endX, endY);
    touch(element, 'pointerup', endX, endY);
    await tick();

    expect(panelStore.open).toBe(true);
  });

  it('does not close the drawer when the touch is cancelled', async () => {
    const target = renderDrawer();
    await tick();
    const element = rootButton(target);

    touch(element, 'pointerdown', 100, 100);
    touch(element, 'pointermove', 210, 100);
    touch(element, 'pointercancel', 210, 100);
    touch(element, 'pointerup', 210, 100);
    await tick();

    expect(panelStore.open).toBe(true);
  });

  it('does not close the drawer during a multi-touch gesture', async () => {
    const target = renderDrawer();
    await tick();
    const element = rootButton(target);

    touch(element, 'pointerdown', 100, 100);
    touch(element, 'pointermove', 160, 100);
    touch(element, 'pointerdown', 120, 110, 2, false);
    touch(element, 'pointerup', 220, 100);
    await tick();

    expect(panelStore.open).toBe(true);
  });

  it.each([true, false])('accepts the next tap after a short drag (gesture click delivered: %s)', async (gestureClickDelivered) => {
    const target = renderDrawer();
    await tick();
    const button = target.querySelector<HTMLButtonElement>('button[aria-label="Close panels"]')!;

    touch(button, 'pointerdown', 100, 100);
    touch(button, 'pointermove', 130, 100);
    touch(button, 'pointerup', 130, 100);
    if (gestureClickDelivered) {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
    }
    await tick();
    expect(panelStore.open).toBe(true);

    touch(button, 'pointerdown', 130, 100);
    touch(button, 'pointerup', 130, 100);
    button.click();
    await tick();
    expect(panelStore.open).toBe(false);
  });

  it('accepts keyboard activation after a drag without a click', async () => {
    const target = renderDrawer();
    await tick();
    const button = target.querySelector<HTMLButtonElement>('button[aria-label="Close panels"]')!;

    touch(button, 'pointerdown', 100, 100);
    touch(button, 'pointermove', 130, 100);
    touch(button, 'pointerup', 130, 100);
    button.click();
    await tick();

    expect(panelStore.open).toBe(false);
  });

  it('does not close the drawer after a mouse drag', async () => {
    const target = renderDrawer();
    await tick();
    const element = rootButton(target);

    for (const [type, clientX] of [
      ['pointerdown', 100],
      ['pointermove', 220],
      ['pointerup', 220],
    ] as const) {
      element.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'mouse', pointerId: 1, isPrimary: true, clientX, clientY: 100 }));
    }
    await tick();

    expect(panelStore.open).toBe(true);
  });

  it('does not close the sidebar after a touch swipe', async () => {
    const target = render(() => panelStore.closePanel());
    await tick();
    const element = rootButton(target);

    touch(element, 'pointerdown', 100, 100);
    touch(element, 'pointermove', 220, 100);
    touch(element, 'pointerup', 220, 100);
    await tick();

    expect(panelStore.open).toBe(true);
  });
});

describe('Panel hierarchy navigation', () => {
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
    const scoutCommand = scoutRow.querySelector('dl.tree-row-command');
    expect(scoutCommand).not.toBeNull();
    expect(scoutCommand?.textContent).toContain('Child rejected its initial task');
    expect(scoutCommand?.textContent).not.toContain('checking callback ownership');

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
    expect(details?.textContent).toMatch(/Waits\s*Root session/);
  });

  it('inspects a child below the full tree without showing its initial task or switching the conversation', async () => {
    const target = render();
    await tick();
    expect(target.querySelector('button[aria-label="Inspect worker/scout"]')).not.toBeNull();
    const mainRow = target.querySelector<HTMLElement>('[data-node="worker"]');
    const mainCommand = mainRow?.querySelector('dl.tree-row-command');
    expect(mainCommand).not.toBeNull();
    expect(mainCommand?.querySelector('dt')).toBeNull();
    expect(mainCommand?.querySelector('dd')?.textContent).toContain('checking callback ownership');
    expect(mainCommand?.parentElement).toBe(mainRow);
    expect(mainRow?.querySelector('[data-folder-icon="persona"]')).not.toBeNull();
    const mainRowButton = mainRow?.querySelector<HTMLButtonElement>('button[aria-label="Inspect worker"]');
    expect(mainRowButton?.getAttribute('aria-expanded')).toBe('false');
    expect(mainRowButton?.textContent?.match(/worker/g)).toHaveLength(1);
    expect(mainRowButton?.textContent).not.toContain('waiting');
    expect(mainRowButton?.querySelector('[data-agent-chip]')?.getAttribute('aria-label')).toContain(', waiting');
    expect(mainRow?.textContent).toContain('31%');
    expect(mainRow?.querySelector('button[aria-label="Show worker view"]')).not.toBeNull();

    target.querySelector<HTMLButtonElement>('button[aria-label="Inspect worker"]')!.click();
    await tick();

    const hierarchy = target.querySelector('[aria-label="Subagents"]')!;
    const details = target.querySelector('[aria-label="Selected subagent details"]')!;
    const nestedRow = target.querySelector<HTMLElement>('[data-node="worker/scout"]')!;
    expect(mainRowButton?.getAttribute('aria-expanded')).toBe('true');
    expect(details).not.toBeNull();
    expect(mainRow?.contains(details)).toBe(true);
    expect(mainRow!.compareDocumentPosition(nestedRow) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(hierarchy.querySelector('button[aria-label="Inspect worker/scout"]')).not.toBeNull();
    expect(target.querySelectorAll('[aria-label="Selected subagent details"]')).toHaveLength(1);
    expect(mainRow?.querySelector('dl.tree-row-command')).toBeNull();
    expect(details.textContent).not.toContain(initialTask);
    expect(details.textContent).not.toContain('reviewer');
    expect(details.textContent).not.toContain('Persona');
    expect(details.textContent).not.toContain('View closed');
    const viewLabel = [...details.querySelectorAll('.metadata-label')].find((label) => label.textContent === 'View');
    expect(viewLabel?.nextElementSibling?.textContent).toBe('open');
    expect(details.textContent).not.toContain('Working directory');
    expect(details.textContent).toContain('provider/review-model');
    const detailCommands = details.querySelectorAll('dl.agent-inspector-command');
    expect(detailCommands[0]?.querySelector('dt')?.textContent).toBe('Last activity');
    expect(detailCommands[0]?.querySelector('dd')?.textContent).toContain('checking callback ownership');
    const usage = details.querySelector('.agent-inspector-usage');
    expect(detailCommands[0]?.compareDocumentPosition(usage!) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(details.textContent).toContain('parent');
    expect(details.textContent).toContain('worker/scout');
    expect(details.textContent).not.toContain('State');
    expect(details.textContent).not.toContain('Context');
    expect(details.textContent).toContain('Turns');
    expect(details.textContent).toContain('2');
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

    mainRowButton?.click();
    await tick();
    expect(target.querySelector('[aria-label="Selected subagent details"]')).toBeNull();
    expect(mainRowButton?.getAttribute('aria-expanded')).toBe('false');
    expect(mainRow?.querySelector('dl.tree-row-command')).not.toBeNull();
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

  it('shows a different model below the agent and keeps it in expanded details', async () => {
    sessionRegistry.sessions.root.model = { provider: 'provider', id: 'parent-model', name: 'Parent' };
    sessionRegistry.sessions.root.thinkingLevel = 'high';
    const target = render();
    await tick();

    const button = target.querySelector<HTMLButtonElement>('button[aria-label="Inspect worker"]')!;
    expect(button.textContent).toContain('provider/review-model · high');
    button.click();
    await tick();

    expect(button.textContent).not.toContain('provider/review-model');
    const details = target.querySelector('[aria-label="Selected subagent details"]')!;
    expect(details.textContent).toContain('provider/review-model · high');
    button.click();
    await tick();
    expect(button.textContent).toContain('provider/review-model · high');
  });

  it('shows a model when only the thinking level differs and follows live changes', async () => {
    sessionRegistry.sessions.root.model = { provider: 'provider', id: 'review-model', name: 'Review' };
    sessionRegistry.sessions.root.thinkingLevel = 'high';
    const target = render();
    await tick();

    const button = target.querySelector<HTMLButtonElement>('button[aria-label="Inspect worker"]')!;
    expect(button.textContent).not.toContain('provider/review-model');
    sessionRegistry.sessions.root.thinkingLevel = 'low';
    await tick();
    expect(button.textContent).toContain('provider/review-model · high');

    sessionRegistry.sessions.root.thinkingLevel = 'high';
    await tick();
    expect(button.textContent).not.toContain('provider/review-model');
    sessionRegistry.handleEvent({
      type: 'subagent_snapshot',
      sessionId: 'root',
      sequence: 2,
      ready: true,
      nodes: [{ ...node(['worker']), thinkingLevel: 'low' }, node(['worker', 'scout'])],
    });
    await tick();
    expect(button.textContent).toContain('provider/review-model · low');
  });

  it('compares nested agents with their immediate parent', async () => {
    sessionRegistry.sessions.root.model = { provider: 'provider', id: 'root-model', name: 'Root' };
    sessionRegistry.sessions.root.thinkingLevel = 'high';
    const target = render();
    await tick();

    const worker = target.querySelector<HTMLButtonElement>('button[aria-label="Inspect worker"]')!;
    const scout = target.querySelector<HTMLButtonElement>('button[aria-label="Inspect worker/scout"]')!;
    expect(worker.textContent).toContain('provider/review-model · high');
    expect(scout.textContent).not.toContain('provider/review-model');

    sessionRegistry.handleEvent({
      type: 'subagent_snapshot',
      sessionId: 'root',
      sequence: 2,
      ready: true,
      nodes: [{ ...node(['worker']), model: 'provider/root-model' }, node(['worker', 'scout'])],
    });
    await tick();
    expect(worker.textContent).not.toContain('provider/root-model');
    expect(scout.textContent).toContain('provider/review-model · high');

    sessionRegistry.handleEvent({
      type: 'subagent_snapshot',
      sessionId: 'root',
      sequence: 3,
      ready: true,
      nodes: [
        { ...node(['worker']), model: 'provider/root-model' },
        { ...node(['worker', 'scout']), model: 'provider/root-model', thinkingLevel: 'low' },
      ],
    });
    await tick();
    expect(scout.textContent).toContain('provider/root-model · low');
  });

  it('matches qualified and unqualified model IDs without hiding known provider changes', async () => {
    sessionRegistry.sessions.root.model = { provider: 'router', id: 'vendor/model', name: 'Model' };
    sessionRegistry.sessions.root.thinkingLevel = 'high';
    sessionRegistry.handleEvent({
      type: 'subagent_snapshot',
      sessionId: 'root',
      sequence: 2,
      ready: true,
      nodes: [
        { ...node(['worker']), model: 'vendor/model' },
        { ...node(['worker', 'scout']), model: 'router/vendor/model' },
      ],
    });
    const target = render();
    await tick();

    const worker = target.querySelector<HTMLButtonElement>('button[aria-label="Inspect worker"]')!;
    const scout = target.querySelector<HTMLButtonElement>('button[aria-label="Inspect worker/scout"]')!;
    expect(worker.textContent).not.toContain('vendor/model');
    expect(scout.textContent).not.toContain('vendor/model');

    sessionRegistry.handleEvent({
      type: 'subagent_snapshot',
      sessionId: 'root',
      sequence: 3,
      ready: true,
      nodes: [
        { ...node(['worker']), model: 'other/vendor/model' },
        { ...node(['worker', 'scout']), model: 'router/vendor/model' },
      ],
    });
    await tick();
    expect(worker.textContent).toContain('other/vendor/model · high');
    expect(scout.textContent).toContain('router/vendor/model · high');
  });

  it('does not infer differences from missing model or thinking data', async () => {
    const target = render();
    await tick();
    const worker = target.querySelector<HTMLButtonElement>('button[aria-label="Inspect worker"]')!;
    expect(worker.textContent).not.toContain('provider/review-model');

    sessionRegistry.sessions.root.model = { provider: 'provider', id: 'root-model', name: 'Root' };
    sessionRegistry.sessions.root.thinkingLevel = 'high';
    sessionRegistry.handleEvent({
      type: 'subagent_snapshot',
      sessionId: 'root',
      sequence: 2,
      ready: true,
      nodes: [{ ...node(['worker']), model: 'provider/root-model', thinkingLevel: undefined }, node(['worker', 'scout'])],
    });
    await tick();
    expect(worker.textContent).not.toContain('provider/root-model');

    sessionRegistry.handleEvent({
      type: 'subagent_snapshot',
      sessionId: 'root',
      sequence: 3,
      ready: true,
      nodes: [{ ...node(['worker']), model: 'provider/other-model', thinkingLevel: undefined }, node(['worker', 'scout'])],
    });
    await tick();
    expect(worker.textContent).toContain('provider/other-model');

    sessionRegistry.handleEvent({
      type: 'subagent_snapshot',
      sessionId: 'root',
      sequence: 4,
      ready: true,
      nodes: [{ ...node(['worker']), model: undefined, thinkingLevel: 'low' }, node(['worker', 'scout'])],
    });
    await tick();
    expect(worker.textContent).toContain('— · low');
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
    expect(details?.textContent).not.toContain('Waits');
  });

  it('hides the root row and section labels when the hierarchy has no children', async () => {
    sessionRegistry.handleEvent({
      type: 'subagent_snapshot',
      sessionId: 'root',
      sequence: 2,
      ready: true,
      nodes: [],
    });
    const target = render();
    await tick();

    expect(target.querySelector('button[aria-label="Show root session"]')).toBeNull();
    expect(target.querySelector('[aria-label="Subagents"]')).toBeNull();
    expect(target.textContent).not.toContain('Extensions');
  });

  it.each(['sidebar', 'drawer'] as const)('returns to the root from the %s without releasing the child', async (presentation) => {
    panelStore.setContainerWidth(presentation === 'drawer' ? 390 : 1120);
    panelStore.openPanel();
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
    expect(panelStore.open).toBe(presentation === 'sidebar');

    if (presentation === 'drawer') {
      panelStore.openPanel();
    }
    target.querySelector<HTMLButtonElement>('[data-node="worker"] button[aria-label="Show worker view"]')!.click();
    await tick();
    expect(sessionRegistry.viewedSurface?.kind).toBe('child');
    expect(sessionRegistry.getSubagentAttachment('root', ['worker'])?.draftText).toBe('Child draft');
    expect(sessionRegistry.getSubagentAttachment('root', ['worker'])?.messages[0].content[0]).toMatchObject({ type: 'text', text: initialTask });
  });
});

describe('Panel row teardown', () => {
  function openWorkerChildView(): void {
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
    sessionRegistry.selectSubagentView('root', ['worker']);
  }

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

    expect(target.querySelector('[data-node="worker"] button[aria-label="Show worker view"]')).not.toBeNull();
    expect(target.querySelector('[data-node="worker"] button[aria-label="Teardown worker"]')).toBeNull();
    expect(target.querySelector('[aria-label="Selected subagent details"]')).toBeNull();

    target.querySelector<HTMLButtonElement>('button[aria-label="Inspect worker"]')!.click();
    await tick();

    const details = target.querySelector('[aria-label="Selected subagent details"]');
    expect(details?.querySelector('button[aria-label="Show worker view"]')).toBeNull();
    expect(details?.querySelector('button[aria-label="Teardown worker"]')).not.toBeNull();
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
    expect(target.querySelector('[aria-label="Selected subagent details"] button[aria-label="Teardown worker"]')).toBeNull();

    target.querySelector<HTMLButtonElement>('button[aria-label="Inspect worker/scout"]')!.click();
    await tick();
    expect(target.querySelector('[aria-label="Selected subagent details"] button[aria-label="Teardown worker/scout"]')).not.toBeNull();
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
    expect(target.querySelector('[data-node="worker"] button[aria-label="Open worker view"]')).not.toBeNull();
    expect(details?.querySelector('button[aria-label="Open worker view"]')).toBeNull();
    details?.querySelector<HTMLButtonElement>('button[aria-label="Interrupt worker"]')!.click();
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
    vi.mocked(connection.send).mockClear();
    openWorkerChildView();
    const target = render();
    await tick();

    teardownButton(target, 'worker').click();
    await tick();

    const dialog = target.querySelector('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('Teardown worker?');
    // The dialog names the row's child; the inspected view stays untouched.
    expect(sessionRegistry.getSelectedSubagentPath('root')).toEqual(['worker']);

    target.querySelector<HTMLButtonElement>('[role="alertdialog"] button[aria-label="Teardown worker"]')!.click();
    await tick();
    await Promise.resolve();
    await Promise.resolve();

    expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'subagent_teardown', sessionId: 'root', path: ['worker'], incarnation: 'inc-worker' }));
    settleTeardown();
    await tick();

    expect(target.querySelector('[aria-label="Teardown worker"]')).toBeNull();
    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(target.querySelector('[role="status"]')).toBeNull();
    expect(sessionRegistry.getLatestSubagentClosedNotice('root')).not.toBeNull();
  });

  it('keeps the child when the row teardown is canceled', async () => {
    openWorkerChildView();
    const target = render();
    await tick();

    teardownButton(target, 'worker').click();
    await tick();
    expect(target.querySelector('[role="alertdialog"]')).not.toBeNull();

    const cancel = [...target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find((button) => button.textContent?.trim() === 'Cancel');
    cancel!.click();
    await tick();

    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'subagent_teardown' }));
    expect(sessionRegistry.getSubagentAttachment('root', ['worker'])?.closed).toBe(false);
  });
});

describe('Panel lifecycle notices', () => {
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
    const target = render();
    await tick();

    removeWorkerNode();
    await tick();

    expect(target.querySelector('[role="status"]')).toBeNull();
    expect(sessionRegistry.getLatestSubagentClosedNotice('root')).not.toBeNull();
  });

  it('auto-dismisses an unavailable notice after ten seconds', async () => {
    vi.useFakeTimers();
    const target = render();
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

  it('opens resurrection from a request without a panel notice', async () => {
    const target = render();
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
    expect(target.querySelector<HTMLInputElement>('[aria-label="Communication channels"]')?.value).toBe('parent');
    expect(target.querySelector<HTMLInputElement>('[aria-label="Model"]')?.value).toBe('provider/model');
    expect(sessionRegistry.getPendingSubagentResurrection('root')).not.toBeNull();
  });

  it.each([
    { savedModel: 'provider/model', initialLevel: '', selectedLevel: 'off', sentModel: 'provider/model:off' },
    { savedModel: 'provider/model:variant:low', initialLevel: 'low', selectedLevel: 'high', sentModel: 'provider/model:variant:high' },
    { savedModel: 'provider/model:low', initialLevel: 'low', selectedLevel: '', sentModel: 'provider/model' },
  ])('sends $sentModel when resurrecting $savedModel', async ({ savedModel, initialLevel, selectedLevel, sentModel }) => {
    const target = render();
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

    const target = render();
    await tick();
    sessionRegistry.requestSubagentResurrection('root', ['worker']);
    await tick();

    const dialog = target.querySelector('[role="dialog"]');
    expect(dialog?.querySelector<HTMLInputElement>('[aria-label="Saved session ID"]')?.value).toBe('saved-worker');
    expect(dialog?.querySelector<HTMLInputElement>('[aria-label="Local ID"]')?.value).toBe('worker');
    expect(dialog?.querySelector<HTMLTextAreaElement>('[aria-label="Task"]')?.value).toBe('');
    expect(dialog?.querySelector<HTMLInputElement>('[aria-label="Communication channels"]')?.value).toBe('parent');
    expect(dialog?.querySelector<HTMLInputElement>('[aria-label="Model"]')?.value).toBe('provider/model');
  });
});

describe('Panel tree identity menu', () => {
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

describe('Panel explicit hold', () => {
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
    expect(details.textContent).toContain('Not held');
  });

  it('shows the held settlement in the collapsed row and releases it from the inspector', async () => {
    const target = render();
    await tick();

    updateWorker(2, { state: 'idle', held: true, heldSettlement: 'idle' });
    await tick();

    const row = target.querySelector('[data-node="worker"]')!;
    expect(row.querySelector('[role="img"][aria-label="Result held"]')).not.toBeNull();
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

describe('Mobile Session pane', () => {
  function action(target: ParentNode, label: string): HTMLButtonElement {
    const button = target.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
    expect(button).not.toBeNull();
    return button!;
  }

  it('shows context and dollar cost without inspecting, and compares the model to the direct parent', async () => {
    sessionRegistry.sessions.root.model = { provider: 'provider', id: 'root-model', name: 'Root model' };
    sessionRegistry.handleEvent({
      type: 'subagent_event',
      sessionId: 'root',
      cursor: 2,
      sequence: 2,
      kind: 'node_updated',
      node: { ...node(['worker', 'scout']), thinkingLevel: 'low' },
    });
    const target = renderMobile();
    await tick();

    const worker = action(target, 'Inspect worker').closest('li')!;
    const scout = action(target, 'Inspect worker/scout').closest('li')!;
    for (const row of [worker, scout]) {
      expect(row.textContent).toContain('31%');
      expect(row.textContent).toContain('$0.04');
    }
    expect(worker.textContent).toContain('provider/review-model');
    expect(scout.textContent).not.toContain('review-model');
    expect(target.querySelector('[aria-label="Activity"]')).toBeNull();
  });

  it('shows the latest activity in a collapsed mobile row, including a failure', async () => {
    const target = renderMobile();
    await tick();

    const row = action(target, 'Inspect worker/scout').closest('li')!;
    expect(row.textContent).toContain('checking callback ownership');

    sessionRegistry.handleEvent({
      type: 'subagent_event',
      sessionId: 'root',
      cursor: 2,
      sequence: 2,
      kind: 'node_updated',
      node: { ...node(['worker', 'scout']), state: 'errored', lastError: 'Child rejected its initial task' },
    });
    await tick();

    expect(row.textContent).toContain('Child rejected its initial task');
    expect(row.textContent).not.toContain('checking callback ownership');
  });

  it('shows persona icons and names with state in the accessible description, not visible text', async () => {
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
    expect(descriptions.some((element) => element?.getAttribute('aria-label') === 'reviewer:worker, running')).toBe(true);
    expect(action(target, 'Inspect worker/scout').querySelector('[data-folder-icon="persona"]')).not.toBeNull();
    const examples = action(target, 'Inspect examples');
    expect(examples.textContent).toContain('examples');
    expect(examples.querySelector('[data-persona-icon]')).toBeNull();
    expect(target.querySelector('[aria-label="Subagents"]')?.textContent).not.toMatch(/\b(running|waiting|idle)\b/i);
  });

  it('toggles the inline inspector from the row and opens chat from its Open button', async () => {
    const target = renderMobile();
    await tick();

    const inspect = action(target, 'Inspect worker');
    const price = [...inspect.querySelectorAll<HTMLElement>('*')].find((element) =>
      [...element.childNodes].some((child) => child.nodeType === Node.TEXT_NODE && child.textContent?.trim() === '$0.04'),
    );
    expect(price).toBeDefined();
    price!.click();
    await tick();
    const activity = target.querySelector('[aria-label="Activity"]')!;
    expect(activity.textContent).toContain('checking callback ownership');
    const context = [...activity.querySelectorAll('dt')].find((label) => label.textContent === 'Context');
    expect(context?.nextElementSibling?.textContent?.trim()).toBe('31%');
    expect(action(activity, 'Expand usage breakdown')).not.toBeNull();
    expect(sessionRegistry.getSelectedSubagentPath('root')).toBeNull();
    expect(panelStore.open).toBe(true);

    inspect.click();
    await tick();
    expect(target.querySelector('[aria-label="Activity"]')).toBeNull();

    const chat = action(target, 'Open worker chat');
    expect(chat.textContent?.trim()).toBe('Open');
    chat.click();
    await tick();
    expect(sessionRegistry.getSelectedSubagentPath('root')).toEqual(['worker']);
    expect(panelStore.open).toBe(false);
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

    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'subagent_stop', path: ['worker'] })));
    expect(sessionRegistry.getSelectedSubagentPath('root')).toBeNull();
    expect(panelStore.open).toBe(true);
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

  it('shows the root session’s files and panels from a child chat', async () => {
    sessionRegistry.selectSubagentView('root', ['worker']);
    sessionRegistry.handleEvent({
      type: 'download_update',
      sessionId: 'root',
      cause: 'restored',
      downloads: [{ id: 'offer', filename: 'audit.md', sizeBytes: 1024, href: '/d/offer' }],
    });
    sessionRegistry.handleEvent({
      type: 'panel_update',
      sessionId: 'root',
      cards: [{ id: 'report', header: { title: 'Mobile audit' }, href: '/s/audit/' }],
    });
    const target = renderMobile();
    await tick();

    expect(target.querySelector('a[download][href="/d/offer"]')?.textContent).toContain('audit.md');
    expect(target.querySelector('a[href="/s/audit/"]')?.textContent).toContain('Mobile audit');
    expect(target.textContent).toContain(`From ${rootName}`);
    expect(action(target, 'Return to worker chat').getAttribute('aria-current')).toBe('page');
  });
});
