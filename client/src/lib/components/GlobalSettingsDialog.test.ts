// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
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

async function render(
  viewport: 'desktop' | 'mobile' = 'desktop',
  themeStore: ThemeStore | null = null,
  files = [
    { path: '/agent/AGENTS.md', label: 'AGENTS.md' },
    { path: '/config.json', label: 'config.json' },
  ],
) {
  const store = new GlobalSettingsStore(async (command) => {
    if (command.type === 'get_global_settings') {
      return {
        id: '1',
        success: true,
        data: { files },
      };
    }
    return { id: '1', success: true, data: { path: '/agent/AGENTS.md', exists: command.type === 'file_get' && command.path !== '/config.json', content: '' } };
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
  const item = [...document.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-item"]')].find((node) => node.textContent?.trim().startsWith(label));
  if (!item) {
    throw new Error(`Missing settings pane: ${label}`);
  }
  item.click();
  await tick();
}

describe('Settings dialog rendering', () => {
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

  it('renders desktop tabs, dirty state, and a missing-file creation hint without a visible Settings title', async () => {
    const store = await render();
    await store.loadManifest();
    await store.select('/agent/AGENTS.md');
    store.edit('/agent/AGENTS.md', 'draft');
    await tick();
    const tabs = document.querySelector('[aria-label="Settings files"]');
    expect(tabs?.textContent).toContain('AGENTS.md');
    expect(tabs?.textContent).toContain('config.json');
    expect(tabs?.textContent).toMatch(/unsaved|\*/i);
    expect([...document.querySelectorAll('h1,h2,h3')].some((node) => node.textContent?.trim() === 'Settings')).toBe(false);
    await store.select('/config.json');
    await tick();
    expect(document.querySelector('[role="dialog"]')?.textContent).toMatch(/new file|created.*sav|sav.*creat/i);
  });

  it.each(['Appearance', 'User', 'Apps', 'config.json'])('reopens on the %s pane', async (label) => {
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

  it('constrains the Appearance pane inside the scrollable dialog body', async () => {
    const store = await render('mobile', createThemeStore());
    await store.loadManifest();
    await choosePane('Appearance');
    expect(document.querySelector('[role="tabpanel"][aria-label="Appearance"]')).not.toBeNull();
    const body = document.querySelector<HTMLElement>('[role="dialog"] form > div.min-h-0.flex-1.overflow-hidden');
    expect(body?.classList.contains('flex')).toBe(true);
    expect(body?.classList.contains('flex-col')).toBe(true);
  });

  it('keeps the desktop tab strip to four files plus an overflow menu', async () => {
    const files = [
      { path: '/one.json', label: 'one.json' },
      { path: '/two.json', label: 'two.json' },
      { path: '/three.json', label: 'three.json' },
      { path: '/four.json', label: 'four.json' },
      { path: '/five.json', label: 'five.json' },
      { path: '/six.json', label: 'six.json' },
    ];
    const directFileCount = 4;
    const store = await render('desktop', null, files);
    await store.loadManifest();
    await tick();

    const tabs = document.querySelector('[aria-label="Settings files"]');
    expect(tabs?.textContent).toContain(files[directFileCount - 1].label);
    expect(tabs?.textContent).not.toContain(files[directFileCount].label);

    const more = document.querySelector<HTMLButtonElement>('button[aria-label^="More settings files"]');
    expect(more).not.toBeNull();
    more?.click();
    await tick();
    await tick();
    const menuItems = [...document.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-item"]')];
    const items = menuItems.map((item) => item.textContent?.trim());
    expect(items).toEqual(expect.arrayContaining(files.slice(directFileCount).map((file) => file.label)));
    const selectedFile = files[directFileCount];
    menuItems.find((item) => item.textContent?.trim() === selectedFile.label)?.click();
    await tick();
    expect(store.activePath).toBe(selectedFile.path);
    expect(more?.getAttribute('aria-label')).toContain(`current ${selectedFile.label}`);
    button('User').click();
    await tick();
    expect(more?.getAttribute('aria-label')).toBe('More settings files');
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
    expect(trigger?.textContent).toContain('*');
    expect(trigger?.getAttribute('aria-label')).toContain('unsaved changes');
  });

  it('shows the Tag row only for Markdown tabs', async () => {
    const store = await render();
    await store.loadManifest();
    await store.select('/agent/AGENTS.md');
    await tick();
    expect(button('Tag')).toBeTruthy();
    await store.select('/config.json');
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
    await store.select('/config.json');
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
