// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { PimoteResponse, WorkspaceInfo } from '@pimote/shared';
import { homeNavigation } from '#lib/home/navigation.svelte.js';
import { connection } from '#lib/stores/connection.svelte.js';
import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
import { archivedSnapshot } from '../../test/workspace-fixtures.js';
import { drainBodyScrollLockCleanup } from '../../test/bits-ui-cleanup.js';
import { launchWorkspace, openRotationLauncher } from '#lib/launcher/rotation-launcher.js';
import GlobalLauncher from './GlobalLauncher.svelte';
import InputBar from './InputBar.svelte';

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
  activeConversationCount: 0,
  externalProcessCount: 0,
};
const task = { id: 'base', name: 'Offline drafts', primary: primary.path, path: '/tasks/base' };
const checkout = { name: primary.name, mode: 'worktree', source: primary.path };
const workspace = { ...task, checkouts: [checkout], createdAt: 1, state: 'active' };
const conversation = { conversationId: 'existing', name: 'Investigate cache', workspacePath: task.path, workspaceName: task.name, modified: 1, archived: false, firstMessage: '' };

vi.mock('#lib/stores/rotation.svelte.js', () => ({
  rotation: {
    readyRows: [],
    get snapshot() {
      return { rows: [{ conversationId: conversation.conversationId, workspacePath: task.path, task, phase: 'blocked', since: 1 }], tasks: [task], archives: [] };
    },
  },
}));

let component: ReturnType<typeof mount>;

afterEach(async () => {
  await unmount(component);
  for (const id of Object.keys(conversationRegistry.conversations)) {
    conversationRegistry.removeConversation(id);
    connection.removeSubscribedConversation(id);
  }
  connection.status = 'disconnected';
  homeNavigation.target = undefined;
  document.body.replaceChildren();
  vi.restoreAllMocks();
  await drainBodyScrollLockCleanup();
});

async function launch(
  options: {
    workspaces?: Array<WorkspaceInfo>;
    workspaceOrder?: Array<string>;
    error?: string;
    archived?: boolean;
    taskArchived?: boolean;
    opening?: Promise<PimoteResponse>;
  } = {},
) {
  const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => {
    const ack = { id: 'ack', success: true };
    if (command.type === 'search_launcher') {
      const conversations =
        (options.archived || options.taskArchived) && !command.includeArchived ? [] : [{ ...conversation, archived: !!options.archived, taskArchived: options.taskArchived }];
      const archivedTasks = command.includeArchived ? [{ id: 'retired', name: 'Cache cleanup', primary: primary.path }] : [];
      return {
        ...ack,
        data: {
          workspaceOrder: options.workspaceOrder,
          workspaces: options.workspaces ?? [primary],
          tasks: [{ ...task, unarchivedConversationCount: 2 }],
          conversations,
          archivedTasks,
        },
      };
    }
    if (command.type === 'open_conversation') {
      if (command.archived) {
        conversationRegistry.handleEvent(archivedSnapshot(conversation.conversationId));
        return { ...ack, data: { conversationId: conversation.conversationId, workspacePath: task.path, archived: true } };
      }
      if (options.opening) {
        return options.opening;
      }
      if (options.error) {
        return { ...ack, success: false, error: options.error };
      }
      return { ...ack, data: { conversationId: command.conversationId ?? 'started', workspacePath: command.workspacePath } };
    }
    if (command.type === 'task_workspace') {
      if (command.request.op === 'archive') {
        return { ...ack, data: { skipped: [] } };
      }
      if (command.request.op === 'list') {
        return { ...ack, data: { tasks: [{ ...workspace, conversations: [] }] } };
      }
      if (command.request.op === 'choices') {
        const choice = { name: primary.name, source: primary.path, defaultBranch: 'main', inherited: 'main', agent: false, branches: ['main', 'feature'], sharing: [] };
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

async function key(key: string) {
  const target = document.activeElement ?? document.body;
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  await tick();
}

async function query(value: string) {
  const input = document.querySelector<HTMLInputElement>('[role="combobox"]')!;
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await tick();
  await vi.waitFor(() => expect(document.querySelector('[aria-busy="true"]')).toBeNull());
}

function selected() {
  return document.querySelector('[role="option"][aria-selected="true"]')?.textContent;
}

describe('creating a conversation from the launcher', () => {
  it('preselects the suggested task, steps into its primary and resumes the same order after clearing a search', async () => {
    conversationRegistry.addConversation(conversation.conversationId, task.path, task.name);
    conversationRegistry.switchTo(conversation.conversationId);
    const send = await launch({ workspaceOrder: [task.path, primary.path] });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'search_launcher', context: [expect.objectContaining({ workspacePath: task.path, phase: 'current' })] }));
    expect(selected()).toContain(task.name);
    expect(selected()).not.toContain('Current');
    await key('ArrowDown');
    expect(selected()).toContain(primary.path);
    await key('ArrowRight');
    expect(document.activeElement?.textContent).toContain('New task…');
    await key('ArrowLeft');
    expect(selected()).toContain(primary.path);
    await query('pimote');
    await query('');
    expect(selected()).toContain(task.name);
    await key('Enter');
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ type: 'open_conversation', workspacePath: task.path }));
  });

  it('lists every workspace before conversations on opening and jumps to conversations with @', async () => {
    const extra = Array.from({ length: 8 }, (_, i) => ({ ...primary, name: 'extra-' + i, path: '/extra/' + i }));
    await launch({ workspaces: [primary, ...extra] });
    const options = [...document.querySelectorAll('[role="option"]')];
    const destinations = [option(primary.path), ...extra.map((row) => option(row.path)), option(task.name)];
    expect(options.slice(0, destinations.length + 1)).toEqual([...destinations, option(conversation.name)]);
    expect(option(task.name)?.textContent).not.toContain('2 conversations');
    button('@ conversations')!.click();
    await vi.waitFor(() => expect(selected()).toContain(conversation.name));
    expect(option(primary.path)).toBeUndefined();
    button('# workspaces')!.click();
    await vi.waitFor(() => expect(option(extra.at(-1)!.path)).toBeDefined());
    expect(option(conversation.name)).toBeUndefined();
  });

  it('starts directly in the primary, even when it supports isolated tasks', async () => {
    const send = await launch();
    await query('pimote');
    expect(document.activeElement).toBe(document.querySelector('[role="combobox"]'));
    expect(selected()).toContain(primary.path);
    await key('Enter');
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ type: 'open_conversation', workspacePath: primary.path }));
  });

  it('keeps an incidental parent directory match after the named primary and its task', async () => {
    const api = { ...primary, name: 'API', path: '/tmp/pimote-demo/Api' };
    await launch({ workspaces: [primary, api], workspaceOrder: [primary.path, task.path, api.path] });
    await query('PiMoTe');
    expect(selected()).toContain(primary.path);
    await key('ArrowDown');
    expect(selected()).toContain(task.name);
    await key('ArrowDown');
    expect(selected()).toContain(api.path);
    await key('ArrowDown');
    expect(selected()).toContain(conversation.name);
  });

  it('steps through task actions and back to the exact workspace in the same search', async () => {
    const send = await launch();
    await query('# pimote');
    expect(selected()).toContain(primary.path);
    await key('ArrowDown');
    expect(selected()).toContain('Pimote · Task');
    await key('ArrowRight');
    expect(document.activeElement?.textContent).toContain('Stack task…');
    await key('ArrowDown');
    expect(document.activeElement?.textContent).toContain('Archive task…');
    await key('ArrowLeft');
    expect(selected()).toContain(task.name);
    expect((document.activeElement as HTMLInputElement).value).toBe('# pimote');
    button('Actions for Offline drafts')!.click();
    await tick();
    await key('Escape');
    expect(selected()).toContain(task.name);
    expect((document.activeElement as HTMLInputElement).value).toBe('# pimote');
    await key('Enter');
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ type: 'open_conversation', workspacePath: task.path }));
  });

  it('shows task conversations without a toggle and resumes the conversation after the task result', async () => {
    const send = await launch();
    await query('pimote');
    await key('ArrowDown');
    expect(selected()).toContain(task.name);
    await key('ArrowDown');
    expect(selected()).toContain(conversation.name);
    await key('Enter');
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ type: 'open_conversation', workspacePath: task.path, conversationId: conversation.conversationId }));
  });

  it('opens task setup by keyboard and restores the action and query when backing out', async () => {
    await launch();
    await query('pimote');
    await key('ArrowRight');
    expect(document.activeElement?.textContent).toContain('New task…');
    await key('Enter');
    await vi.waitFor(() => expect(button('Start from: Default branches')).toBeDefined());
    await key('Escape');
    await vi.waitFor(() => expect(document.activeElement?.textContent).toContain('New task…'));
    await key('Escape');
    await vi.waitFor(() => expect((document.activeElement as HTMLInputElement).value).toBe('pimote'));
    expect(selected()).toContain(primary.path);
  });

  it('archives the selected task without opening a conversation', async () => {
    const send = await launch();
    button('Actions for Offline drafts')!.click();
    await tick();
    button('Archive task…')!.click();
    const confirm = () => [...document.querySelectorAll('button')].find((item) => item.textContent?.trim() === 'Archive task');
    await vi.waitFor(() => expect(confirm()).toBeDefined());
    confirm()!.click();
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith({ type: 'task_workspace', request: expect.objectContaining({ op: 'archive', primary: primary.path, ids: [task.id] }) }),
    );
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'open_conversation' }));
  });

  it('restricts explicit primary, new conversation, and eligible new task pickers to their advertised destinations', async () => {
    const emptyRepo: WorkspaceInfo = { ...primary, name: 'Empty repo', path: '/repos/empty', taskCount: undefined };
    const retired = { ...primary, path: '/repos/retired', name: 'Retired', archived: true };
    const send = await launch({ workspaces: [primary, emptyRepo, retired] });
    await query('> primary');
    option('New conversation in primary')!.click();
    await vi.waitFor(() => expect(option('Empty repo')).toBeDefined());
    expect(option(task.name)).toBeUndefined();
    expect(option(conversation.name)).toBeUndefined();
    await key('Escape');
    expect((document.activeElement as HTMLInputElement).value).toBe('> primary');
    await key('Escape');
    await vi.waitFor(() => expect(option('New conversation in primary')).toBeUndefined());
    openRotationLauncher();
    await vi.waitFor(() => expect(option(task.name)).toBeDefined());
    expect(option('Empty repo')).toBeDefined();
    expect(option(conversation.name)).toBeUndefined();
    expect(option('Open Settings')).toBeUndefined();
    launchWorkspace({ view: 'task' });
    await tick();
    await vi.waitFor(() => expect(option(primary.path)).toBeDefined());
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'search_launcher', taskCapableOnly: true, scope: 'workspaces' }));
    expect(option('Empty repo')).toBeUndefined();
    expect(option(retired.path)).toBeUndefined();
    expect(option(task.name)).toBeUndefined();
    option(primary.path)!.click();
    await vi.waitFor(() => expect(button('Start from: Default branches')).toBeDefined());
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'open_conversation' }));
  });

  it('keeps isolated work available from New… without a hardware keyboard', async () => {
    await launch();
    openRotationLauncher();
    await vi.waitFor(() => expect(option(conversation.name)).toBeUndefined());
    await vi.waitFor(() => expect(button('Actions for Offline drafts')).toBeDefined());
    button('Actions for Offline drafts')!.click();
    await tick();
    button('Stack task')!.click();
    await vi.waitFor(() => expect(button('Start from: Stack on Offline drafts')).toBeDefined());
  });

  it('attempts source-listed missing workspaces and treats deliberate cancellation as dismissal', async () => {
    const send = await launch({ workspaces: [{ ...primary, missing: true }], error: 'conversation_open_cancelled' });
    option(primary.path)!.click();
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ type: 'open_conversation', workspacePath: primary.path }));
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
    expect(document.body.textContent).not.toContain('conversation_open_cancelled');
  });

  it.each(['primary', 'new task'])('hands focus to the composer while opening a %s from the rotation launcher', async (target) => {
    const opening = Promise.withResolvers<PimoteResponse>();
    await launch({ opening: opening.promise });
    openRotationLauncher();
    await vi.waitFor(() => expect(option(conversation.name)).toBeUndefined());
    const bar = mount(InputBar, { target: document.body });
    try {
      if (target === 'primary') {
        option(primary.path)!.click();
      } else {
        await query('pimote');
        await key('ArrowRight');
        await key('Enter');
        await vi.waitFor(() => expect(document.activeElement).toMatchObject({ name: 'name' }));
        const name = document.activeElement as HTMLInputElement;
        name.value = 'Export presets';
        name.dispatchEvent(new Event('input', { bubbles: true }));
        await tick();
        name.form!.requestSubmit();
      }
      await vi.waitFor(() => {
        expect(document.querySelector('[role="dialog"]')).toBeNull();
        expect(conversationRegistry.viewedConversationId).toMatch(/^pending-/);
        expect(document.activeElement?.id).toBe('conversation-composer');
      });
      opening.resolve({ id: 'ack', success: true, data: { conversationId: 'started' } });
      await vi.waitFor(() => expect(conversationRegistry.viewedConversationId).toBe('started'));
      expect(document.activeElement?.id).toBe('conversation-composer');
    } finally {
      opening.resolve({ id: 'ack', success: true, data: { conversationId: 'started' } });
      await tick();
      await unmount(bar);
    }
  });

  it('keeps a failed open retryable in the same checkout', async () => {
    const send = await launch({ error: 'Could not prepare workspace' });
    option(task.name)!.click();
    await vi.waitFor(() => expect(document.body.textContent).toContain('Could not prepare workspace'));
    expect(selected()).toContain(task.name);
    await key('Enter');
    expect(send.mock.calls.filter(([request]) => request.type === 'open_conversation' && request.workspacePath === task.path)).toHaveLength(2);
  });

  it('reveals archived tasks on Home without attempting to open a retired checkout', async () => {
    const send = await launch();
    expect(option('Cache cleanup')).toBeUndefined();
    button('Include archived')!.click();
    await vi.waitFor(() => expect(option('Cache cleanup')).toBeDefined());
    option('Cache cleanup')!.click();
    expect(homeNavigation.target).toEqual({ kind: 'task', primary: primary.path, id: 'retired' });
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'open_conversation' }));
  });

  it.each([{ archived: true }, { taskArchived: true }])('reads archived conversations without restoring the checkout or conversation (%o)', async (flags) => {
    const send = await launch(flags);
    button('Include archived')!.click();
    await vi.waitFor(() => expect(option(conversation.name)).toBeDefined());
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'search_launcher', includeArchived: true }));
    option(conversation.name)!.click();
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ type: 'open_conversation', workspacePath: task.path, conversationId: conversation.conversationId, archived: true }));
    await vi.waitFor(() => expect(conversationRegistry.viewed).toMatchObject({ conversationId: conversation.conversationId, archived: true, transcriptLoaded: true }));
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'archive_conversation' }));
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'task_workspace', request: expect.objectContaining({ op: 'restore' }) }));
  });

  it.each([undefined, 'external'])('uses the Pimote default for a stacked checkout regardless of the current harness (%s)', async (harnessId) => {
    vi.spyOn(serverCapabilities, 'harnesses', 'get').mockReturnValue([
      { id: 'default', label: 'Default', default: true },
      { id: 'external', label: 'External' },
    ]);
    conversationRegistry.addConversation(conversation.conversationId, task.path, task.name, { harnessId });
    conversationRegistry.switchTo(conversation.conversationId);
    const send = await launch();
    expect(option('New conversation in Offline drafts')).toBeDefined();
    expect(option('New task in Pimote')).toBeDefined();
    expect(option('New conversation in Pimote (primary)')).toBeDefined();
    option('Stack task on Offline drafts')!.click();
    await vi.waitFor(() => expect(button('Start from: Stack on Offline drafts')).toBeDefined());
    const name = [...document.querySelectorAll('label')].find((label) => label.textContent === 'Task name')?.control;
    if (!(name instanceof HTMLInputElement)) {
      throw new Error('Missing task name input');
    }
    name.value = 'Export presets';
    name.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    button('Create & start conversation')!.click();
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ type: 'open_conversation', workspacePath: '/tasks/created' }));
    expect(send).toHaveBeenCalledWith({
      type: 'task_workspace',
      request: { op: 'create', primary: primary.path, basedOn: task.id, name: 'Export presets', overrides: [] },
    });
  });
});
