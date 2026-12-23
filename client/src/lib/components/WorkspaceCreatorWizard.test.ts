// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { WorkspaceInfo } from '@pimote/shared';

// bits-ui popper layers expect browser APIs jsdom doesn't ship.
class TestResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver ??= TestResizeObserver as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView ??= () => {};

vi.mock('#lib/stores/connection.svelte.js', () => {
  // Module-scope stores register listeners (onEvent/onDisconnect/…) at import
  // time; answer any such call with a no-op spy.
  const base = { status: 'connected', send: vi.fn(async () => ({ success: true, data: {} })) };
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
  return { connection };
});

const { connection } = await import('#lib/stores/connection.svelte.js');
const { default: WorkspaceCreatorWizard } = await import('./WorkspaceCreatorWizard.svelte');
const { workspaceStore } = await import('#lib/stores/workspace-store.svelte.js');

function makeWorkspace(overrides: Partial<WorkspaceInfo> & Pick<WorkspaceInfo, 'path' | 'name'>): WorkspaceInfo {
  return {
    nature: 'code',
    shortcutCount: 0,
    favorite: false,
    archived: false,
    tags: [],
    missing: false,
    activeSessionCount: 0,
    externalProcessCount: 0,
    ...overrides,
  };
}

const alpha = makeWorkspace({ path: '/roots/alpha', name: 'alpha' });
const ada = makeWorkspace({ path: '/roots/ada', name: 'ada', nature: 'persona' });

function shows(text: string): boolean {
  return (document.body.textContent ?? '').includes(text);
}

function button(text: string): HTMLButtonElement {
  const found = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
  if (!(found instanceof HTMLButtonElement)) {
    throw new Error(`button not found: ${text}`);
  }
  return found;
}

const flows = [
  { kind: 'repository', type: 'create_workspace' },
  { kind: 'persona', type: 'create_persona_workspace' },
  { kind: 'hub', type: 'create_hub' },
  { kind: 'team', type: 'create_hub' },
] as const;

function kindButton(kind: string): HTMLButtonElement {
  const button = document.querySelector(`button[aria-label="New ${kind}"]`);
  if (!(button instanceof HTMLButtonElement)) {
    throw new Error(`kind button not found: ${kind}`);
  }
  return button;
}

async function startCreation(kind: string): Promise<void> {
  kindButton(kind).click();
  await vi.waitFor(() => expect(button('Next').disabled).toBe(false));
}

function fillName(name: string): void {
  const input = document.body.querySelector('input[placeholder="Workspace name"]') as HTMLInputElement;
  if (!input) {
    throw new Error('name input not found');
  }
  input.value = name;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function fillText(text: string): void {
  const textarea = document.body.querySelector('textarea');
  if (!(textarea instanceof HTMLTextAreaElement)) {
    throw new Error('text step field not found');
  }
  textarea.value = text;
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

function checkboxRows(): Array<HTMLElement> {
  return [...document.querySelectorAll<HTMLElement>('button, label')].filter((el) => el.querySelector('input[type="checkbox"]'));
}

function checkboxRow(name: string): HTMLElement {
  const found = checkboxRows().find((el) => el.textContent?.includes(name));
  if (!found) {
    throw new Error(`picker row not found: ${name}`);
  }
  return found;
}

function render() {
  const target = document.createElement('div');
  document.body.append(target);
  const component = mount(WorkspaceCreatorWizard, { target, props: {} });
  return () => unmount(component);
}

let destroy: (() => void) | null = null;

beforeEach(() => {
  vi.mocked(connection.send).mockClear();
  workspaceStore.workspaces = [alpha, ada];
  workspaceStore.roots = ['/roots'];
  vi.mocked(connection.send).mockImplementation(async (command: any) => {
    if (command.type === 'list_workspace_parents') {
      return { id: '1', success: true, data: { paths: workspaceStore.roots } };
    }
    if (['create_workspace', 'create_persona_workspace', 'create_hub'].includes(command.type)) {
      return { id: '1', success: true, data: { workspacePath: `/roots/${command.name}` } };
    }
    return { id: '1', success: true, data: {} };
  });
});

afterEach(() => {
  destroy?.();
  destroy = null;
  document.body.innerHTML = '';
});

describe('WorkspaceCreatorWizard — kind icon row', () => {
  it('offers the four workspace kinds as WorkspaceNatureIcon glyphs', () => {
    destroy = render();

    for (const { kind } of flows) {
      expect(kindButton(kind).querySelector('[data-workspace-icon]')?.getAttribute('data-workspace-icon')).toBe(kind);
    }
  });

  it('starts every flow with the identity step (name and root)', async () => {
    destroy = render();
    await tick();

    await startCreation('repository');

    expect(document.body.querySelector('input[placeholder="Workspace name"]')).toBeTruthy();
    expect(shows('/roots')).toBe(true);
  });
});

describe('WorkspaceCreatorWizard — workspace names', () => {
  it.each(flows)('disables automatic capitalization for $kind workspace names', async ({ kind }) => {
    destroy = render();
    await startCreation(kind);

    const input = document.querySelector('input[placeholder="Workspace name"]');
    expect(input?.getAttribute('autocapitalize')).toBe('none');
  });
});

describe('WorkspaceCreatorWizard — steps composed by kind', () => {
  it('repositories move from identity → a text step titled "Vision" with no member picker', async () => {
    destroy = render();
    await tick();

    await startCreation('repository');
    fillName('beta');
    button('Next').click();
    await tick();

    expect(document.querySelector('textarea')?.labels?.[0]?.textContent).toBe('Vision');
    expect(checkboxRows()).toHaveLength(0);
  });

  it('persona kinds title the text step "Persona"', async () => {
    destroy = render();
    await tick();

    await startCreation('persona');
    fillName('beta');
    button('Next').click();
    await tick();

    expect(document.querySelector('textarea')?.labels?.[0]?.textContent).toBe('Persona');
  });
});

async function openMembersStep(): Promise<void> {
  await startCreation('hub');
  fillName('platform');
  button('Next').click();
  await tick();
}

async function createHub(): Promise<void> {
  checkboxRow('alpha').click();
  await tick();
  button('Next').click();
  await tick();
  button('Create').click();
}

describe('WorkspaceCreatorWizard — code member layout choice', () => {
  it('explains the code and persona layouts in the choice helper', async () => {
    destroy = render();
    await openMembersStep();
    expect(document.body.textContent).toContain('Persona members always use symlinks.');

    button('Detached worktrees').click();
    await tick();
    expect(document.body.textContent).toContain('code members will use nested detached worktrees.');
    expect(document.body.textContent).toContain('Persona members remain symlinked.');
  });

  it('creates a symlink hub by default and opens a session in the returned workspace', async () => {
    destroy = render();
    await openMembersStep();
    let finishCreation!: (response: any) => void;
    vi.mocked(connection.send).mockImplementation(async (command: any) => {
      if (command.type === 'create_hub') {
        return new Promise((resolve) => {
          finishCreation = resolve;
        });
      }
      return { id: '1', success: false, error: 'session_open_cancelled' };
    });
    await createHub();

    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'create_hub', name: 'platform', memberPaths: ['/roots/alpha'] })));
    const command = vi
      .mocked(connection.send)
      .mock.calls.map(([request]) => request)
      .find((request) => request.type === 'create_hub');
    expect(command?.type === 'create_hub' && (command.memberRepresentation === undefined || command.memberRepresentation === 'symlink')).toBe(true);
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'open_session' }));
    finishCreation({ id: '1', success: true, data: { workspacePath: '/canonical/platform' } });
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'open_session', workspacePath: '/canonical/platform' })));
  });

  it('sends create_hub with detached-worktree representation when that layout is chosen', async () => {
    destroy = render();
    await openMembersStep();

    button('Detached worktrees').click();
    await tick();
    await createHub();

    await vi.waitFor(() =>
      expect(connection.send).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'create_hub', name: 'platform', memberPaths: ['/roots/alpha'], memberRepresentation: 'worktree' }),
      ),
    );
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'open_session', workspacePath: '/roots/platform' })));
  });
});

describe('WorkspaceCreatorWizard — boundaries and failures', () => {
  it('offers workspaces that are not on disk yet as hub members and sends them on create', async () => {
    const virtual = makeWorkspace({ path: '/roots/virtual', name: 'virtual', missing: true });
    workspaceStore.workspaces = [alpha, ada, virtual];
    destroy = render();
    await tick();
    await startCreation('hub');
    fillName('beta');
    button('Next').click();
    await tick();

    checkboxRow('virtual').click();
    button('Next').click();
    await tick();
    button('Create').click();
    await vi.waitFor(() =>
      expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'create_hub', root: '/roots', name: 'beta', memberPaths: ['/roots/virtual'] })),
    );
  });

  it('uses the selected configured root when two roots exist', async () => {
    workspaceStore.roots = ['/roots', '/other'];
    destroy = render();
    await startCreation('repository');
    const location = document.querySelector('select')!;
    location.value = '/other';
    location.dispatchEvent(new Event('change', { bubbles: true }));
    fillName('beta');
    button('Next').click();
    await tick();
    button('Create').click();
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'create_workspace', root: '/other' })));
  });

  it.each(flows)('creates $kind under a navigation folder absent from the loaded workspace rows', async ({ kind, type }) => {
    const folder = '/roots/teams/backend';
    vi.mocked(connection.send).mockResolvedValueOnce({ id: '1', success: true, data: { paths: ['/roots', '/roots/teams', folder] } });
    destroy = render();
    await startCreation(kind);
    const location = document.querySelector('select')!;
    location.value = folder;
    location.dispatchEvent(new Event('change', { bubbles: true }));
    fillName('beta');
    button('Next').click();
    await tick();
    if (kind === 'hub' || kind === 'team') {
      checkboxRow('alpha').click();
      button('Next').click();
      await tick();
    }
    button('Create').click();
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type, root: folder, name: 'beta' })));
  });

  it('offers a retry instead of defaulting to an unverified root when locations fail to load', async () => {
    vi.mocked(connection.send).mockResolvedValueOnce({ id: '1', success: false, error: 'Locations unavailable' });
    destroy = render();
    kindButton('repository').click();
    await vi.waitFor(() => expect(shows('Locations unavailable')).toBe(true));
    expect(button('Next').disabled).toBe(true);
    button('Retry').click();
    await vi.waitFor(() => expect(shows('/roots')).toBe(true));
    expect(button('Next').disabled).toBe(false);
  });

  it('prevents creation with an empty name', async () => {
    destroy = render();
    await startCreation('repository');
    button('Next').click();
    await tick();
    document.querySelectorAll('button').forEach((el) => {
      if (el.textContent?.trim() === 'Create') {
        el.click();
      }
    });
    await tick();
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'create_workspace' }));
  });

  it.each([...flows, { kind: 'repository', type: 'open_session' }])('shows a server rejection for $kind from $type', async ({ kind, type: failureType }) => {
    vi.mocked(connection.send).mockImplementation(async (command: any) => {
      if (command.type === 'list_workspace_parents') {
        return { id: '1', success: true, data: { paths: workspaceStore.roots } };
      }
      if (command.type === failureType) {
        return { id: '1', success: false, error: 'Server refused the operation' };
      }
      return { id: '1', success: true, data: { workspacePath: '/roots/beta' } };
    });
    destroy = render();
    await startCreation(kind);
    fillName('beta');
    button('Next').click();
    await tick();
    if (kind === 'hub' || kind === 'team') {
      checkboxRow('ada').click();
      button('Next').click();
      await tick();
    }
    button('Create').click();
    await vi.waitFor(() => expect(shows('Server refused the operation')).toBe(true));
    if (failureType !== 'open_session') {
      expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'open_session' }));
    }
  });
});

describe('WorkspaceCreatorWizard — flows end in a session', () => {
  it('suppresses expected cancellation and retries the created workspace without recreating it', async () => {
    let createCount = 0;
    let openCount = 0;
    vi.mocked(connection.send).mockImplementation(async (command: any) => {
      if (command.type === 'list_workspace_parents') {
        return { id: '1', success: true, data: { paths: workspaceStore.roots } };
      }
      if (command.type === 'create_workspace') {
        createCount += 1;
        return { id: '1', success: true, data: { workspacePath: '/roots/beta' } };
      }
      if (command.type === 'open_session') {
        openCount += 1;
        if (openCount === 1) {
          return { id: '1', success: false, error: 'session_open_cancelled' };
        }
      }
      return { id: '1', success: true, data: {} };
    });
    destroy = render();
    await tick();

    await startCreation('repository');
    fillName('beta');
    button('Next').click();
    await tick();
    button('Create').click();
    await vi.waitFor(() => expect(openCount).toBe(1));
    expect(shows('session_open_cancelled')).toBe(false);

    button('Create').click();
    await vi.waitFor(() => expect(openCount).toBe(2));
    expect(createCount).toBe(1);
  });

  it('the repository flow seeds the text as the AGENTS.md body, then opens the session', async () => {
    destroy = render();
    await tick();

    await startCreation('repository');
    fillName('beta');
    button('Next').click();
    await tick();
    fillText('We build the widget.');
    button('Create').click();
    await vi.waitFor(() =>
      expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'create_workspace', root: '/roots', name: 'beta', body: 'We build the widget.' })),
    );
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'open_session', workspacePath: '/roots/beta' })));
  });

  it('opens the canonical path returned by creation without rewriting it to the alias', async () => {
    const canonicalPath = '/real-roots/beta';
    vi.mocked(connection.send).mockImplementation(async (command: any) => {
      if (command.type === 'list_workspace_parents') {
        return { id: '1', success: true, data: { paths: workspaceStore.roots } };
      }
      if (command.type === 'create_workspace') {
        return { id: '1', success: true, data: { workspacePath: canonicalPath } };
      }
      return { id: '1', success: true, data: {} };
    });
    destroy = render();
    await tick();

    await startCreation('repository');
    fillName('beta');
    button('Next').click();
    await tick();
    button('Create').click();

    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'open_session', workspacePath: canonicalPath })));
    expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'open_session', workspacePath: '/roots/beta' }));
  });

  it('the persona flow sends create_persona_workspace carrying personaText, then opens the session', async () => {
    destroy = render();
    await tick();

    await startCreation('persona');
    fillName('beta');
    button('Next').click();
    await tick();
    fillText('You are a research assistant.');
    button('Create').click();
    await vi.waitFor(() =>
      expect(connection.send).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'create_persona_workspace', root: '/roots', name: 'beta', personaText: 'You are a research assistant.' }),
      ),
    );
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'open_session', workspacePath: '/roots/beta' })));
  });

  it('the hub flow sends create_hub carrying the chosen members, then opens the session', async () => {
    destroy = render();
    await tick();

    await startCreation('hub');
    fillName('beta');
    button('Next').click();
    await tick();
    checkboxRow('alpha').click();
    button('Next').click();
    await tick();
    button('Create').click();
    await vi.waitFor(() =>
      expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'create_hub', root: '/roots', name: 'beta', memberPaths: ['/roots/alpha'] })),
    );
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'open_session', workspacePath: '/roots/beta' })));
  });

  it('the team flow carries personaText on create_hub, then opens the session', async () => {
    destroy = render();
    await tick();

    await startCreation('team');
    fillName('beta');
    button('Next').click();
    await tick();
    checkboxRow('alpha').click();
    button('Next').click();
    await tick();
    fillText('Coordinate the team.');
    button('Create').click();
    await vi.waitFor(() =>
      expect(connection.send).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'create_hub', root: '/roots', name: 'beta', memberPaths: ['/roots/alpha'], personaText: 'Coordinate the team.' }),
      ),
    );
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'open_session', workspacePath: '/roots/beta' })));
  });

  it.each(flows)('the $kind text step is skippable and still opens a session', async ({ kind, type }) => {
    destroy = render();
    await tick();

    await startCreation(kind);
    fillName('beta');
    button('Next').click();
    await tick();
    if (kind === 'hub' || kind === 'team') {
      checkboxRow('ada').click();
      button('Next').click();
      await tick();
    }
    button('Create').click();
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type, name: 'beta' })));
    const command = vi.mocked(connection.send).mock.calls.find(([command]) => command.type === type)![0];
    expect(command).toMatchObject(kind === 'persona' || kind === 'team' ? { personaText: '' } : { body: '' });
    await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'open_session', workspacePath: '/roots/beta' })));
  });
});
