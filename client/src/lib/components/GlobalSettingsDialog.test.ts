// @vitest-environment jsdom
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import { fromStore, writable } from 'svelte/store';
import type { GlobalSettingsFile } from '@pimote/shared';
import { defaultAdvanceDelay } from '@pimote/shared';
import { drainBodyScrollLockCleanup } from '../../test/bits-ui-cleanup.js';
import { resolvedTheme } from '../../../../shared/test/theme-fixtures.js';
import GlobalSettingsDialog from './GlobalSettingsDialog.svelte';
import { GlobalSettingsStore } from '../stores/global-settings.svelte.js';
import { ThemeStore } from '../stores/theme-store.svelte.js';
import { serverCapabilities } from '../stores/server-capabilities.svelte.js';
import { userIdentity } from '../stores/user-identity.svelte.js';
import { connection } from '../stores/connection.svelte.js';
import { conversationRegistry } from '../stores/conversation-registry.svelte.js';
import { handleError } from '../../hooks.client.js';
import { clearBrowserError } from '../browser-error-report.js';
import { phone } from '../phone.svelte.js';
import type { PhoneSettings } from '../phone-settings.js';

import { goto } from '$app/navigation';
import { page } from '$app/state';

vi.mock('$app/state', async () => {
  const { fromStore, writable } = await import('svelte/store');
  const route = fromStore(writable({}));
  return {
    page: {
      get url() {
        return new URL(location.href);
      },
      get state() {
        return route.current;
      },
      set state(value) {
        route.current = value;
      },
    },
  };
});

function syncHistory() {
  Object.assign(page, { state: history.state ?? {} });
}

beforeEach(() => {
  history.replaceState({}, '', '/?keep=1');
  syncHistory();
  window.addEventListener('popstate', syncHistory);
  vi.mocked(goto).mockImplementation(async (url, options) => {
    history.pushState(options?.state, '', url);
    syncHistory();
  });
});

const rotation = vi.hoisted(() => ({ snapshot: { autoAdvance: false }, act: vi.fn(async () => true) }));
vi.mock('../stores/rotation.svelte.js', () => ({ rotation }));

let component: ReturnType<typeof mount> | undefined;
afterEach(async () => {
  if (component) {
    await unmount(component);
  }
  component = undefined;
  window.removeEventListener('popstate', syncHistory);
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
  const found = [...document.querySelectorAll('button')].find((node) => (node.getAttribute('aria-label') ?? node.textContent?.trim()) === text);
  if (!found) {
    throw new Error(`Missing button: ${text}`);
  }
  return found;
}

async function choosePane(label: string): Promise<void> {
  control(label).click();
  await tick();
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

describe('Android settings', () => {
  const device: PhoneSettings = {
    user: 'user',
    current: true,
    access: 'network',
    siteCalls: false,
    notifications: false,
    permission: false,
    notificationStatus: 'Off',
    watch: 'Watch connected',
  };

  const snapshot = fromStore(writable<PhoneSettings | null>(null));
  beforeEach(() => {
    const settings = vi.spyOn(phone, 'settings', 'get').mockImplementation(() => snapshot.current);
    const open = vi.spyOn(phone, 'open').mockReturnValue(true);
    return () => {
      settings.mockRestore();
      open.mockRestore();
      snapshot.current = null;
    };
  });

  it('only offers phone settings in a connected app and follows Android’s notification state without saving a web draft', async () => {
    const store = await render('mobile');
    await store.loadManifest();
    expect(document.querySelector('[aria-label="This phone"]')).toBeNull();
    snapshot.current = device;
    await fill('Search settings', 'watch');
    await choosePane('This phone');
    expect(document.querySelector('header')?.textContent).not.toContain('Save');
    expect(button('Android notification settings').textContent).toContain('Not allowed');
    button('Conversation alerts').click();
    expect(phone.open).toHaveBeenCalledWith('settings.notifications', { enabled: true });
    await tick();
    expect(button('Conversation alerts').getAttribute('aria-checked')).toBe('false');
    snapshot.current = { ...device, notifications: true, permission: true, notificationStatus: 'Subscribed' };
    await tick();
    expect(button('Conversation alerts').getAttribute('aria-checked')).toBe('true');
    expect(document.body.textContent).toContain('Subscribed');
    expect(button('Sync watch').textContent).toContain(device.watch);
    button('Android notification settings').click();
    button('Sync watch').click();
    snapshot.current = { ...device, watch: 'Syncing…' };
    await tick();
    expect(button('Sync watch').textContent).toContain('Syncing…');
    button('Drive').click();
    expect(vi.mocked(phone.open).mock.calls.map(([action]) => action)).toEqual(expect.arrayContaining(['settings.permission', 'settings.watch', 'settings.drive']));
    expect(store.hasDirtyDrafts()).toBe(false);
    snapshot.current = null;
    await vi.waitFor(() => expect(button('User')).toBeTruthy());
    expect(document.querySelector('[aria-label="This phone"]')).toBeNull();
  });

  it('keeps server and sign-in actions available when profiles differ or access expires', async () => {
    snapshot.current = { ...device, user: 'other' };
    const store = await render('mobile');
    await store.loadManifest();
    await choosePane('This phone');
    expect(document.body.textContent).toContain('other');
    expect(button('Conversation alerts').disabled).toBe(true);
    expect(document.querySelector('[aria-label="Drive"]')).toBeNull();
    button('Servers and profiles').click();
    snapshot.current = { ...device, access: 'signedOut', notifications: true };
    await tick();
    button('Conversation alerts').click();
    expect(phone.open).toHaveBeenCalledWith('settings.notifications', { enabled: false });
    snapshot.current = { ...device, access: 'signedOut' };
    await tick();
    expect(button('Conversation alerts').disabled).toBe(true);
    expect(document.querySelector('[aria-label="Sync watch"]')).toBeNull();
    button('Sign in').click();
    expect(vi.mocked(phone.open).mock.calls.map(([action]) => action)).toEqual(expect.arrayContaining(['settings.servers', 'settings.signIn']));
  });

  it('updates access and call controls from the phone without opening a profile page', async () => {
    snapshot.current = device;
    const store = await render('mobile');
    await store.loadManifest();
    await choosePane('This phone');
    expect(button('Sign in').textContent).toContain('network access');
    expect(document.querySelector('[aria-label="Reset call permission"]')).toBeNull();
    button('Open in browser').click();
    snapshot.current = { ...device, access: 'signedIn', siteCalls: true };
    await tick();
    button('Reset call permission').click();
    button('Sign out').click();
    expect(vi.mocked(phone.open).mock.calls.map(([action]) => action)).toEqual(['settings.browser', 'settings.resetCalls', 'settings.signOut']);
  });

  it('uses native profile and watch pages on older phones', async () => {
    snapshot.current = { ...device, siteCalls: undefined };
    const store = await render('mobile');
    await store.loadManifest();
    await choosePane('This phone');
    button('Calls and alerts').click();
    button('Watch').click();
    expect(vi.mocked(phone.open).mock.calls.map(([action]) => action)).toEqual(['settings.profile', 'settings.watch']);
  });
});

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
    await fill('Search settings', 'speechmuxSignalUrl');
    await fill('Signalling URL', 'wss://example.org');
    await fill('Search settings', 'defaultVoiceModel');
    await fill('Voice model', 'local/v1:low');
    await fill('Search settings', '');
    button('Edit advanced settings in JSON').click();
    await tick();
    expect(disk.get('/pimote.json')).toBe(original);
    const draft = store.files.find((file) => file.path === '/pimote.json')!.draft;
    expect(draft).toContain('9007199254740993');
    expect(JSON.parse(draft)).toEqual({
      ...JSON.parse(original),
      defaultTheme: 'pimote/light',
      updateCheck: false,
      defaultVoiceModel: 'local/v1:low',
      voice: { custom: true, speechmuxSignalUrl: 'wss://example.org' },
    });
    store.edit('/pimote.json', draft.replace('/repos', '/new'));
    button('Return to form').click();
    await tick();
    expect(control('Scan roots 1').value).toBe('/new');
    button('Save').click();
    await tick();
    expect(disk.get('/pimote.json')).toBe(draft.replace('/repos', '/new'));
    await vi.waitFor(() => expect(button('Save').disabled).toBe(true));
  });

  it('saves the model and effort only in Pimote alongside independent Pi controls', async () => {
    const disk = new Map([['/pimote.json', '{"roots":["/projects"]}']]);
    const store = await render('mobile', null, builtIns, disk);
    await store.loadManifest();
    await choosePane('Configuration');
    control('Default model').click();
    await tick();
    await tick();
    const model = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((node) => node.textContent?.includes('Model One'));
    expect(model).toBeDefined();
    model!.click();
    await tick();
    expect(document.querySelector('[aria-label="Default provider"]')).toBeNull();
    await choose('Default effort', 'Extra high');
    await choose('Steering messages', 'All at once');
    control('Automatic compaction').click();
    await fill('Context reserve', '32000');
    button('Save').click();
    await tick();
    expect(JSON.parse(disk.get('/pimote.json')!).defaultModel).toEqual({ harnessId: 'pi', provider: 'local', modelId: 'v1', thinkingLevel: 'xhigh' });
    expect(JSON.parse(disk.get('/agent/settings.json')!)).toEqual({
      steeringMode: 'all',
      compaction: { enabled: false, reserveTokens: 32_000 },
    });
  });

  it('keeps Pi terminal preferences out of Configuration and preserves them on save', async () => {
    const preferences = { tuiMode: 'regular', hideThinkingBlock: true, terminal: { showImages: false } };
    const disk = new Map([['/agent/settings.json', JSON.stringify(preferences)]]);
    const store = await render('desktop', null, builtIns, disk);
    await store.loadManifest();
    await tick();
    expect(document.body.textContent).not.toContain('Terminal mode');
    expect(document.body.textContent).not.toContain('Hide thinking blocks');
    expect(document.body.textContent).not.toContain('Show inline images');
    control('Resize images').click();
    await tick();
    button('Save').click();
    await tick();
    expect(JSON.parse(disk.get('/agent/settings.json')!)).toEqual({ ...preferences, images: { autoResize: false } });
  });

  it('keeps a malformed file in JSON and leaves custom Pi values alone when the form is used', async () => {
    const disk = new Map([['/agent/settings.json', 'not JSON']]);
    const store = await render('desktop', null, builtIns, disk);
    await store.loadManifest();
    await store.select('/agent/settings.json');
    await tick();
    expect(button('Return to form')).toBeTruthy();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Invalid JSON');
    const custom = { packages: [{ source: 'npm:example', extensions: [] }], retry: { provider: { future: 1, maxRetries: 3 } }, transport: 'future', terminal: null };
    store.edit('/agent/settings.json', JSON.stringify(custom));
    await tick();
    button('Return to form').click();
    await tick();
    expect(document.querySelector('[aria-label="Transport"]')).toBeNull();
    expect(button('Edit in JSON')).toBeTruthy();
    control('Reset Provider retries to default').click();
    await tick();
    button('Save').click();
    await tick();
    expect(JSON.parse(disk.get('/agent/settings.json')!)).toEqual({ ...custom, retry: { provider: { future: 1 } } });
  });

  it('validates scan roots and numeric limits across filtering, then reverts only Configuration', async () => {
    const store = await render();
    await store.loadManifest();
    button('Add scan root').click();
    await tick();
    expect(button('Save').disabled).toBe(true);
    await fill('Scan roots 2', '/second');
    expect(button('Save').disabled).toBe(false);
    await fill('HTTP port', '65536');
    await fill('Search settings', 'theme');
    expect(button('Save').disabled).toBe(true);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('HTTP port');
    await fill('Search settings', '');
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
      if (command.type === 'open_conversation') {
        return { id: 'open', success: true, data: { conversationId: 'manager-test' } };
      }
      return { id: 'other', success: false };
    });
    try {
      await store.loadManifest();
      expect(send).not.toHaveBeenCalledWith({ type: 'get_integrations' });
      await choosePane('Integrations');
      await vi.waitFor(() => expect(document.body.textContent).toContain('1.2.3'));
      button(`${action} via Manager`).click();
      await vi.waitFor(() => expect(store.open).toBe(false));
      expect(send).toHaveBeenCalledWith({ type: 'open_conversation', workspacePath: '/manager' });
      expect(conversationRegistry.viewed?.draftText).toContain(request);
      expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message' }));
    } finally {
      conversationRegistry.removeConversationQuietly('manager-test');
      connection.ready = false;
      connection.managerRoot = null;
      send.mockRestore();
    }
  });

  it('keeps a browser exception available in mobile settings after a later navigation error', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const error = new TypeError('Could not render transcript');
    error.stack = 'TypeError: Could not render transcript\n    at render (https://example.test/_app/transcript.js:12:8)';
    try {
      await handleError({
        kind: 'unknown',
        error,
        event: {
          params: { conversationId: 'private-conversation' },
          route: { id: '/conversations/[conversationId]' },
          url: new URL('https://example.test/conversations/private-conversation?secret=1'),
        },
      });
      await handleError({
        kind: 'framework',
        error: { status: 404, message: 'Not found' },
        event: { params: {}, route: { id: null }, url: new URL('https://example.test/missing') },
      });

      const store = await render('mobile');
      await store.loadManifest();
      await choosePane('Browser diagnostics');
      const report = control('Browser diagnostics').querySelector('pre')?.textContent;
      expect(report).toContain('Pimote browser error (500)');
      expect(report).toContain('Route: /conversations/[conversationId]');
      expect(report).toContain('TypeError: Could not render transcript');
      expect(report).toContain('transcript.js:12:8');
      expect(report).not.toContain('private-conversation');
      expect(report).not.toContain('secret=1');
      button('Clear report').click();
      await tick();
      expect(document.body.textContent).toContain('No browser error report has been saved.');
    } finally {
      clearBrowserError();
      consoleError.mockRestore();
    }
  });

  it('loads read-only federation diagnostics on demand and refreshes the current routes', async () => {
    const status = {
      id: 'home-id',
      name: 'Home',
      peers: [
        { id: 'office-id', name: 'Office', connection: 'dial', online: true, share: 'local', shareManager: true, allowMessages: false, allowReshare: false, import: true },
        { id: 'studio-id', name: 'Studio', connection: 'listen', online: true, share: 'none', shareManager: false, allowMessages: true, allowReshare: false, import: true },
      ],
      origins: [
        { id: 'lab-id', name: 'Lab · a81c02', path: ['home-id', 'office-id', 'lab-id'], alternatives: [['home-id', 'studio-id', 'lab-id']] },
        { id: 'offline-id', name: 'Lab · f37b19', path: null, alternatives: [] },
      ],
      issues: ['Rejected path: repeated origin'],
    };
    const fetchStatus = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json(status))
      .mockResolvedValueOnce(Response.json({ ...status, peers: [], origins: [], issues: [] }));
    try {
      const store = await render();
      await store.loadManifest();
      expect(fetchStatus).not.toHaveBeenCalled();
      await choosePane('Federation');
      await vi.waitFor(() => expect(document.body.textContent).toContain('home-id'));
      expect(fetchStatus.mock.calls[0][0]).toBe('/_federation/status');
      expect(document.querySelector('footer')?.textContent).not.toContain('Save');
      expect(control('Peers').textContent).toContain('Local only');
      expect(control('Peers').textContent).toContain('Nothing');
      const peers = control('Peers').querySelectorAll('section');
      expect(peers[0].textContent).toMatch(/Share Manager\s*On\s*Allow messages\s*Off/);
      expect(peers[1].textContent).toMatch(/Share Manager\s*Off\s*Allow messages\s*On/);
      expect(control('Origins').textContent).toContain('Home → Office → Lab · a81c02');
      expect(control('Origins').textContent).toContain('Home → Studio → Lab · a81c02');
      expect(control('Origins').textContent).toContain('Offline');
      expect(document.body.textContent).toContain(status.issues[0]);
      button('Refresh').click();
      await vi.waitFor(() => expect(control('Peers').textContent).toContain('No peers configured'));
      expect(document.body.textContent).not.toContain('lab-id');
      expect(document.body.textContent).not.toContain(status.issues[0]);
      button('Close').click();
      expect(store.open).toBe(false);
    } finally {
      fetchStatus.mockRestore();
    }
  });

  it('distinguishes a failed federation check from a disabled server on mobile', async () => {
    const fetchStatus = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('private details', { status: 500 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    try {
      const store = await render('mobile');
      await store.loadManifest();
      await choosePane('Federation');
      await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain('federation status'));
      expect(document.body.textContent).not.toContain('private details');
      button('Try again').click();
      await vi.waitFor(() => expect(document.body.textContent).toContain('Federation is disabled'));
      expect(document.querySelector('[role="alert"]')).toBeNull();
      expect(document.querySelector('header')?.textContent).not.toContain('Save');
    } finally {
      fetchStatus.mockRestore();
    }
  });

  it('previews a profile icon, saves it for the current user and restores the default', async ({ onTestFinished }) => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="8"/></svg>';
    let saved: string | null = null;
    const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => {
      const result = { id: '1', success: true };
      if (command.type === 'save_user_icon') {
        saved = command.svg;
      }
      if (command.type === 'get_user_icon' && saved) {
        return { ...result, data: btoa(saved) };
      }
      if (command.type === 'conversation_directory') {
        return { ...result, data: { agents: [], humans: [], teams: [], members: [], affinity: [], userIcons: saved ? { [userIdentity.connectionName]: 'revision' } : {} } };
      }
      if (command.type === 'list_users') {
        return { ...result, data: { users: [{ name: userIdentity.connectionName, conversationCount: 1 }] } };
      }
      return result;
    });
    onTestFinished(() => send.mockRestore());
    const store = await render();
    await store.loadManifest();
    await choosePane('User');
    const picker = control('Choose SVG icon');
    Object.defineProperty(picker, 'files', { value: [new File([svg], 'profile.svg', { type: 'image/svg+xml' })] });
    picker.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => expect(document.querySelector('img[alt="New icon"]')).not.toBeNull());
    expect(saved).toBeNull();
    expect(control('User name').disabled).toBe(true);
    button('Save').click();
    const icon = `img[src="data:image/svg+xml;base64,${btoa(svg)}"]`;
    await vi.waitFor(() => expect(document.querySelector('button[aria-pressed="true"] ' + icon)).not.toBeNull());
    expect(saved).toBe(svg);
    button('Reset to default').click();
    await tick();
    button('Save').click();
    await vi.waitFor(() => expect(document.querySelector(icon)).toBeNull());
    expect(saved).toBeNull();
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

  it('validates the desktop transcript limit and remembers it when switching to full width', async () => {
    const store = await render();
    await store.loadManifest();
    await choosePane('User');
    const label = 'Transcript width in pixels';
    expect(control(label).value).toBe('852');
    await fill(label, '0');
    expect(button('Save').disabled).toBe(true);
    await fill(label, '1200');
    expect(button('Save').disabled).toBe(false);
    button('Use all available space').click();
    await tick();
    expect(control(label).disabled).toBe(true);
    button('Save').click();
    await tick();
    expect(rotation.act).toHaveBeenLastCalledWith({ op: 'preferences', transcriptWidth: { pixels: 1200, fullWidth: true } });
  });

  it('saves the work queue display order independently of Auto-advance', async () => {
    const store = await render();
    await store.loadManifest();
    await choosePane('User');
    const position = button('Highest priority at top');
    expect(position.getAttribute('aria-checked')).toBe('false');
    position.click();
    await tick();
    expect(position.getAttribute('aria-checked')).toBe('true');
    expect(control('User name').disabled).toBe(true);
    button('Save').click();
    await tick();
    expect(rotation.act).toHaveBeenLastCalledWith({ op: 'preferences', queuePriorityPosition: 'top' });
  });

  it('guards an unsaved profile edit even after navigating to another pane', async () => {
    const store = await render();
    await store.loadManifest();
    button('User').click();
    await tick();
    button('Auto-advance').click();
    await tick();
    await choosePane('Configuration');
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

  it('opens Configuration by default on desktop and keeps other drafts visible', async () => {
    const store = await render();
    await store.loadManifest();
    expect(control('Default model')).toBeTruthy();
    expect(control('Scan roots 1')).toBeTruthy();
    await choosePane('Instructions');
    store.edit('/agent/AGENTS.md', 'draft');
    await choosePane('Configuration');
    expect(document.querySelector('[aria-label="Settings pages"]')?.textContent).toContain('Unsaved changes');
    expect(button('Save').disabled).toBe(true);
  });

  it('uses browser Back and Forward for fullscreen pages and protects drafts on exit', async () => {
    const store = await render('mobile');
    await store.loadManifest();
    await choosePane('Configuration');
    await fill('App name', 'local draft');
    history.back();
    await vi.waitFor(() => expect(control('Configuration').textContent).toContain('Unsaved changes'));
    history.forward();
    await vi.waitFor(() => expect(control('App name').value).toBe('local draft'));
    button('Settings').click();
    await vi.waitFor(() => expect(button('Done')).toBeTruthy());
    history.back();
    await vi.waitFor(() => expect(button('Keep editing')).toBeTruthy());
    button('Keep editing').click();
    await tick();
    await choosePane('Configuration');
    expect(control('App name').value).toBe('local draft');
    expect(location.search).toBe('?keep=1');
  });

  it('cancels a local preview on Back and reopens on the mobile list', async () => {
    const themes = createThemeStore();
    themes.catalog = { revision: 1, defaultThemeId: 'pimote/dark', themes: [resolvedTheme('pimote/dark', 'Dark'), resolvedTheme('pimote/light', 'Light')], diagnostics: [] };
    const store = await render('mobile', themes);
    await store.loadManifest();
    await fill('Search settings', 'appearance');
    await choosePane('User');
    control('Light').click();
    await tick();
    expect(themes.activeTheme?.id).toBe('pimote/light');
    history.back();
    await vi.waitFor(() => expect(themes.activeTheme?.id).toBe('pimote/dark'));
    history.back();
    await vi.waitFor(() => expect(store.open).toBe(false));
    await store.loadManifest();
    expect(control('User')).toBeTruthy();
    expect(control('Configuration')).toBeTruthy();
  });

  it('saves the server theme, a list of scan roots and Pi settings together without previewing on this profile', async () => {
    const themes = createThemeStore();
    themes.catalog = {
      revision: 1,
      defaultThemeId: 'pimote/dark',
      themes: [resolvedTheme('pimote/dark', 'Dark'), resolvedTheme('ext/night', 'Night', 'extension')],
      diagnostics: [],
    };
    const disk = new Map([['/pimote.json', '{"roots":["/projects"]}']]);
    const store = await render('mobile', themes, builtIns, disk);
    await store.loadManifest();
    await fill('Search settings', 'default theme');
    await choosePane('Configuration');
    control('Night').click();
    await tick();
    expect(control('Night').getAttribute('aria-pressed')).toBe('true');
    expect(themes.isPreviewing).toBe(false);
    await fill('Search configuration', '');
    button('Add scan root').click();
    await tick();
    await fill('Scan roots 2', '/src,work');
    await fill('Search configuration', 'steering');
    await choose('Steering messages', 'All at once');
    button('Save').click();
    await vi.waitFor(() => expect(control('User')).toBeTruthy());
    expect(JSON.parse(disk.get('/pimote.json')!)).toEqual({ roots: ['/projects', '/src,work'], defaultTheme: 'ext/night' });
    expect(JSON.parse(disk.get('/agent/settings.json')!)).toEqual({ steeringMode: 'all' });
  });

  it('keeps only the failed configuration draft pending after a partial save', async () => {
    const disk = new Map([['/pimote.json', '{"roots":["/projects"]}']]);
    const store = await render('mobile', null, builtIns, disk);
    await store.loadManifest();
    await choosePane('Configuration');
    await fill('App name', 'New name');
    await choose('Steering messages', 'All at once');
    const write = vi.spyOn(disk, 'set').mockImplementationOnce(() => {
      throw new Error('Read only');
    });
    button('Save').click();
    await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain('Read only'));
    const failedPath = write.mock.calls[0][0];
    expect(store.files.filter((file) => file.dirty).map((file) => file.path)).toEqual([failedPath]);
    write.mockClear();
    button('Save').click();
    await vi.waitFor(() => expect(control('Configuration')).toBeTruthy());
    expect(write.mock.calls.map(([path]) => path)).toEqual([failedPath]);
    expect(JSON.parse(disk.get('/pimote.json')!).appName).toBe('New name');
    expect(JSON.parse(disk.get('/agent/settings.json')!).steeringMode).toBe('all');
  });

  it('keeps contributed files separate even when they share built-in names', async () => {
    const file = { path: '/custom/settings.json', label: 'custom/settings.json' };
    const store = await render('desktop', null, [...builtIns, file]);
    await store.loadManifest();
    await choosePane(file.label);
    expect(store.activePath).toBe(file.path);
    expect(document.querySelector('[aria-label="Thinking level"]')).toBeNull();
    store.edit(file.path, 'not JSON');
    await tick();
    button('Save').click();
    await tick();
    expect(store.hasDirtyDrafts()).toBe(false);
  });

  it('reaches every settings pane from the mobile list', async () => {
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

    await choosePane('six.json');
    expect(store.activePath).toBe('/six.json');
    store.edit('/six.json', 'draft');
    await tick();
    button('Settings').click();
    await vi.waitFor(() => expect(control('six.json').textContent).toContain('Unsaved changes'));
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
    await choosePane('Instructions');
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
    await choosePane('Instructions');
    expect(button('Save').disabled).toBe(true);
    store.edit('/agent/AGENTS.md', 'draft');
    await tick();
    const close = button(viewport === 'desktop' ? 'Cancel' : 'Settings');
    const region = viewport === 'desktop' ? 'footer' : 'header';
    expect(close.closest(region)).not.toBeNull();
    expect(button('Save').closest(region)).not.toBeNull();
    expect(button('Save').disabled).toBe(false);
    close.click();
    await tick();
    if (viewport === 'mobile') {
      await vi.waitFor(() => expect(button('Done')).toBeTruthy());
      button('Done').click();
      await tick();
    }
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('Discard unsaved changes?');
    button('Keep editing').click();
    await tick();
    expect(store.open).toBe(true);
    expect(store.hasDirtyDrafts()).toBe(true);
  });
});
