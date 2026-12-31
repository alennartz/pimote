// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connection } from '#lib/stores/connection.svelte.js';
import { mount, tick, unmount } from 'svelte';
import MobileSessionHeading from './MobileSessionHeading.svelte';
import StatusBar from './StatusBar.svelte';
import { rotation } from '#lib/stores/rotation.svelte.js';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';

let component: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  sessionRegistry.addSession('root', '/groups/workspace-group', 'workspace-group');
  sessionRegistry.switchTo('root');
  sessionRegistry.viewed!.sessionName = 'Fix login';
  sessionRegistry.viewed!.cwd = '/work/app/api';
});

afterEach(async () => {
  if (component) {
    await unmount(component);
  }
  component = undefined;
  connection.remoteManagers = [];
  document.body.replaceChildren();
  sessionRegistry.clearSubagentRoot('root');
  sessionRegistry.sessions = {};
  sessionRegistry.viewedSessionId = null;
});

async function renderHeading(surface: 'desktop' | 'mobile'): Promise<HTMLElement> {
  const target = document.createElement('div');
  document.body.append(target);
  component = surface === 'desktop' ? mount(StatusBar, { target }) : mount(MobileSessionHeading, { target });
  await tick();
  return target;
}

function openChild(): void {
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
        cwd: '/other/stale-node',
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
        channels: [],
        waitingFor: [],
        hasSubgroup: false,
        held: false,
      },
    ],
  });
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
      cwd: '/work/child-dir',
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

it('shows the primary and task workspace before the desktop session name', async () => {
  const snapshot = rotation.snapshot;
  const path = '/managed/task-id';
  try {
    sessionRegistry.setSessionWorkspace('root', path);
    sessionRegistry.viewed!.cwd = path;
    rotation.snapshot = { ...snapshot, tasks: [{ id: 'task-id', name: 'Login flow', path, primary: '/repos/shop' }] };
    const target = await renderHeading('desktop');
    expect(target.textContent).toMatch(/shop\s*\/\s*Task:\s*Login flow\s*\/\s*Fix login/);
    expect(target.textContent).not.toContain('task-id');
  } finally {
    rotation.snapshot = snapshot;
  }
});

it('renames the desktop session inline on Enter and discards edits on Escape', async () => {
  const send = vi.spyOn(connection, 'send').mockResolvedValue({ id: 'rename', success: true });
  const target = await renderHeading('desktop');
  try {
    for (const key of ['Escape', 'Enter']) {
      target.querySelector<HTMLButtonElement>('[title="Rename conversation: Fix login"]')!.click();
      await tick();
      const input = target.querySelector<HTMLInputElement>('input[aria-label="Conversation name"]')!;
      expect(document.activeElement).toBe(input);
      input.value = '  Update login  ';
      input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      await tick();
      expect(target.querySelector('input[aria-label="Conversation name"]')).toBeNull();
      if (key === 'Escape') {
        expect(send).not.toHaveBeenCalled();
      }
    }
    expect(send).toHaveBeenCalledWith({ type: 'rename_session', sessionId: 'root', workspacePath: '/groups/workspace-group', name: 'Update login' });
  } finally {
    send.mockRestore();
  }
});

describe.each(['desktop', 'mobile'] as const)('%s working-directory label', (surface) => {
  it('identifies a shared Manager by origin even when the root has a custom basename', async () => {
    const managerRoot = '/.pimote/office/assistant';
    sessionRegistry.setSessionWorkspace('root', managerRoot);
    sessionRegistry.viewed!.cwd = managerRoot;
    const target = await renderHeading(surface);
    connection.remoteManagers = [{ id: 'office', name: 'Office', managerRoot }];
    await tick();
    expect(target.textContent).toContain('Manager on Office');
    expect(target.textContent).toContain('Fix login');
  });

  it('identifies the harness independently of model and workspace availability', async () => {
    const session = sessionRegistry.viewed!;
    session.cwd = null;
    session.features = [];
    session.harnessLabel = 'Registered Tool';
    const target = await renderHeading(surface);
    expect(target.textContent).toContain('Registered Tool');
    expect(target.textContent).toContain('Fix login');
  });

  it('shows the working-directory basename separately from the session name', async () => {
    const target = await renderHeading(surface);
    expect(target.textContent).toContain('api');
    expect(target.textContent).toContain('Fix login');
    expect(target.textContent).not.toContain('workspace-group');
    expect(target.querySelector('[title="/work/app/api"]')).not.toBeNull();

    sessionRegistry.viewed!.sessionName = 'Another task';
    await tick();
    expect(target.textContent).toContain('Another task');
    expect(target.textContent).toContain('api');
  });

  it('identifies a task by its workspace name while keeping its checkout path available', async () => {
    const path = '/managed/7e00f605-32d6-4761-87ce-76a379e232a7';
    sessionRegistry.setSessionWorkspace('root', path);
    sessionRegistry.viewed!.cwd = path;
    sessionRegistry.bindSessionWorkspace('root', {
      path,
      name: 'Search filters',
      nature: 'code',
      shortcutCount: 0,
      favorite: false,
      archived: false,
      tags: [],
      missing: false,
      activeSessionCount: 1,
      externalProcessCount: 0,
    });
    const target = await renderHeading(surface);
    expect(target.textContent).toContain('Search filters');
    expect(target.textContent).toContain('Fix login');
    expect(target.querySelector(`[title="${path}"]`)).not.toBeNull();
    expect(sessionRegistry.viewed!.workspaceName).toBe('Search filters');

    if (surface === 'desktop') {
      sessionRegistry.viewed!.cwd = null;
      await tick();
      expect(target.textContent).toContain('Search filters');
      expect(target.querySelector(`[title="${path}"]`)).not.toBeNull();
    }
  });

  it('shows the viewed child working directory instead of the parent directory', async () => {
    openChild();
    const target = await renderHeading(surface);
    expect(target.textContent).toContain('worker');
    expect(target.textContent).toContain('child-dir');
    expect(target.querySelector('[title="/work/child-dir"]')).not.toBeNull();
    expect(target.querySelector('[title="/work/app/api"]')).toBeNull();
    expect(target.textContent).not.toContain('stale-node');
  });

  it('does not guess a directory from the session grouping', async () => {
    sessionRegistry.viewed!.cwd = null;
    const target = await renderHeading(surface);
    expect(target.textContent).toContain('Fix login');
    expect(target.textContent).not.toContain('workspace-group');
    expect(target.textContent).not.toContain('Working directory:');
  });
});
