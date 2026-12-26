// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import { DEFAULT_CROSS_HARNESS_COMPACTION_PROMPT, LEGACY_SESSION_FEATURES } from '@pimote/shared';
import type { GlobalSettingsFile, PimoteCommand, SessionHarnessDescriptor } from '@pimote/shared';
import { commandStore } from '#lib/stores/command-store.svelte.js';
import { connection } from '#lib/stores/connection.svelte.js';
import { GlobalSettingsStore } from '#lib/stores/global-settings.svelte.js';
import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
import { configurationDocuments } from '#lib/settings/document.js';
import SettingsForm from '#lib/settings/SettingsForm.svelte';
import { drainBodyScrollLockCleanup } from '../../test/bits-ui-cleanup.js';
import InputBar from './InputBar.svelte';

class TestResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const harnessesFixture: Array<SessionHarnessDescriptor> = [
  {
    id: 'pi',
    label: 'Pi',
    icon: 'pi',
    default: true,
    models: [
      { provider: 'anthropic', id: 'claude-sonnet-4', name: 'Claude Sonnet 4' },
      { provider: 'openai', id: 'gpt-4.1', name: 'GPT-4.1' },
    ],
  },
  {
    id: 'claude',
    label: 'Claude',
    icon: 'claude',
    models: [
      { provider: 'anthropic', id: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
      { provider: 'anthropic', id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
    ],
  },
  {
    id: 'antigravity',
    label: 'Antigravity',
    icon: 'antigravity',
    models: [
      { provider: 'google', id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
      { provider: 'anthropic', id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' },
    ],
  },
];

const mounted: Array<ReturnType<typeof mount>> = [];

beforeEach(() => {
  globalThis.ResizeObserver ??= TestResizeObserver as unknown as typeof ResizeObserver;
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }));
  Element.prototype.scrollIntoView ??= () => {};
  connection.ready = true;
  sessionRegistry.addSession('root', '/workspace/root', 'root');
  sessionRegistry.switchTo('root');
  serverCapabilities.handleEvent({
    type: 'server_capabilities',
    voice: false,
    tagSnippets: [],
    harnesses: harnessesFixture,
  });
});

afterEach(async () => {
  for (const component of mounted.splice(0)) {
    await unmount(component);
  }
  connection.ready = false;
  commandStore.clear();
  serverCapabilities.handleEvent({ type: 'server_capabilities', voice: false, tagSnippets: [] });
  sessionRegistry.sessions = {};
  sessionRegistry.viewedSessionId = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  await drainBodyScrollLockCleanup();
});

async function mountInputBar(): Promise<HTMLElement> {
  const target = document.createElement('div');
  document.body.append(target);
  mounted.push(mount(InputBar, { target }));
  await tick();
  return target;
}

function findButtonByText(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return [...root.querySelectorAll('button')].find((button) => button.textContent?.trim() === text);
}

function menuItems(): Array<HTMLElement> {
  return [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')];
}

function findMenuItem(text: string): HTMLElement | undefined {
  return menuItems().find((item) => item.textContent?.trim() === text);
}

async function typeIntoInput(input: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void> {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await tick();
}

async function submitComposer(target: HTMLElement, text: string): Promise<HTMLTextAreaElement> {
  const textarea = target.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!;
  await typeIntoInput(textarea, text);
  const sendBtn = target.querySelector<HTMLButtonElement>('button[title="Send"], button[title="Steer"]')!;
  sendBtn.click();
  for (let i = 0; i < 8; i++) {
    await tick();
  }
  return textarea;
}

describe('flattened multi-harness ModelPicker and SwitchHarnessDialog', () => {
  it('renders Pi, Claude, and Antigravity models with HarnessIcon SVGs in one searchable dropdown and filters across all harnesses', async () => {
    const session = sessionRegistry.viewed!;
    session.harnessId = 'pi';
    session.harnessLabel = 'Pi';
    session.model = { provider: 'anthropic', id: 'claude-sonnet-4', name: 'Claude Sonnet 4' };
    vi.spyOn(connection, 'send').mockImplementation(async (command) => {
      if (command.type === 'get_available_models') {
        return { id: 'list', success: true, data: { models: harnessesFixture[0].models } };
      }
      return { id: 'ack', success: true };
    });

    const target = await mountInputBar();
    const trigger = findButtonByText(target, 'Claude Sonnet 4');
    expect(trigger).toBeDefined();
    // Pi trigger mark (π glyph path).
    expect(trigger!.querySelector('svg path[d="M5 7h14"]')).not.toBeNull();

    trigger!.click();
    await vi.waitFor(() => expect(findMenuItem('Gemini 2.5 Pro')).toBeDefined());

    const visibleNames = () => menuItems().map((item) => item.textContent?.trim());
    expect(visibleNames()).toEqual(['Claude Sonnet 4', 'GPT-4.1', 'Claude Opus 4.6', 'Claude Sonnet 4.6', 'Gemini 2.5 Pro', 'Claude Sonnet 4.5']);

    // Verify all three harness group headings carry distinct HarnessIcon SVGs.
    const menu = document.body.querySelector('[role="menu"]')!;
    expect(menu.querySelector('svg path[d="M5 7h14"]')).not.toBeNull();
    expect(menu.querySelector('svg[stroke="var(--harness-claude)"]')).not.toBeNull();
    expect(menu.querySelector('svg[stroke="var(--harness-antigravity, var(--primary))"]')).not.toBeNull();

    // Filtering narrows across all three harnesses simultaneously.
    const filterInput = document.body.querySelector<HTMLInputElement>('input[aria-label="Filter models"]')!;
    await typeIntoInput(filterInput, 'sonnet');
    expect(visibleNames()).toEqual(['Claude Sonnet 4', 'Claude Sonnet 4.6', 'Claude Sonnet 4.5']);

    await typeIntoInput(filterInput, 'gemini');
    expect(visibleNames()).toEqual(['Gemini 2.5 Pro']);

    await typeIntoInput(filterInput, '');
    expect(visibleNames()).toHaveLength(6);
  });

  it('calls set_model immediately without opening a dialog when selecting another model on the active harness', async () => {
    const session = sessionRegistry.viewed!;
    session.harnessId = 'pi';
    session.harnessLabel = 'Pi';
    session.model = { provider: 'anthropic', id: 'claude-sonnet-4', name: 'Claude Sonnet 4' };
    session.messages = [{ role: 'user', content: [{ type: 'text', text: 'Existing conversation' }] }];
    session.messageKeys = ['m1'];

    const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => {
      if (command.type === 'get_available_models') {
        return { id: 'list', success: true, data: { models: harnessesFixture[0].models } };
      }
      if (command.type === 'set_model') {
        sessionRegistry.handleEvent({
          type: 'session_settings_changed',
          sessionId: 'root',
          model: { provider: 'openai', id: 'gpt-4.1', name: 'GPT-4.1' },
          thinkingLevel: 'medium',
          availableThinkingLevels: ['off', 'medium', 'high'],
          autoCompactionEnabled: true,
        });
        return { id: 'set', success: true };
      }
      return { id: 'ack', success: true };
    });

    const target = await mountInputBar();
    findButtonByText(target, 'Claude Sonnet 4')!.click();
    await vi.waitFor(() => expect(findMenuItem('GPT-4.1')).toBeDefined());
    findMenuItem('GPT-4.1')!.click();

    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ type: 'set_model', sessionId: 'root', provider: 'openai', modelId: 'gpt-4.1' }));
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'switch_harness' }));
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    await vi.waitFor(() => expect(findButtonByText(target, 'GPT-4.1')).toBeDefined());
  });

  it('calls switch_harness immediately without a dialog when switching harnesses on an empty draft', async () => {
    const session = sessionRegistry.viewed!;
    session.harnessId = 'pi';
    session.harnessLabel = 'Pi';
    session.model = { provider: 'anthropic', id: 'claude-sonnet-4', name: 'Claude Sonnet 4' };

    const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => {
      if (command.type === 'get_available_models') {
        return { id: 'list', success: true, data: { models: harnessesFixture[0].models } };
      }
      if (command.type === 'switch_harness') {
        return {
          id: 'sw',
          success: true,
          data: {
            sessionId: 'root',
            harnessId: 'antigravity',
            harnessLabel: 'Antigravity',
            model: { provider: 'google', id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
          },
        };
      }
      return { id: 'ack', success: true };
    });

    const target = await mountInputBar();
    findButtonByText(target, 'Claude Sonnet 4')!.click();
    await vi.waitFor(() => expect(findMenuItem('Gemini 2.5 Pro')).toBeDefined());
    findMenuItem('Gemini 2.5 Pro')!.click();

    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith({
        type: 'switch_harness',
        sessionId: 'root',
        harnessId: 'antigravity',
        provider: 'google',
        modelId: 'gemini-2.5-pro',
      }),
    );
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    await vi.waitFor(() => expect(session.harnessId).toBe('antigravity'));
    expect(session.model?.id).toBe('gemini-2.5-pro');
  });

  it('opens SwitchHarnessDialog pre-filled with the default compaction prompt on a non-empty session, supports editing and Reset default, and submits switch_harness', async () => {
    const session = sessionRegistry.viewed!;
    session.harnessId = 'pi';
    session.harnessLabel = 'Pi';
    session.model = { provider: 'anthropic', id: 'claude-sonnet-4', name: 'Claude Sonnet 4' };
    session.messages = [{ role: 'user', content: [{ type: 'text', text: 'Implement OAuth flow' }] }];
    session.messageKeys = ['m1'];

    const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => {
      if (command.type === 'get_available_models') {
        return { id: 'list', success: true, data: { models: harnessesFixture[0].models } };
      }
      if (command.type === 'switch_harness') {
        return {
          id: 'sw',
          success: true,
          data: {
            sessionId: 'root',
            harnessId: 'claude',
            harnessLabel: 'Claude',
            model: { provider: 'anthropic', id: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
          },
        };
      }
      return { id: 'ack', success: true };
    });

    const target = await mountInputBar();
    findButtonByText(target, 'Claude Sonnet 4')!.click();
    await vi.waitFor(() => expect(findMenuItem('Claude Opus 4.6')).toBeDefined());
    findMenuItem('Claude Opus 4.6')!.click();

    await vi.waitFor(() => expect(document.body.querySelector('[role="dialog"]')).not.toBeNull());
    const dialog = document.body.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Switch to Claude');
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'switch_harness' }));

    const promptTextarea = dialog.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(promptTextarea.value).toBe(DEFAULT_CROSS_HARNESS_COMPACTION_PROMPT);
    expect(findButtonByText(dialog, 'Reset default')).toBeUndefined();

    // Edit and verify Reset default restores the default prompt.
    await typeIntoInput(promptTextarea, 'Temporary draft prompt');
    const resetBtn = findButtonByText(dialog, 'Reset default');
    expect(resetBtn).toBeDefined();
    resetBtn!.click();
    await tick();
    expect(promptTextarea.value).toBe(DEFAULT_CROSS_HARNESS_COMPACTION_PROMPT);
    expect(findButtonByText(dialog, 'Reset default')).toBeUndefined();

    // Edit again and submit.
    await typeIntoInput(promptTextarea, 'Keep OAuth decisions and failing tests');
    findButtonByText(dialog, 'Switch & compact')!.click();

    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith({
        type: 'switch_harness',
        sessionId: 'root',
        harnessId: 'claude',
        provider: 'anthropic',
        modelId: 'claude-opus-4-6',
        compactionPrompt: 'Keep OAuth decisions and failing tests',
      }),
    );
    await vi.waitFor(() => expect(document.body.querySelector('[role="dialog"]')).toBeNull());
    expect(session.harnessId).toBe('claude');
    expect(session.model?.id).toBe('claude-opus-4-6');
  });
});

describe('slash commands (/compact, /handoff) and external harness logo badges', () => {
  it('shows /compact, /handoff, and /tree in Pi mode with zero harness-icon annotations and handles /new cleanly', async () => {
    const session = sessionRegistry.viewed!;
    session.harnessId = 'pi';
    session.harnessLabel = 'Pi';
    session.features = [...LEGACY_SESSION_FEATURES, 'pimoteNewSession', 'manualCompaction', 'switchHarness', 'handoff'];
    commandStore.setCommands('root', [
      { name: 'compact', description: 'Manually compact the session context', hasArgCompletions: false },
      { name: 'tree', description: 'Navigate session history tree', hasArgCompletions: false },
      { name: 'new', description: 'Start a new session', hasArgCompletions: false },
    ]);

    const sent: Array<PimoteCommand> = [];
    vi.spyOn(connection, 'send').mockImplementation(async (command) => {
      sent.push(command);
      if (command.type === 'open_session') {
        return { id: 'open', success: true, data: { sessionId: 'fresh-pi', workspacePath: '/workspace/root' } };
      }
      return { id: 'ack', success: true, data: {} };
    });

    const target = await mountInputBar();
    const textarea = target.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!;
    await typeIntoInput(textarea, '/');

    const commandButtons = [...target.querySelectorAll<HTMLButtonElement>('button')].filter((button) => button.querySelector('span.font-medium'));
    const byName = new Map(commandButtons.map((button) => [(button.querySelector('span.font-medium')?.textContent ?? '').trim(), button]));

    for (const expected of ['compact', 'handoff', 'tree']) {
      const button = byName.get(expected);
      expect(button, `expected /${expected} in Pi autocomplete`).toBeDefined();
      expect(button!.querySelector('svg')).toBeNull();
      expect(button!.querySelector('[aria-label$="command"]')).toBeNull();
    }

    // Submitting /new still replaces with a fresh session even though Pi's /new stays out of the list.
    await submitComposer(target, '/new');
    await vi.waitFor(() => expect(sent).toContainEqual(expect.objectContaining({ type: 'open_session', workspacePath: '/workspace/root' })));
  });

  it('shows native Pimote commands without badges and external Claude commands with the Claude HarnessIcon SVG (no text badge)', async () => {
    const session = sessionRegistry.viewed!;
    session.harnessId = 'claude';
    session.harnessLabel = 'Claude';
    session.features = ['cancel', 'pimoteNewSession', 'queuedPrompts', 'manualCompaction', 'switchHarness', 'handoff', 'promptCommands'];
    session.promptCommands = [
      { name: 'compact', description: 'Claude compact' },
      { name: 'handoff', description: 'Claude handoff' },
      { name: 'review', description: 'Review pull request' },
      { name: 'init', description: 'Initialize project instructions' },
    ];

    const target = await mountInputBar();
    const textarea = target.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!;
    await typeIntoInput(textarea, '/');

    const commandButtons = [...target.querySelectorAll<HTMLButtonElement>('button')].filter((button) => button.querySelector('span.font-medium'));
    const byName = new Map(commandButtons.map((button) => [(button.querySelector('span.font-medium')?.textContent ?? '').trim(), button]));

    for (const nativeName of ['compact', 'handoff', 'new']) {
      const button = byName.get(nativeName);
      expect(button, `expected native /${nativeName} in Claude autocomplete`).toBeDefined();
      expect(button!.querySelector('svg')).toBeNull();
      expect(button!.querySelector('[aria-label$="command"]')).toBeNull();
    }

    for (const externalName of ['review', 'init']) {
      const button = byName.get(externalName);
      expect(button, `expected external /${externalName} in Claude autocomplete`).toBeDefined();
      const badge = button!.querySelector('[aria-label="Claude command"]');
      expect(badge).not.toBeNull();
      expect(badge!.querySelector('svg[stroke="var(--harness-claude)"]')).not.toBeNull();
      expect(badge!.textContent?.trim()).toBe('');
      expect(button!.textContent).not.toContain('Claude');
    }
  });

  it('dispatches compact with customInstructions when submitting /compact on an external harness', async () => {
    const session = sessionRegistry.viewed!;
    session.harnessId = 'claude';
    session.harnessLabel = 'Claude';
    session.features = ['cancel', 'pimoteNewSession', 'manualCompaction', 'switchHarness', 'handoff', 'promptCommands'];
    session.promptCommands = [
      { name: 'compact', description: 'Claude compact' },
      { name: 'review', description: 'Review PR' },
    ];

    const sent: Array<PimoteCommand> = [];
    vi.spyOn(connection, 'send').mockImplementation(async (command) => {
      sent.push(command);
      return { id: 'c1', success: true, data: {} };
    });

    const target = await mountInputBar();
    await submitComposer(target, '/compact focus on auth');

    expect(sent).toContainEqual({
      type: 'compact',
      sessionId: 'root',
      customInstructions: 'focus on auth',
    });
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'prompt' }));
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'submit_chat_message' }));
  });

  it('opens HandoffDialog pre-filled on /handoff, defaults to current harness/model, allows switching target harness, and seeds composer draft when openInComposer is checked', async () => {
    const session = sessionRegistry.viewed!;
    session.harnessId = 'claude';
    session.harnessLabel = 'Claude';
    session.model = { provider: 'anthropic', id: 'claude-opus-4-6', name: 'Claude Opus 4.6' };
    session.features = ['cancel', 'pimoteNewSession', 'manualCompaction', 'switchHarness', 'handoff', 'promptCommands'];

    const sent: Array<PimoteCommand> = [];
    vi.spyOn(connection, 'send').mockImplementation(async (command) => {
      sent.push(command);
      if (command.type === 'handoff') {
        return {
          id: 'h1',
          success: true,
          data: {
            sessionId: 'handoff-2',
            workspacePath: '/workspace/root',
            harnessId: 'antigravity',
            draftText: 'Brief: build the auth layer using JWT tokens',
          },
        };
      }
      if (command.type === 'open_session') {
        return {
          id: 'o1',
          success: true,
          data: {
            sessionId: 'handoff-2',
            workspacePath: '/workspace/root',
            harnessId: 'antigravity',
            meta: {
              gitBranch: 'main',
              contextUsage: null,
              handedOffFrom: { sessionId: 'root', title: 'Auth planning' },
            },
          },
        };
      }
      return { id: 'ack', success: true, data: {} };
    });

    const target = await mountInputBar();
    const composerTextarea = await submitComposer(target, '/handoff build the auth layer');
    expect(composerTextarea.value).toBe('');

    await vi.waitFor(() => expect(document.body.querySelector('[role="dialog"]')).not.toBeNull());
    const dialog = document.body.querySelector('[role="dialog"]')!;
    expect(dialog.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('build the auth layer');

    const openInComposerCheckbox = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(openInComposerCheckbox.checked).toBe(true);

    // UnifiedModelPicker defaults to current harness + model and lists all harnesses.
    const modelTrigger = dialog.querySelector<HTMLButtonElement>('button[aria-label="Model"]')!;
    expect(modelTrigger.textContent?.trim()).toBe('Claude · Claude Opus 4.6');

    modelTrigger.click();
    await vi.waitFor(() => expect(findMenuItem('Gemini 2.5 Pro')).toBeDefined());
    expect(findMenuItem('Claude Sonnet 4')).toBeDefined();
    expect(findMenuItem('Claude Opus 4.6')).toBeDefined();
    findMenuItem('Gemini 2.5 Pro')!.click();
    await tick();
    expect(modelTrigger.textContent?.trim()).toBe('Antigravity · Gemini 2.5 Pro');

    findButtonByText(dialog, 'Create handoff')!.click();

    await vi.waitFor(() =>
      expect(sent).toContainEqual(
        expect.objectContaining({
          type: 'handoff',
          sessionId: 'root',
          prompt: 'build the auth layer',
          harnessId: 'antigravity',
          provider: 'google',
          modelId: 'gemini-2.5-pro',
          workspacePath: '/workspace/root',
          openInComposer: true,
        }),
      ),
    );
    await vi.waitFor(() => expect(sessionRegistry.viewedSessionId).toBe('handoff-2'));
    expect(sessionRegistry.sessions['handoff-2'].draftText).toBe('Brief: build the auth layer using JWT tokens');
    await vi.waitFor(() => expect(composerTextarea.value).toBe('Brief: build the auth layer using JWT tokens'));
  });

  it('sends openInComposer: false when unchecked in HandoffDialog and leaves the new session composer empty', async () => {
    const session = sessionRegistry.viewed!;
    session.harnessId = 'pi';
    session.harnessLabel = 'Pi';
    session.model = { provider: 'anthropic', id: 'claude-sonnet-4', name: 'Claude Sonnet 4' };
    session.features = [...LEGACY_SESSION_FEATURES, 'pimoteNewSession', 'manualCompaction', 'switchHarness', 'handoff'];

    const sent: Array<PimoteCommand> = [];
    vi.spyOn(connection, 'send').mockImplementation(async (command) => {
      sent.push(command);
      if (command.type === 'handoff') {
        return {
          id: 'h2',
          success: true,
          data: {
            sessionId: 'handoff-3',
            workspacePath: '/workspace/root',
            harnessId: 'pi',
          },
        };
      }
      if (command.type === 'open_session') {
        return {
          id: 'o2',
          success: true,
          data: { sessionId: 'handoff-3', workspacePath: '/workspace/root' },
        };
      }
      return { id: 'ack', success: true, data: {} };
    });

    const target = await mountInputBar();
    const composerTextarea = await submitComposer(target, '/handoff ship the fix');

    await vi.waitFor(() => expect(document.body.querySelector('[role="dialog"]')).not.toBeNull());
    const dialog = document.body.querySelector('[role="dialog"]')!;
    const checkbox = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    checkbox.click();
    await tick();
    expect(checkbox.checked).toBe(false);

    findButtonByText(dialog, 'Create handoff')!.click();

    await vi.waitFor(() =>
      expect(sent).toContainEqual(
        expect.objectContaining({
          type: 'handoff',
          sessionId: 'root',
          prompt: 'ship the fix',
          openInComposer: false,
        }),
      ),
    );
    await vi.waitFor(() => expect(sessionRegistry.viewedSessionId).toBe('handoff-3'));
    expect(sessionRegistry.sessions['handoff-3'].draftText).toBe('');
    expect(composerTextarea.value).toBe('');
  });
});

describe('Global Settings hoisted defaultModel', () => {
  it('renders Default model with all harnesses plus Automatic, writes defaultModel into config.json, and deletes it when switched back to Automatic', async () => {
    const configPath = '/xdg/pimote/config.json';
    const files: Array<GlobalSettingsFile> = [{ path: configPath, label: 'config.json', kind: 'pimote' }];
    const disk = new Map<string, string>([[configPath, '{\n  "appName": "Pimote"\n}\n']]);

    const store = new GlobalSettingsStore(async (command) => {
      if (command.type === 'get_global_settings') {
        return {
          id: 'gs',
          success: true,
          data: {
            files,
            harnesses: harnessesFixture,
          },
        };
      }
      if (command.type === 'file_get') {
        return {
          id: 'fg',
          success: true,
          data: { path: command.path, exists: disk.has(command.path), content: disk.get(command.path) ?? '' },
        };
      }
      if (command.type === 'file_put') {
        disk.set(command.path, command.content);
        return { id: 'fp', success: true, data: { path: command.path } };
      }
      throw new Error(`Unexpected command: ${command.type}`);
    });

    await store.loadManifest();
    const documents = configurationDocuments(store.configurationFiles);

    const target = document.createElement('div');
    document.body.append(target);
    mounted.push(
      mount(SettingsForm, {
        target,
        props: {
          documents,
          store,
          themeStore: null,
          mobile: false,
          query: '',
        },
      }),
    );
    await tick();

    const trigger = target.querySelector<HTMLButtonElement>('button[aria-label="Default model"]')!;
    expect(trigger).not.toBeNull();
    expect(trigger.textContent?.trim()).toBe('Automatic');

    // Open picker and verify Automatic + all 3 harnesses' models are present.
    trigger.click();
    await vi.waitFor(() => expect(findMenuItem('Gemini 2.5 Pro')).toBeDefined());
    expect(findMenuItem('Automatic')).toBeDefined();
    expect(findMenuItem('Claude Sonnet 4')).toBeDefined();
    expect(findMenuItem('Claude Opus 4.6')).toBeDefined();

    // Select a model and verify config.json receives structured defaultModel.
    findMenuItem('Claude Opus 4.6')!.click();
    await tick();
    expect(trigger.textContent?.trim()).toBe('Claude · Claude Opus 4.6');
    expect(trigger.querySelector('svg[stroke="var(--harness-claude)"]')).not.toBeNull();

    const configFile = store.files.find((file) => file.path === configPath)!;
    expect(configFile.dirty).toBe(true);
    expect(JSON.parse(configFile.draft)).toEqual({
      appName: 'Pimote',
      defaultModel: {
        harnessId: 'claude',
        provider: 'anthropic',
        modelId: 'claude-opus-4-6',
      },
    });
    expect(await store.save(configPath)).toBe(true);
    expect(JSON.parse(disk.get(configPath)!)).toEqual({
      appName: 'Pimote',
      defaultModel: {
        harnessId: 'claude',
        provider: 'anthropic',
        modelId: 'claude-opus-4-6',
      },
    });

    // Switch back to Automatic and verify defaultModel is deleted while other fields stay intact.
    trigger.click();
    await vi.waitFor(() => expect(findMenuItem('Automatic')).toBeDefined());
    findMenuItem('Automatic')!.click();
    await tick();

    expect(trigger.textContent?.trim()).toBe('Automatic');
    expect(JSON.parse(configFile.draft)).toEqual({ appName: 'Pimote' });
    expect('defaultModel' in JSON.parse(configFile.draft)).toBe(false);
    expect(await store.save(configPath)).toBe(true);
    expect(JSON.parse(disk.get(configPath)!)).toEqual({ appName: 'Pimote' });
  });

  it('hydrates an existing defaultModel from config.json and clears it via the reset button', async () => {
    const configPath = '/xdg/pimote/config.json';
    const files: Array<GlobalSettingsFile> = [{ path: configPath, label: 'config.json', kind: 'pimote' }];
    const disk = new Map<string, string>([
      [
        configPath,
        JSON.stringify(
          {
            appName: 'Pimote',
            defaultModel: { harnessId: 'antigravity', provider: 'google', modelId: 'gemini-2.5-pro' },
          },
          null,
          2,
        ) + '\n',
      ],
    ]);

    const store = new GlobalSettingsStore(async (command) => {
      if (command.type === 'get_global_settings') {
        return { id: 'gs', success: true, data: { files, harnesses: harnessesFixture } };
      }
      if (command.type === 'file_get') {
        return { id: 'fg', success: true, data: { path: command.path, exists: disk.has(command.path), content: disk.get(command.path) ?? '' } };
      }
      if (command.type === 'file_put') {
        disk.set(command.path, command.content);
        return { id: 'fp', success: true, data: { path: command.path } };
      }
      throw new Error(`Unexpected command: ${command.type}`);
    });

    await store.loadManifest();
    const target = document.createElement('div');
    document.body.append(target);
    mounted.push(
      mount(SettingsForm, {
        target,
        props: {
          documents: configurationDocuments(store.configurationFiles),
          store,
          themeStore: null,
          mobile: false,
          query: '',
        },
      }),
    );
    await tick();

    const trigger = target.querySelector<HTMLButtonElement>('button[aria-label="Default model"]')!;
    expect(trigger.textContent?.trim()).toBe('Antigravity · Gemini 2.5 Pro');
    expect(trigger.querySelector('svg[stroke="var(--harness-antigravity, var(--primary))"]')).not.toBeNull();

    const resetButton = target.querySelector<HTMLButtonElement>('button[aria-label="Reset Default model to default"]')!;
    expect(resetButton).not.toBeNull();
    resetButton.click();
    await tick();

    expect(trigger.textContent?.trim()).toBe('Automatic');
    const configFile = store.files.find((file) => file.path === configPath)!;
    expect(JSON.parse(configFile.draft)).toEqual({ appName: 'Pimote' });
  });
});
