// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import { drainBodyScrollLockCleanup } from '../../test/bits-ui-cleanup.js';
import SessionDetailsDialog from './SessionDetailsDialog.svelte';
import { sessionRegistry } from '$lib/stores/session-registry.svelte.js';
import { connection } from '$lib/stores/connection.svelte.js';

class TestResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver ??= TestResizeObserver as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView ??= () => {};

let component: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  connection.ready = true;
  connection.status = 'connected';
  sessionRegistry.addSession('root', '/workspace/ada', 'ada');
  sessionRegistry.switchTo('root');
  sessionRegistry.sessions['root'].sessionId = 'root-session';
  sessionRegistry.sessions['root'].sessionFile = '/sessions/root-session.jsonl';
});

afterEach(async () => {
  // Close the sheet before unmounting: an open bits-ui dialog leaves a scroll-lock
  // timer that writes to the document after the test environment tears down.
  document.querySelector<HTMLButtonElement>('button[title="Close session details"]')?.click();
  await tick();
  if (component) {
    await unmount(component);
  }
  component = undefined;
  document.body.replaceChildren();
  sessionRegistry.clearSubagentRoot('root');
  sessionRegistry.removeSession('root');
  sessionRegistry.viewedSessionId = null;
  connection.ready = false;
  connection.status = 'disconnected';
  await drainBodyScrollLockCleanup();
});

function openChildView(): void {
  sessionRegistry.handleEvent({
    type: 'subagent_view_snapshot',
    sessionId: 'root',
    childSessionId: 'child-session',
    path: ['worker'],
    incarnation: 'inc-1',
    viewCursor: 1,
    state: {
      model: null,
      thinkingLevel: 'off',
      availableThinkingLevels: [],
      isStreaming: false,
      isCompacting: false,
      sessionFile: '/sessions/child-session.jsonl',
      sessionId: 'child-session',
      autoCompactionEnabled: true,
      messageCount: 0,
    },
    messages: [],
  });
  sessionRegistry.selectSubagentView('root', ['worker']);
}

async function renderDetails(): Promise<HTMLElement> {
  const target = document.createElement('div');
  document.body.append(target);
  component = mount(SessionDetailsDialog, { target });
  await tick();
  target.querySelector<HTMLButtonElement>('button[title="Session details"]')!.click();
  await tick();
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
  if (!dialog) {
    throw new Error('session details dialog not open');
  }
  return dialog;
}

describe('Session details identity rows', () => {
  it('shows the full working directory and offers to copy it', async () => {
    sessionRegistry.viewed!.cwd = '/workspace/app/api';
    const dialog = await renderDetails();

    expect(dialog.textContent).toContain('Working directory');
    expect(dialog.textContent).toContain('/workspace/app/api');
    expect(dialog.querySelector('button[title="Copy working directory"]')).not.toBeNull();
  });

  it('shows the viewed child session id and file without a cost row', async () => {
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
          usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, cost: 1.23, turns: 1 },
          channels: [],
          waitingFor: [],
          hasSubgroup: false,
          held: false,
        },
      ],
    });
    sessionRegistry.viewed!.cwd = '/workspace/root';
    openChildView();
    sessionRegistry.viewedConversation!.cwd = '/workspace/child';
    const dialog = await renderDetails();

    expect(dialog.textContent).toContain('/workspace/child');
    expect(dialog.textContent).not.toContain('/workspace/root');
    expect(dialog.textContent).toContain('child-session');
    expect(dialog.textContent).toContain('/sessions/child-session.jsonl');
    expect(dialog.textContent).not.toContain('/sessions/root-session.jsonl');
    expect(dialog.textContent).not.toContain('Cost');
    expect(dialog.textContent).not.toContain('$1.23');
  });

  it('shows the root session id, file, and context without a cost row', async () => {
    sessionRegistry.sessions['root'].lifetimeCostUsd = 1.23;
    sessionRegistry.sessions['root'].contextUsage = { percent: 42, contextWindow: 200_000 };
    const dialog = await renderDetails();

    expect(dialog.textContent).toContain('root-session');
    expect(dialog.textContent).toContain('/sessions/root-session.jsonl');
    expect(dialog.textContent).toContain('42.0%/200k');
    expect(dialog.textContent).not.toContain('Cost');
    expect(dialog.textContent).not.toContain('$1.23');
  });
});
