// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { TaskChoice, TaskWorkspace } from '@pimote/shared';
import { rotation } from '#lib/stores/rotation.svelte.js';
import { openNewConversation } from '#lib/stores/conversation-registry.svelte.js';
import { taskWorkspace } from '#lib/task-workspaces.js';
import { drainBodyScrollLockCleanup } from '../../test/bits-ui-cleanup.js';
import TaskSetupDialog from './TaskSetupDialog.svelte';

vi.mock('#lib/task-workspaces.js', () => ({ taskWorkspace: vi.fn() }));
vi.mock(import('#lib/stores/conversation-registry.svelte.js'), async (load) => ({ ...(await load()), openNewConversation: vi.fn() }));
Element.prototype.scrollIntoView ??= () => {};

const primary = '/repos/Hub';
const base = { id: 'filters', name: 'Search filters', primary, path: '/tasks/filters' };
const created: TaskWorkspace = { id: 'polish', name: 'Polish', primary, path: '/tasks/polish', state: 'active', createdAt: 1, checkouts: [] };
const root: TaskChoice = { name: 'Hub', source: primary, defaultBranch: 'main', inherited: 'main', agent: false, branches: ['main', 'next'], sharing: [] };
const api = {
  ...root,
  name: 'API',
  source: '/repos/API',
  branches: ['main', 'release', ...Array.from({ length: 10 }, (_, i) => `fix/${i}`)],
  sharing: ['Release notes', 'API changes'],
};
const agent = { ...root, name: 'Designer', source: '/repos/Designer', agent: true, inherited: '', defaultBranch: '', branches: [] };

let component: ReturnType<typeof mount>;
const onClose = vi.fn();
const onBack = vi.fn();

async function render(stack?: string) {
  component = mount(TaskSetupDialog, { target: document.body, props: { primary, stack, onClose, onBack } });
  await vi.waitFor(() => expect(document.querySelector('input[name=name]')).not.toBeNull());
}

function button(name: RegExp) {
  return [...document.querySelectorAll('button')].find((item) => name.test((item.getAttribute('aria-label') || item.textContent).trim()));
}

async function press(name: RegExp) {
  const control = await vi.waitFor(() => {
    const match = button(name);
    if (!match || match.matches(':disabled')) {
      throw new Error(`Missing enabled button ${name}`);
    }
    return match;
  });
  control.click();
  await tick();
}

async function type(selector: string, text: string) {
  const input = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
  input.value = text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await tick();
  return input;
}

beforeEach(() => {
  rotation.snapshot = { ...rotation.snapshot, tasks: [base, { ...base, id: 'elsewhere', primary: '/elsewhere', name: 'Unrelated' }] };
  vi.mocked(openNewConversation).mockResolvedValue({ id: 'conversation', success: true });
  vi.mocked(taskWorkspace).mockImplementation(async (request) => {
    switch (request.op) {
      case 'choices': {
        const hub = request.basedOn ? { ...root, inherited: 'a'.repeat(40) } : root;
        const member = request.rootBranch === 'next' ? { ...api, name: 'Worker', source: '/repos/Worker' } : api;
        return { choices: [hub, member, agent] };
      }
      case 'index':
        return {
          index: {
            rows: [{ ...created, ...base, lastActivity: 1, openConversationCount: 0, openUsers: [] }],
            counts: { active: 1, ready: 0, archived: 1 },
            total: 1,
            primaries: [{ path: primary, name: 'Hub' }],
          },
        };
      case 'create':
        return { task: created };
      default:
        throw new Error(`Unexpected ${request.op}`);
    }
  });
});

afterEach(async () => {
  await unmount(component);
  rotation.snapshot = { ...rotation.snapshot, tasks: [] };
  vi.clearAllMocks();
  await drainBodyScrollLockCleanup();
});

describe('task setup', () => {
  it('stacks on a sibling, keeps a shared override visible when collapsed and starts in the created checkout', async () => {
    await render();
    expect(button(/^Create & start conversation/)?.disabled).toBe(true);
    await type('input[name=name]', ' Polish ');
    await type('textarea[name=goal]', '   \n ');
    await press(/^Start from: Default branches/);
    expect(button(/^Stack on Unrelated/)).toBeUndefined();
    await press(/^Stack on Search filters/);
    await press(/^Customize members/);
    expect(button(/^Hub checkout: Worktree · aaaaaaaaa$/)).toBeDefined();
    expect(document.body.textContent).toContain('Shared Agent');
    expect(button(/^Designer checkout/)).toBeUndefined();
    await press(/^API checkout: Worktree/);
    expect(document.body.textContent?.match(/Inherited/g)).toHaveLength(1);
    await press(/^Shared/);
    await press(/^Done$/);
    expect(button(/^Hub checkout/)).toBeUndefined();
    expect(button(/^API checkout: Shared/)).toBeDefined();
    expect(document.body.textContent).toContain('Override');
    const disclosure = document.querySelector('details')!;
    expect(disclosure.open).toBe(false);
    expect(disclosure.querySelector('summary')?.textContent).toBe('2 conversations');
    disclosure.querySelector('summary')!.click();
    expect(disclosure.open).toBe(true);
    expect(disclosure.textContent).toContain('Release notes');
    expect(disclosure.textContent).toContain('API changes');
    await press(/^Create & start conversation/);
    expect(taskWorkspace).toHaveBeenCalledWith({ op: 'create', primary, name: 'Polish', basedOn: base.id, overrides: [{ name: 'API', mode: 'shared' }] });
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(openNewConversation).toHaveBeenCalledWith(created.path);
  });

  it('filters worktree branches, previews root revisions, and drops obsolete overrides before returning to inherited', async () => {
    await render(base.id);
    await press(/^Customize members/);
    await press(/^API checkout:/);
    await type('input[type=search]', 'nothing');
    expect(document.body.textContent).toContain('No matching choices.');
    const filter = await type('input[type=search]', 'REL');
    expect(document.body.textContent).toContain('Worktree from');
    filter.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await tick();
    expect(button(/^API checkout: Worktree · release$/)).toBeDefined();
    await press(/^Hub checkout:/);
    expect(button(/^Shared/)).toBeUndefined();
    await press(/^next$/);
    expect(taskWorkspace).toHaveBeenCalledWith({ op: 'choices', primary, basedOn: base.id, rootBranch: 'next' });
    expect(button(/^Worker checkout:/)).toBeDefined();
    expect(button(/^API checkout:/)).toBeUndefined();
    await press(/^Hub checkout: Worktree · next/);
    await press(/^aaaaaaaaa/);
    expect(taskWorkspace).toHaveBeenLastCalledWith({ op: 'choices', primary, basedOn: base.id });
    expect(button(/^API checkout: Worktree · main/)).toBeDefined();
    expect(document.body.textContent).not.toContain('Override');
  });

  it('checks missing bases against current tasks and does not silently stack on an archived task', async () => {
    await render(created.id);
    expect(taskWorkspace).toHaveBeenCalledWith(expect.objectContaining({ op: 'index', primary, tab: 'active' }));
    expect(document.querySelector('[role=alert]')?.textContent).toContain('no longer available');
    await type('input[name=name]', 'Polish');
    expect(button(/^Create & start conversation/)?.disabled).toBe(true);
    await press(/^Start from:/);
    expect(button(/^Stack on Polish/)).toBeUndefined();
    await press(/^Stack on Search filters/);
    expect(taskWorkspace).toHaveBeenCalledWith({ op: 'choices', primary, basedOn: base.id });
    expect(button(/^Create & start conversation/)?.disabled).toBe(false);
  });

  it('dismisses just the open picker before returning to the launcher on Escape', async () => {
    await render();
    await press(/^Start from:/);
    const escape = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    escape();
    await vi.waitFor(() => expect(button(/^Stack on Search filters/)).toBeUndefined());
    expect(onBack).not.toHaveBeenCalled();
    escape();
    expect(onBack).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('preserves the form on creation error and retries only the conversation after cancellation or failure', async () => {
    await render();
    await type('input[name=name]', 'Polish');
    const goal = 'Improve keyboard navigation.\nKeep mobile shortcuts working.';
    await type('textarea[name=goal]', `  ${goal}  `);
    vi.mocked(taskWorkspace).mockRejectedValueOnce(new Error('Branch no longer exists'));
    await press(/^Create & start conversation/);
    expect(document.querySelector('[role=alert]')?.textContent).toBe('Branch no longer exists');
    vi.mocked(openNewConversation)
      .mockResolvedValueOnce({ id: '', success: false, error: 'conversation_open_cancelled' })
      .mockResolvedValueOnce({ id: '', success: false, error: 'Conversation limit reached' });
    await press(/^Create & start conversation/);
    expect(taskWorkspace).toHaveBeenLastCalledWith({ op: 'create', primary, name: 'Polish', goal, overrides: [] });
    await vi.waitFor(() => expect(document.querySelector('[role=alert]')?.textContent).toMatch(/cancelled/i));
    expect(document.body.textContent).toContain(created.name);
    expect(button(/^Create & start conversation/)).toBeUndefined();
    vi.mocked(taskWorkspace).mockClear();
    await press(/^Retry conversation/);
    await vi.waitFor(() => expect(document.querySelector('[role=alert]')?.textContent).toBe('Conversation limit reached'));
    expect(onClose).not.toHaveBeenCalled();
    await press(/^Retry conversation/);
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(taskWorkspace).not.toHaveBeenCalled();
    expect(openNewConversation).toHaveBeenCalledTimes(3);
    expect(openNewConversation).toHaveBeenLastCalledWith(created.path);
  });
});
