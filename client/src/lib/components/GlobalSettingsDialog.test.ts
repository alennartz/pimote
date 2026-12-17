// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { GlobalSettingsFile } from '@pimote/shared';
import { defaultAdvanceDelay } from '@pimote/shared';
import { drainBodyScrollLockCleanup } from '../../test/bits-ui-cleanup.js';
import GlobalSettingsDialog from './GlobalSettingsDialog.svelte';
import { GlobalSettingsStore } from '../stores/global-settings.svelte.js';
import { ThemeStore } from '../stores/theme-store.svelte.js';
import { serverCapabilities } from '../stores/server-capabilities.svelte.js';
import { connection } from '../stores/connection.svelte.js';
import { sessionRegistry } from '../stores/session-registry.svelte.js';

const rotation = vi.hoisted(() => ({ snapshot: { autoAdvance: false }, act: vi.fn(async () => true) }));
vi.mock('../stores/rotation.svelte.js', () => ({ rotation }));

let component: ReturnType<typeof mount> | undefined;
afterEach(async () => {
  if (component) {
    await unmount(component);
  }
  component = undefined;
  serverCapabilities.handleEvent({ type: 'server_capabilities', voice: false, apps: false, tagSnippets: [] });
  document.body.innerHTML = '';
  await drainBodyScrollLockCleanup();
});

const builtIns: Array<GlobalSettingsFile> = [
  { path: '/agent/AGENTS.md', label: 'AGENTS.md', kind: 'instructions' },
  { path: '/agent/settings.json', label: 'agent/settings.json', kind: 'pi' },
  { path: '/pimote.json', label: 'pimote.json', kind: 'pimote' },
];

async function render(
  viewport: 'desktop' | 'mobile' = 'desktop',
  themeStore: ThemeStore | null = null,
  files = builtIns,
  disk = new Map([
    ['/agent/AGENTS.md', ''],
    ['/pimote.json', '{"roots":["/projects"]}'],
  ]),
) {
  const store = new GlobalSettingsStore(async (command) => {
    if (command.type === 'get_global_settings') {
      return {
        id: '1',
        success: true,
        data: { files, models: [{ provider: 'local', id: 'v1', name: 'Model One' }] },
      };
    }
    if (command.type === 'file_get') {
      return { id: '1', success: true, data: { path: command.path, exists: disk.has(command.path), content: disk.get(command.path) ?? '' } };
    }
    if (command.type === 'file_put') {
      disk.set(command.path, command.content);
      return { id: '1', success: true };
    }
    throw new Error(`Unexpected command: ${command.type}`);
  });
  const target = document.createElement('div');
  document.body.append(target);
  component = mount(GlobalSettingsDialog, { target, props: { store, viewport, themeStore } });
  await tick();
  return store;
}
function createThemeStore(): ThemeStore {
  return new ThemeStore({
    user: 'test',
    send: async () => ({ id: '1', success: true }),
    storage: { getItem: () => null, setItem: () => {} },
    apply: () => {},
  });
}

function button(text: string): HTMLButtonElement {
  const found = [...document.querySelectorAll('button')].find((node) => node.textContent?.trim() === text);
  if (!found) {
    throw new Error(`Missing button: ${text}`);
  }
  return found;
}

/** Open the mobile pane picker and choose one pane by its label. */
async function choosePane(label: string): Promise<void> {
  const trigger = document.querySelector<HTMLButtonElement>('button[aria-label^="Settings pane:"]');
  if (!trigger) {
    throw new Error('Missing settings pane picker');
  }
  trigger.click();
  await tick();
  await tick();
  const item = [...document.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-item"]')].find((node) => node.textContent?.trim() === label);
  if (!item) {
    throw new Error(`Missing settings pane: ${label}`);
  }
  item.click();
  await tick();
}

function control(label: string): HTMLInputElement {
  const element = document.querySelector<HTMLInputElement>(`[aria-label="${label}"]`);
  if (!element) {
    throw new Error(`Missing control: ${label}`);
  }
  return element;
}

async function fill(label: string, value: string) {
  const input = control(label);
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await tick();
}

async function choose(label: string, value: string) {
  control(label).click();
  await tick();
  const item = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((option) => option.textContent?.trim() === value);
  if (!item) {
    throw new Error(`Missing option: ${value}`);
  }
  item.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse' }));
  await tick();
}

describe('Settings dialog rendering', () => {
  it('saves only edited Pimote fields and keeps other values intact when switching views', async () => {
    const original = '{"roots":["/repos"],"other":9007199254740993,"voice":{"custom":true},"vapidPrivateKey":"private"}';
    const disk = new Map([['/pimote.json', original]]);
    const store = await render('desktop', null, builtIns, disk);
    await store.loadManifest();
    expect(document.body.textContent).not.toContain('private');
    expect(button('Save').disabled).toBe(true);
    await choose('Default theme', 'Pimote Light');
    control('Check for updates').click();
    await fill('Search Pimote settings', 'speechmuxSignalUrl');
    await fill('Signalling URL', 'wss://example.org');
    button('JSON').click();
    await tick();
    expect(disk.get('/pimote.json')).toBe(original);
    const draft = store.files.find((file) => file.path === '/pimote.json')!.draft;
    expect(draft).toContain('9007199254740993');
    expect(JSON.parse(draft)).toEqual({
      ...JSON.parse(original),
      defaultTheme: 'pimote/light',
      updateCheck: false,
      voice: { custom: true, speechmuxSignalUrl: 'wss://example.org' },
    });
    store.edit('/pimote.json', draft.replace('/repos', '/new'));
    button('Form').click();
    await tick();
    expect(control('Scan roots 1').value).toBe('/new');
    button('Save').click();
    await tick();
    expect(disk.get('/pimote.json')).toBe(draft.replace('/repos', '/new'));
    await vi.waitFor(() => expect(button('Save').disabled).toBe(true));
  });

  it('creates missing Pi settings from model, enum and nested controls without materializing defaults', async () => {
    const disk = new Map<string, string>();
    const store = await render('mobile', null, builtIns, disk);
    await store.loadManifest();
    await choosePane('Pi');
    control('Choose default model').click();
    await tick();
    await tick();
    const model = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((node) => node.textContent?.includes('Model One'));
    expect(model).toBeDefined();
    model!.click();
    await tick();
    expect(control('Default provider').value).toBe('local');
    await choose('Thinking level', 'Extra high');
    await choose('Startup output', 'Quiet');
    await choose('Transcript padding', 'None');
    control('Automatic compaction').click();
    await fill('Context reserve', '32000');
    button('Save').click();
    await tick();
    expect(JSON.parse(disk.get('/agent/settings.json')!)).toEqual({
      defaultProvider: 'local',
      defaultModel: 'v1',
      defaultThinkingLevel: 'xhigh',
      quietStartup: true,
      outputPad: 0,
      compaction: { enabled: false, reserveTokens: 32_000 },
    });
  });

  it('keeps a malformed file in JSON and leaves custom Pi values alone when the form is used', async () => {
    const disk = new Map([['/agent/settings.json', 'not JSON']]);
    const store = await render('desktop', null, builtIns, disk);
    await store.loadManifest();
    await store.select('/agent/settings.json');
    await tick();
    expect(button('Form').disabled).toBe(true);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Invalid JSON');
    const custom = { packages: [{ source: 'npm:example', extensions: [] }], retry: { provider: { future: 1, maxRetries: 3 } }, transport: 'future', terminal: null };
    store.edit('/agent/settings.json', JSON.stringify(custom));
    await tick();
    button('Form').click();
    await tick();
    expect(document.querySelector('[aria-label="Transport"]')).toBeNull();
    expect(button('Edit in JSON')).toBeTruthy();
    control('Reset Provider retries to default').click();
    await tick();
    button('Save').click();
    await tick();
    expect(JSON.parse(disk.get('/agent/settings.json')!)).toEqual({ ...custom, retry: { provider: { future: 1 } } });
  });

  it('validates scan roots and numeric limits across filtering, then reverts only this file', async () => {
    const store = await render();
    await store.loadManifest();
    control('Remove root 1').click();
    await tick();
    expect(button('Save').disabled).toBe(true);
    button('Add root').click();
    await tick();
    await fill('Scan roots 1', '/second');
    expect(button('Save').disabled).toBe(false);
    await fill('HTTP port', '65536');
    await fill('Search Pimote settings', 'theme');
    expect(button('Save').disabled).toBe(true);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('HTTP port');
    await store.select('/agent/AGENTS.md');
    store.edit('/agent/AGENTS.md', 'changed');
    await store.select('/pimote.json');
    await tick();
    button('Revert').click();
    await tick();
    expect(control('Scan roots 1').value).toBe('/projects');
    expect(button('Save').disabled).toBe(true);
    expect(store.hasDirtyDrafts()).toBe(true);
  });
  it.each([
    { viewport: 'desktop', status: 'incompatible', subagents: 'available', action: 'Update', request: 'agent-browser' },
    { viewport: 'mobile', status: 'available', subagents: 'missing', action: 'Install', request: 'my-pi' },
  ] as const)('checks integrations on $viewport and drafts an unsent $action request in Manager', async ({ viewport, status, subagents, action, request }) => {
    const store = await render(viewport);
    connection.managerRoot = '/manager';
    connection.ready = true;
    const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => {
      if (command.type === 'get_integrations') {
        return { id: 'status', success: true, data: { browser: { status, version: '1.2.3' }, subagents } };
      }
      if (command.type === 'open_session') {
        return { id: 'open', success: true, data: { sessionId: 'manager-test' } };
      }
      return { id: 'other', success: false };
    });
    try {
      await store.loadManifest();
      expect(send).not.toHaveBeenCalledWith({ type: 'get_integrations' });
      if (viewport === 'mobile') {
        await choosePane('Integrations');
      } else {
        button('Integrations').click();
      }
      await vi.waitFor(() => expect(document.body.textContent).toContain('1.2.3'));
      button(`${action} via Manager`).click();
      await vi.waitFor(() => expect(store.open).toBe(false));
      expect(send).toHaveBeenCalledWith({ type: 'open_session', workspacePath: '/manager' });
      expect(sessionRegistry.viewed?.draftText).toContain(request);
      expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message' }));
    } finally {
      sessionRegistry.removeSessionQuietly('manager-test');
      connection.ready = false;
      connection.managerRoot = null;
      send.mockRestore();
    }
  });

  it('edits the current profile’s Auto-advance in User and only applies it on Save', async () => {
    const store = await render();
    await store.loadManifest();
    button('User').click();
    await tick();
    const toggle = button('Auto-advance');
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(button('Save').disabled).toBe(true);
    toggle.click();
    await tick();
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    const delay = document.querySelector<HTMLInputElement>('[aria-label="Auto-advance delay in seconds"]')!;
    expect(delay.value).toBe(String(defaultAdvanceDelay));
    delay.value = '6';
    delay.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    expect(rotation.act).not.toHaveBeenCalled();
    button('Save').click();
    await tick();
    expect(rotation.act).toHaveBeenCalledWith({ op: 'auto', enabled: true, delaySeconds: 6 });
  });

  it('guards an unsaved profile edit even after navigating to another pane', async () => {
    const store = await render();
    await store.loadManifest();
    button('User').click();
    await tick();
    button('Auto-advance').click();
    await tick();
    button('Pimote').click();
    await tick();
    button('Cancel').click();
    await tick();
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    button('Discard').click();
    await tick();
    expect(store.open).toBe(false);
  });

  it('saves a positive default park duration for the current profile', async () => {
    const store = await render();
    await store.loadManifest();
    button('User').click();
    await tick();
    const duration = document.querySelector<HTMLInputElement>('[aria-label="Default park duration"]')!;
    expect(duration.value).toBe('1h');
    duration.value = '0m';
    duration.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    expect(button('Save').disabled).toBe(true);
    duration.value = '1h 15m';
    duration.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    button('Save').click();
    await tick();
    expect(rotation.act).toHaveBeenLastCalledWith({ op: 'preferences', parkMinutes: 75 });
  });

  it('validates and resets cost thresholds before saving the profile', async () => {
    const store = await render('mobile');
    await store.loadManifest();
    await choosePane('User');
    const high = document.querySelector<HTMLInputElement>('[aria-label="Very high cost in USD"]')!;
    high.value = '0.01';
    high.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    expect(button('Save').disabled).toBe(true);
    button('Reset to defaults').click();
    await tick();
    expect(high.value).toBe('30');
    high.value = '50';
    high.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    button('Save').click();
    await tick();
    expect(rotation.act).toHaveBeenLastCalledWith({ op: 'preferences', costBands: [1, 3, 10, 50] });
  });

  it('does not render a floating trigger', async () => {
    await render();
    expect(document.querySelector('[aria-label="Open Settings"]')).toBeNull();
  });

  it.each(['desktop', 'mobile'] as const)('opens the %s overlay when its store is opened', async (viewport) => {
    const store = await render(viewport);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await store.loadManifest();
    await tick();
    await tick();
    expect(document.querySelector('[role="dialog"][aria-modal="true"]')).not.toBeNull();
  });

  it('opens Pimote by default and keeps drafts visible across the built-in panes', async () => {
    const store = await render();
    await store.loadManifest();
    expect(store.activePath).toBe('/pimote.json');
    button('Instructions').click();
    await tick();
    store.edit('/agent/AGENTS.md', 'draft');
    await tick();
    button('Pi').click();
    await tick();
    expect(document.querySelector('[aria-label="Settings files"]')?.textContent).toContain('Unsaved changes');
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')?.textContent).toMatch(/new file|created.*sav|sav.*creat/i));
  });

  it.each(['Appearance', 'User', 'Apps', 'Pimote', 'Pi', 'Instructions'])('reopens on the %s pane', async (label) => {
    serverCapabilities.handleEvent({ type: 'server_capabilities', voice: false, apps: true, tagSnippets: [] });
    const store = await render('mobile', createThemeStore());
    await store.loadManifest();
    await choosePane(label);

    button('Close').click();
    await tick();
    expect(store.open).toBe(false);
    await store.loadManifest();
    await tick();
    expect(document.querySelector(`button[aria-label="Settings pane: ${label}"]`)).not.toBeNull();
  });

  it('keeps contributed files secondary even when they share built-in names', async () => {
    const file = { path: '/custom/settings.json', label: 'custom/settings.json' };
    const store = await render('desktop', null, [...builtIns, file]);
    await store.loadManifest();
    const tabs = document.querySelector('[aria-label="Settings files"]');
    expect(tabs?.textContent).not.toContain(file.label);
    const more = [...document.querySelectorAll('button')].find((item) => item.textContent?.includes('Other files'))!;
    more.click();
    await tick();
    button(file.label).click();
    await tick();
    expect(store.activePath).toBe(file.path);
    expect(document.querySelector('[aria-label="Thinking level"]')).toBeNull();
    store.edit(file.path, 'not JSON');
    await tick();
    button('Save').click();
    await tick();
    expect(store.hasDirtyDrafts()).toBe(false);
  });

  it('reaches every settings pane from the mobile picker', async () => {
    const files = [
      { path: '/one.json', label: 'one.json' },
      { path: '/two.json', label: 'two.json' },
      { path: '/three.json', label: 'three.json' },
      { path: '/four.json', label: 'four.json' },
      { path: '/five.json', label: 'five.json' },
      { path: '/six.json', label: 'six.json' },
    ];
    const store = await render('mobile', null, files);
    await store.loadManifest();
    await tick();

    expect(document.querySelector('button[aria-label^="More settings files"]')).toBeNull();
    await choosePane('six.json');
    expect(store.activePath).toBe('/six.json');
    expect(document.querySelector('button[aria-label^="Settings pane: six.json"]')).not.toBeNull();

    store.edit('/six.json', 'draft');
    await tick();
    const trigger = document.querySelector<HTMLButtonElement>('button[aria-label^="Settings pane:"]');
    expect(trigger?.getAttribute('aria-label')).toContain('unsaved changes');
  });

  it('shows the Tag row only for Markdown tabs', async () => {
    const store = await render();
    await store.loadManifest();
    await store.select('/agent/AGENTS.md');
    await tick();
    expect(button('Tag')).toBeTruthy();
    await store.select('/pimote.json');
    await tick();
    expect([...document.querySelectorAll('button')].some((node) => node.textContent?.trim() === 'Tag')).toBe(false);
  });

  it('keeps tag insertion reachable on mobile', async () => {
    const store = await render('mobile');
    await store.loadManifest();
    await store.select('/agent/AGENTS.md');
    await tick();
    button('Tag').click();
    await tick();
    expect(document.querySelector('input[aria-label="Tag name"]')).not.toBeNull();
    expect(button('Wrap')).toBeTruthy();
    await store.select('/pimote.json');
    await tick();
    expect([...document.querySelectorAll('button')].some((node) => node.textContent?.trim() === 'Tag')).toBe(false);
  });

  it.each(['desktop', 'mobile'] as const)('renders %s per-file actions in the approved location', async (viewport) => {
    const store = await render(viewport);
    await store.loadManifest();
    await store.select('/agent/AGENTS.md');
    await tick();
    expect(button('Save').disabled).toBe(true);
    store.edit('/agent/AGENTS.md', 'draft');
    await tick();
    const close = button(viewport === 'desktop' ? 'Cancel' : 'Close');
    const region = viewport === 'desktop' ? 'footer' : 'header';
    expect(close.closest(region)).not.toBeNull();
    expect(button('Save').closest(region)).not.toBeNull();
    expect(button('Save').disabled).toBe(false);
    close.click();
    await tick();
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('Discard unsaved changes?');
    button('Keep editing').click();
    await tick();
    expect(store.open).toBe(true);
    expect(store.hasDirtyDrafts()).toBe(true);
  });
});
