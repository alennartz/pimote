// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { WorkspaceInfo } from '@pimote/shared';
import { connection } from '#lib/stores/connection.svelte.js';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
import { drainBodyScrollLockCleanup } from '../../test/bits-ui-cleanup.js';
import GlobalLauncher from './GlobalLauncher.svelte';

Element.prototype.scrollIntoView ??= () => {};
const primary: WorkspaceInfo = {
  path: '/repos/Pimote',
  name: 'Pimote',
  nature: 'code',
  taskCount: 1,
  tags: [],
  favorite: false,
  missing: false,
  archived: false,
  shortcutCount: 0,
  activeSessionCount: 0,
  externalProcessCount: 0,
};
const task = { id: 'base', name: 'Offline drafts', primary: primary.path, path: '/tasks/base' };
const checkout = { name: primary.name, mode: 'worktree', source: primary.path };
const workspace = { ...task, checkouts: [checkout], createdAt: 1, state: 'active' };
const session = { sessionId: 'existing', name: 'Investigate cache', workspacePath: task.path, workspaceName: task.name, modified: 1, archived: false, firstMessage: '' };

vi.mock('#lib/stores/rotation.svelte.js', () => ({
  rotation: {
    get snapshot() {
      return { rows: [{ sessionId: session.sessionId, workspacePath: task.path, task }], tasks: [task] };
    },
  },
}));

let component: ReturnType<typeof mount>;

afterEach(async () => {
  await unmount(component);
  for (const id of Object.keys(sessionRegistry.sessions)) {
    sessionRegistry.removeSession(id);
    connection.removeSubscribedSession(id);
  }
  connection.status = 'disconnected';
  document.body.replaceChildren();
  vi.restoreAllMocks();
  await drainBodyScrollLockCleanup();
});

async function launch() {
  const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => {
    const ack = { id: 'ack', success: true };
    if (command.type === 'search_launcher') {
      return { ...ack, data: { workspaces: [primary], tasks: [task], sessions: [session] } };
    }
    if (command.type === 'open_session') {
      return { ...ack, data: { sessionId: 'started', workspacePath: command.workspacePath } };
    }
    if (command.type === 'task_workspace') {
      if (command.request.op === 'list') {
        return { ...ack, data: { tasks: [{ ...workspace, sessions: [] }] } };
      }
      if (command.request.op === 'choices') {
        const choice = { name: primary.name, source: primary.path, defaultBranch: 'main', inherited: 'main', persona: false, branches: ['main', 'feature'], sharing: [] };
        return { ...ack, data: { choices: [choice] } };
      }
      if (command.request.op === 'create') {
        return { ...ack, data: { task: { ...workspace, name: command.request.name, id: 'created', path: '/tasks/created' } } };
      }
    }
    return { ...ack, data: {} };
  });
  connection.status = 'connected';
  component = mount(GlobalLauncher, { target: document.body, props: { debounceMs: 0 } });
  await tick();
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(option(primary.path)).toBeDefined());
  return send;
}

function option(label: string) {
  return [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent?.includes(label));
}

function button(label: string) {
  return [...document.querySelectorAll('button')].find((item) => (item.getAttribute('aria-label') ?? item.textContent)?.trim().startsWith(label));
}

describe('creating a session from the launcher', () => {
  it('filters task workspaces, not sessions, and starts directly in the selected task checkout', async () => {
    const send = await launch();
    expect(option(session.name)).toBeDefined();
    expect(option('Pimote · Task')).toBeUndefined();
    const toggle = button('Include task workspaces');
    expect(toggle?.getAttribute('aria-checked')).toBe('false');
    toggle!.click();
    await tick();
    expect(option(session.name)).toBeDefined();
    const checkoutOption = option('Pimote · Task');
    expect(checkoutOption?.textContent).toContain(task.name);
    checkoutOption!.click();
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ type: 'open_session', workspacePath: task.path }));
  });

  it('opens the focused New… picker and goes straight from a primary search hit to task setup or a primary session', async () => {
    const send = await launch();
    expect(option('New in a primary workspace')).toBeDefined();
    option('New in a primary workspace')!.click();
    await vi.waitFor(() => expect(option(session.name)).toBeUndefined());
    expect(option('Open Settings')).toBeUndefined();
    expect(button('Include task workspaces')?.getAttribute('aria-checked')).toBe('false');
    option(primary.path)!.click();
    await vi.waitFor(() => expect(button('Choose branch')).toBeDefined());
    expect(button('Start from: Default branches')).toBeDefined();
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'open_session' }));
    button('New session in primary workspace')!.click();
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ type: 'open_session', workspacePath: primary.path }));
  });

  it('offers current-workspace commands and stacks on the right task, starting in the newly created checkout', async () => {
    sessionRegistry.addSession(session.sessionId, task.path, task.name);
    sessionRegistry.switchTo(session.sessionId);
    const send = await launch();
    expect(option('New session in Offline drafts')).toBeDefined();
    expect(option('New task in Pimote')).toBeDefined();
    option('Stack task on Offline drafts')!.click();
    await vi.waitFor(() => expect(button('Start from: Stack on Offline drafts')).toBeDefined());
    const name = [...document.querySelectorAll('label')].find((label) => label.textContent === 'Task name')?.control;
    if (!(name instanceof HTMLInputElement)) {
      throw new Error('Missing task name input');
    }
    name.value = 'Export presets';
    name.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    button('Create & start session')!.click();
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ type: 'open_session', workspacePath: '/tasks/created' }));
    expect(send).toHaveBeenCalledWith({
      type: 'task_workspace',
      request: { op: 'create', primary: primary.path, basedOn: task.id, name: 'Export presets', overrides: [] },
    });
  });
});
