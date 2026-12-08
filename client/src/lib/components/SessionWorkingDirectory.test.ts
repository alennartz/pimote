// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import MobileSessionHeading from './MobileSessionHeading.svelte';
import StatusBar from './StatusBar.svelte';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';

let component: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  sessionRegistry.addSession('root', '/groups/folder-group', 'folder-group');
  sessionRegistry.switchTo('root');
  sessionRegistry.viewed!.sessionName = 'Fix login';
  sessionRegistry.viewed!.cwd = '/work/app/api';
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

describe.each(['desktop', 'mobile'] as const)('%s working-directory label', (surface) => {
  it('shows the working-directory basename separately from the session name', async () => {
    const target = await renderHeading(surface);
    expect(target.textContent).toContain('api');
    expect(target.textContent).toContain('Fix login');
    expect(target.textContent).not.toContain('folder-group');
    expect(target.querySelector('[title="/work/app/api"]')).not.toBeNull();

    sessionRegistry.viewed!.sessionName = 'Another task';
    await tick();
    expect(target.textContent).toContain('Another task');
    expect(target.textContent).toContain('api');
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
    expect(target.textContent).not.toContain('folder-group');
    expect(target.textContent).not.toContain('Working directory:');
  });
});
