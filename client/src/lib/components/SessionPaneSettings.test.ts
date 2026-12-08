// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import SessionPaneSettings from './SessionPaneSettings.svelte';
import StatusBar from './StatusBar.svelte';
import { availableComparison, history } from '$lib/change-history/fixtures.test-support.js';
import type { PimoteResponse } from '@pimote/shared';
import { sessionRegistry } from '$lib/stores/session-registry.svelte.js';
import { connection } from '$lib/stores/connection.svelte.js';
import { fileEditorStore } from '$lib/stores/file-editor.svelte.js';
import { serverCapabilities } from '$lib/stores/server-capabilities.svelte.js';
import { updateStore } from '$lib/stores/update.svelte.js';
import { voiceCallStore } from '$lib/stores/voice-call-store.js';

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
  connection.phase = 'ready';
  sessionRegistry.addSession('root', '/workspace/ada', 'ada');
  sessionRegistry.switchTo('root');
  sessionRegistry.sessions['root'].sessionId = 'root-session';
  sessionRegistry.sessions['root'].sessionFile = '/sessions/root-session.jsonl';
});

afterEach(async () => {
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
  connection.phase = 'idle';
  vi.restoreAllMocks();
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

async function renderPane(props: { details?: boolean; onExit?: () => void } = {}): Promise<HTMLElement> {
  const target = document.createElement('div');
  document.body.append(target);
  component = mount(SessionPaneSettings, { target, props: { onExit: () => {}, ...props } });
  await tick();
  return target;
}

describe('Git branch entry', () => {
  it('offers review for a confirmed detached checkout without inventing a branch name', async () => {
    sessionRegistry.updateMeta('root', { gitBranch: null, gitScope: 'detached', contextUsage: null, lifetimeCostUsd: 0 });
    const target = document.createElement('div');
    document.body.append(target);
    component = mount(StatusBar, { target });
    await tick();
    expect(target.querySelector('button[aria-label="Git branch info: Detached HEAD"]')).not.toBeNull();
    expect(sessionRegistry.viewed!.gitBranch).toBeNull();
  });

  it('reports that session stats need a connection', async () => {
    connection.status = 'disconnected';
    sessionRegistry.viewed!.gitBranch = 'main';
    const target = document.createElement('div');
    document.body.append(target);
    component = mount(StatusBar, { target });
    await tick();
    target.querySelector<HTMLButtonElement>('button[aria-label="Git branch info: main"]')!.click();
    await vi.waitFor(() => expect(document.body.textContent).toContain('Connect to view session changes'));
  });

  it('ignores an earlier branch response after switching to a child checkout', async () => {
    const oldList = Promise.withResolvers<PimoteResponse>();
    sessionRegistry.viewed!.gitBranch = 'main';
    const send = vi.spyOn(connection, 'send').mockImplementation((command): Promise<PimoteResponse> => {
      if (command.type === 'list_change_histories') {
        if (!command.childSessionId) {
          return oldList.promise;
        }
        return Promise.resolve({
          id: 'child-list',
          success: true,
          data: {
            histories: [{ id: 'child-history', kind: 'checkout', checkouts: [{ id: 'b', label: 'member' }] }],
            selection: { kind: 'available', historyId: 'child-history', repoIds: ['b'] },
          },
        });
      }
      if (command.type === 'get_change_history') {
        return Promise.resolve({ id: 'history', success: true, data: { history: history(command.historyId) } });
      }
      if (command.type === 'compare_change_history') {
        return Promise.resolve(availableComparison(command));
      }
      return Promise.resolve({ id: 'unexpected', success: false, error: 'Unexpected command' });
    });
    const target = document.createElement('div');
    document.body.append(target);
    component = mount(StatusBar, { target });
    await tick();
    target.querySelector<HTMLButtonElement>('button[aria-label="Git branch info: main"]')!.click();
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ type: 'list_change_histories', sessionId: 'root' }));
    openChildView();
    sessionRegistry.updateMeta('child-session', { gitBranch: 'worker-branch', gitScope: 'checkout', contextUsage: null, lifetimeCostUsd: 0 });
    await vi.waitFor(() => expect(document.body.querySelector('a[href="/change-history/root/child-history?repo=b"]')).not.toBeNull());
    oldList.resolve({ id: 'old-list', success: true, data: { histories: [{ id: 'root-old', kind: 'root', checkouts: [{ id: 'a', label: '.' }] }] } });
    await oldList.promise;
    await tick();
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'get_change_history', historyId: 'root-old' }));
    expect(document.body.querySelector('a[href="/change-history/root/child-history?repo=b"]')).not.toBeNull();
  });

  it('opens recorded session change stats with a review link', async () => {
    sessionRegistry.sessions.root.sessionId = 'root';
    sessionRegistry.viewed!.gitBranch = 'main';
    const recorded = history('root');
    let renames = 1;
    vi.spyOn(connection, 'send').mockImplementation(async (command) => {
      if (command.type === 'list_change_histories') {
        return { id: 'list', success: true, data: { histories: [{ id: 'root', kind: 'root', checkouts: recorded.scope }] } };
      }
      if (command.type === 'get_change_history') {
        return { id: 'history', success: true, data: { history: recorded } };
      }
      if (command.type === 'compare_change_history') {
        return {
          id: 'compare',
          success: true,
          data: {
            comparison: {
              from: command.from,
              to: command.to,
              repositories: command.repoIds.map((checkoutId) => ({
                kind: 'available',
                checkoutId,
                files: [],
                incomplete: false,
                summary: {
                  files: 2 + renames,
                  addedFiles: 1,
                  modifiedFiles: 1,
                  deletedFiles: 0,
                  renamedFiles: renames,
                  addedLines: 2,
                  removedLines: 1,
                  unknownLines: false,
                  unknownContents: false,
                },
              })),
            },
          },
        };
      }
      return { id: 'unexpected', success: false, error: 'Unexpected command' };
    });
    const target = document.createElement('div');
    document.body.append(target);
    component = mount(StatusBar, { target });
    await tick();

    const trigger = target.querySelector<HTMLButtonElement>('button[aria-label="Git branch info: main"]');
    expect(trigger).not.toBeNull();
    trigger!.click();
    await vi.waitFor(() => expect(document.body.textContent).toContain('Session change stats'));
    await vi.waitFor(() => expect(document.body.textContent).toContain('Renamed 1'));
    expect(document.body.querySelector<HTMLAnchorElement>('a[href="/change-history/root/root"]')).not.toBeNull();
    expect(connection.send).toHaveBeenCalledWith({ type: 'compare_change_history', sessionId: 'root', historyId: 'root', from: 10, to: 18, repoIds: ['a', 'b'] });
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'get_change_patch' }));
    trigger!.click();
    await vi.waitFor(() => expect(trigger?.getAttribute('aria-expanded')).toBe('false'));
    renames = 0;
    trigger!.click();
    await vi.waitFor(() => expect(document.body.textContent).toContain('Added 1'));
    expect(document.body.textContent).not.toContain('Renamed');
  });
});

describe('Session pane details', () => {
  it('shows and copies the exact working directory, session ID, and session file', async () => {
    sessionRegistry.viewed!.cwd = '/workspace/app/api';
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const pane = await renderPane({ details: true });

    try {
      for (const [label, value] of [
        ['Working directory', '/workspace/app/api'],
        ['Session ID', 'root-session'],
        ['Session file', '/sessions/root-session.jsonl'],
      ]) {
        expect(pane.textContent).toContain(label);
        expect(pane.textContent).toContain(value);
        pane.querySelector<HTMLButtonElement>(`button[aria-label="Copy ${label.toLowerCase()}"]`)!.click();
        expect(writeText).toHaveBeenLastCalledWith(value);
      }
    } finally {
      if (clipboard) {
        Object.defineProperty(navigator, 'clipboard', clipboard);
      } else {
        Reflect.deleteProperty(navigator, 'clipboard');
      }
    }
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
    const pane = await renderPane({ details: true });

    expect(pane.textContent).toContain('/workspace/child');
    expect(pane.textContent).not.toContain('/workspace/root');
    expect(pane.textContent).toContain('child-session');
    expect(pane.textContent).toContain('/sessions/child-session.jsonl');
    expect(pane.textContent).not.toContain('/sessions/root-session.jsonl');
    expect(pane.textContent).not.toContain('$1.23');
  });

  it('shows connection, runtime, git branch, and the advertised release', async () => {
    sessionRegistry.viewed!.isStreaming = true;
    sessionRegistry.viewed!.isCompacting = true;
    sessionRegistry.viewed!.gitBranch = 'main';
    const releaseUrl = 'https://example.com/releases/latest';
    vi.spyOn(updateStore, 'showMarker', 'get').mockReturnValue(true);
    vi.spyOn(updateStore, 'status', 'get').mockReturnValue({ currentVersion: '1.0.0', latestVersion: '1.1.0', releaseUrl });
    const pane = await renderPane({ details: true });

    for (const label of ['Connected', 'Streaming', 'Compacting…', 'main', 'Running 1.0.0', 'Available 1.1.0']) {
      expect(pane.textContent).toContain(label);
    }
    expect(pane.querySelector<HTMLAnchorElement>('a')?.href).toBe(releaseUrl);
  });

  it('exits before starting a voice call from a root session', async () => {
    vi.spyOn(serverCapabilities, 'voice', 'get').mockReturnValue(true);
    const onExit = vi.fn();
    let exitedBeforeStart = false;
    const call = vi.spyOn(voiceCallStore, 'startCall').mockImplementation(async () => {
      exitedBeforeStart = onExit.mock.calls.length > 0;
    });
    const pane = await renderPane({ details: true, onExit });

    pane.querySelector<HTMLButtonElement>('button[aria-label="Start voice call"]')!.click();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith('root-session'));
    expect(exitedBeforeStart).toBe(true);
  });

  it('hides voice and edits the viewed child’s folder, not its working directory', async () => {
    vi.spyOn(serverCapabilities, 'voice', 'get').mockReturnValue(true);
    const open = vi.spyOn(fileEditorStore, 'openFolderInstructions').mockResolvedValue();
    openChildView();
    sessionRegistry.viewedConversation!.folderPath = '/workspace/child-folder';
    sessionRegistry.viewedConversation!.cwd = '/workspace/child-runtime';
    const pane = await renderPane({ details: true });

    expect(pane.textContent).not.toContain('Voice call');
    [...pane.querySelectorAll('button')].find((button) => button.textContent?.includes('Edit AGENTS.md'))!.click();
    await vi.waitFor(() => expect(open).toHaveBeenCalledWith('/workspace/child-folder'));
  });
});

describe('Session pane run settings', () => {
  it('shows the viewed model, thinking level, and context usage in the compact settings', async () => {
    const session = sessionRegistry.viewed!;
    session.model = { provider: 'anthropic', id: 'opus', name: 'Claude Opus' };
    session.thinkingLevel = 'high';
    session.contextUsage = { percent: 42, contextWindow: 200_000 };
    session.lifetimeCostUsd = 1.23;
    const pane = await renderPane();

    for (const label of ['Run settings', 'Claude Opus', 'High', '42%', '84k / 200k']) {
      expect(pane.textContent).toContain(label);
    }
    expect(pane.querySelector('[role="progressbar"][aria-label="Context window usage"]')?.getAttribute('aria-valuenow')).toBe('42');
    expect(pane.textContent).not.toContain('$1.23');
  });

  it('shows the context window without implying that unknown usage is zero', async () => {
    sessionRegistry.viewed!.contextUsage = { percent: null, contextWindow: 200_000 };
    const pane = await renderPane();

    expect(pane.textContent).toContain('200k');
    expect(pane.textContent).not.toContain('0%');
    expect(pane.querySelector('[role="progressbar"]')).toBeNull();
  });
});
