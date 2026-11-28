// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import MobileUsageChip from './MobileUsageChip.svelte';
import { sessionRegistry } from '$lib/stores/session-registry.svelte.js';

let component: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  sessionRegistry.addSession('root', '/workspace', 'workspace');
  sessionRegistry.switchTo('root');
});

afterEach(async () => {
  if (component) {
    await unmount(component);
  }
  component = undefined;
  document.body.replaceChildren();
  sessionRegistry.clearSubagentRoot('root');
  sessionRegistry.sessions = {};
  sessionRegistry.viewedSessionId = null;
});

async function renderChip(): Promise<HTMLElement> {
  const target = document.createElement('div');
  document.body.append(target);
  component = mount(MobileUsageChip, { target });
  await tick();
  return target;
}

function openChild(): void {
  sessionRegistry.handleEvent({
    type: 'subagent_view_snapshot',
    sessionId: 'root',
    childSessionId: 'child-session',
    path: ['worker'],
    incarnation: 'inc-1',
    viewCursor: 1,
    state: {
      sessionId: 'child-session',
      sessionFile: undefined,
      model: null,
      thinkingLevel: 'off',
      availableThinkingLevels: [],
      isStreaming: false,
      isCompacting: false,
      autoCompactionEnabled: true,
      messageCount: 0,
    },
    messages: [],
  });
  sessionRegistry.selectSubagentView('root', ['worker']);
}

function addChildUsage(): void {
  sessionRegistry.handleEvent({
    type: 'subagent_snapshot',
    sessionId: 'root',
    sequence: 1,
    ready: true,
    nodes: [
      {
        path: ['worker'],
        sessionId: 'child-session',
        incarnation: 'inc-1',
        state: 'running',
        contextFill: 27,
        usage: {
          input: 120,
          output: 30,
          cacheRead: 50,
          cacheWrite: 0,
          cost: 0.25,
          costBreakdown: { input: 0.12, output: 0.08, cacheRead: 0.05, cacheWrite: 0 },
          turns: 1,
        },
        channels: [],
        waitingFor: [],
        hasSubgroup: false,
        held: false,
      },
    ],
  });
}

async function openChip(target: HTMLElement): Promise<void> {
  const button = target.querySelector<HTMLButtonElement>('button');
  if (!button) {
    throw new Error('Usage button not found');
  }
  button.click();
  await tick();
  await tick();
}

describe('mobile usage chip', () => {
  it('shows session context and cost in one button that opens the breakdown', async () => {
    const session = sessionRegistry.viewed!;
    session.contextUsage = { percent: 42.3, contextWindow: 200_000 };
    session.lifetimeCostUsd = 1.23;
    session.usageBreakdown = {
      tokens: { input: 100, output: 20, cacheRead: 50, cacheWrite: 0, total: 170 },
      cost: { input: 1, output: 0.2, cacheRead: 0.03, cacheWrite: 0 },
    };
    const target = await renderChip();
    const button = target.querySelector<HTMLButtonElement>('button')!;
    expect(button.textContent).toContain('42%');
    expect(button.textContent).toContain('$1.23');
    expect(button.getAttribute('aria-label')).toContain('context 42%');
    expect(button.getAttribute('aria-label')).toContain('cost $1.23');

    await openChip(target);
    let dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog?.textContent).toContain('Session cost');
    expect(dialog?.textContent).toContain('100 tok');
    expect(dialog?.textContent).toContain('$1.23');
    expect(button.getAttribute('aria-expanded')).toBe('true');

    dialog?.querySelector<HTMLButtonElement>('button[aria-label="Close cost breakdown"]')?.click();
    await tick();
    await openChip(target);
    dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog?.textContent).toContain('Session cost');

    session.lifetimeCostUsd = 2.5;
    session.contextUsage = { percent: 73, contextWindow: 200_000 };
    await tick();
    expect(button.textContent).toContain('73%');
    expect(button.textContent).toContain('$2.50');
    expect(dialog?.textContent).toContain('$2.50');
  });

  it('uses the selected child usage and does not keep the root popover open', async () => {
    const root = sessionRegistry.viewed!;
    root.contextUsage = { percent: 99, contextWindow: 200_000 };
    root.lifetimeCostUsd = 12;
    const target = await renderChip();
    await openChip(target);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    addChildUsage();
    openChild();
    await tick();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    const button = target.querySelector<HTMLButtonElement>('button')!;
    expect(button.textContent).toContain('27%');
    expect(button.textContent).toContain('$0.25');
    expect(button.textContent).not.toContain('99%');
    expect(button.textContent).not.toContain('$12.00');

    await openChip(target);
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog?.textContent).toContain('Child cost');
    expect(dialog?.textContent).toContain('120 tok');
    expect(dialog?.textContent).toContain('$0.25');
  });

  it('uses child session data when node usage is unavailable, without borrowing root context', async () => {
    const root = sessionRegistry.viewed!;
    root.contextUsage = { percent: 88, contextWindow: 200_000 };
    root.lifetimeCostUsd = 9;
    openChild();
    const child = sessionRegistry.viewedConversation!;
    child.lifetimeCostUsd = 0.03;
    const target = await renderChip();
    const button = target.querySelector<HTMLButtonElement>('button')!;
    expect(button.textContent).toContain('3.00¢');
    expect(button.textContent).not.toContain('88%');
    expect(button.textContent).not.toContain('$9.00');

    button.click();
    await tick();
    await tick();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Detailed usage breakdown unavailable.');
  });

  it('shows zero cost and opens the available usage details', async () => {
    sessionRegistry.viewed!.contextUsage = { percent: 0, contextWindow: 200_000 };
    const target = await renderChip();
    const button = target.querySelector<HTMLButtonElement>('button')!;
    expect(button.textContent).toContain('0%');
    expect(button.textContent).toContain('0.00¢');

    await openChip(target);
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Detailed usage breakdown unavailable.');
  });
});
