// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connection } from '#lib/stores/connection.svelte.js';
import { mount, tick, unmount } from 'svelte';
import MobileConversationHeading from './MobileConversationHeading.svelte';
import StatusBar from './StatusBar.svelte';
import { rotation } from '#lib/stores/rotation.svelte.js';
import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';

let component: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  conversationRegistry.addConversation('root', '/groups/workspace-group', 'workspace-group');
  conversationRegistry.switchTo('root');
  conversationRegistry.viewed!.conversationName = 'Fix login';
  conversationRegistry.viewed!.cwd = '/work/app/api';
});

afterEach(async () => {
  if (component) {
    await unmount(component);
  }
  component = undefined;
  connection.remoteManagers = [];
  document.body.replaceChildren();
  conversationRegistry.clearSubagentRoot('root');
  conversationRegistry.conversations = {};
  conversationRegistry.viewedConversationId = null;
});

async function renderHeading(surface: 'desktop' | 'mobile'): Promise<HTMLElement> {
  const target = document.createElement('div');
  document.body.append(target);
  component = surface === 'desktop' ? mount(StatusBar, { target }) : mount(MobileConversationHeading, { target });
  await tick();
  return target;
}

function openChild(): void {
  conversationRegistry.handleEvent({
    type: 'subagent_snapshot',
    conversationId: 'root',
    sequence: 1,
    ready: true,
    nodes: [
      {
        path: ['worker'],
        conversationId: 'child-conversation',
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
  conversationRegistry.handleEvent({
    type: 'subagent_view_snapshot',
    conversationId: 'root',
    childConversationId: 'child-conversation',
    path: ['worker'],
    incarnation: 'inc-1',
    viewCursor: 1,
    state: {
      conversationId: 'child-conversation',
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
  conversationRegistry.selectSubagentView('root', ['worker']);
}

it('shows the primary and task workspace before the desktop conversation name', async () => {
  const snapshot = rotation.snapshot;
  const path = '/managed/task-id';
  try {
    conversationRegistry.setConversationWorkspace('root', path);
    conversationRegistry.viewed!.cwd = path;
    rotation.snapshot = { ...snapshot, tasks: [{ id: 'task-id', name: 'Login flow', path, primary: '/repos/shop' }] };
    const target = await renderHeading('desktop');
    expect(target.textContent).toMatch(/shop\s*\/\s*Task:\s*Login flow\s*\/\s*Fix login/);
    expect(target.textContent).not.toContain('task-id');
  } finally {
    rotation.snapshot = snapshot;
  }
});

it('renames the desktop conversation inline on Enter and discards edits on Escape', async () => {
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
    expect(send).toHaveBeenCalledWith({ type: 'rename_conversation', conversationId: 'root', workspacePath: '/groups/workspace-group', name: 'Update login' });
  } finally {
    send.mockRestore();
  }
});

describe.each(['desktop', 'mobile'] as const)('%s working-directory label', (surface) => {
  it('identifies a shared Manager by origin even when the root has a custom basename', async () => {
    const managerRoot = '/.pimote/office/assistant';
    conversationRegistry.setConversationWorkspace('root', managerRoot);
    conversationRegistry.viewed!.cwd = managerRoot;
    const target = await renderHeading(surface);
    connection.remoteManagers = [{ id: 'office', name: 'Office', managerRoot }];
    await tick();
    expect(target.textContent).toContain('Manager on Office');
    expect(target.textContent).toContain('Fix login');
  });

  it('identifies the harness independently of model and workspace availability', async () => {
    const conversation = conversationRegistry.viewed!;
    conversation.cwd = null;
    conversation.features = [];
    conversation.harnessLabel = 'Registered Tool';
    const target = await renderHeading(surface);
    expect(target.textContent).toContain('Registered Tool');
    expect(target.textContent).toContain('Fix login');
  });

  it('shows the working-directory basename separately from the conversation name', async () => {
    const target = await renderHeading(surface);
    expect(target.textContent).toContain('api');
    expect(target.textContent).toContain('Fix login');
    expect(target.textContent).not.toContain('workspace-group');
    expect(target.querySelector('[title="/work/app/api"]')).not.toBeNull();

    conversationRegistry.viewed!.conversationName = 'Another task';
    await tick();
    expect(target.textContent).toContain('Another task');
    expect(target.textContent).toContain('api');
  });

  it('identifies a task by its workspace name while keeping its checkout path available', async () => {
    const path = '/managed/7e00f605-32d6-4761-87ce-76a379e232a7';
    conversationRegistry.setConversationWorkspace('root', path);
    conversationRegistry.viewed!.cwd = path;
    conversationRegistry.bindConversationWorkspace('root', {
      path,
      name: 'Search filters',
      nature: 'code',
      shortcutCount: 0,
      favorite: false,
      archived: false,
      tags: [],
      missing: false,
      activeConversationCount: 1,
      externalProcessCount: 0,
    });
    const target = await renderHeading(surface);
    expect(target.textContent).toContain('Search filters');
    expect(target.textContent).toContain('Fix login');
    expect(target.querySelector(`[title="${path}"]`)).not.toBeNull();
    expect(conversationRegistry.viewed!.workspaceName).toBe('Search filters');

    if (surface === 'desktop') {
      conversationRegistry.viewed!.cwd = null;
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

  it('does not guess a directory from the conversation grouping', async () => {
    conversationRegistry.viewed!.cwd = null;
    const target = await renderHeading(surface);
    expect(target.textContent).toContain('Fix login');
    expect(target.textContent).not.toContain('workspace-group');
    expect(target.textContent).not.toContain('Working directory:');
  });
});
