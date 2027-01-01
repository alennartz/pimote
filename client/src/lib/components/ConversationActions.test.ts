// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import ConversationActions from './ConversationActions.svelte';
import type { PimoteResponse } from '@pimote/shared';
import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
import { connection } from '#lib/stores/connection.svelte.js';
import { fileEditorStore } from '#lib/stores/file-editor.svelte.js';
import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
import { updateStore } from '#lib/stores/update.svelte.js';
import { voiceCallStore } from '#lib/stores/voice-call-store.js';

class TestResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver ??= TestResizeObserver as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView ??= () => {};

let component: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  connection.ready = true;
  connection.status = 'connected';
  connection.phase = 'ready';
  conversationRegistry.addConversation('root', '/workspace/ada', 'ada');
  conversationRegistry.switchTo('root');
  conversationRegistry.conversations['root'].sessionFile = '/pi/root.jsonl';
});

afterEach(async () => {
  if (component) {
    await unmount(component);
  }
  component = undefined;
  document.body.replaceChildren();
  fileEditorStore.close();
  conversationRegistry.clearSubagentRoot('root');
  conversationRegistry.removeConversation('root');
  conversationRegistry.viewedConversationId = null;
  connection.ready = false;
  connection.status = 'disconnected';
  connection.phase = 'idle';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function openChildView(): void {
  conversationRegistry.handleEvent({
    type: 'subagent_view_snapshot',
    conversationId: 'root',
    childConversationId: 'child-conversation',
    path: ['worker'],
    incarnation: 'inc-1',
    viewCursor: 1,
    state: {
      model: null,
      thinkingLevel: 'off',
      availableThinkingLevels: [],
      isStreaming: false,
      isCompacting: false,
      sessionFile: '/pi/child.jsonl',
      conversationId: 'child-conversation',
      autoCompactionEnabled: true,
      messageCount: 0,
    },
    messages: [],
  });
  conversationRegistry.selectSubagentView('root', ['worker']);
}

async function renderPane(onClose = () => {}): Promise<HTMLElement> {
  const target = document.createElement('div');
  document.body.append(target);
  component = mount(ConversationActions, { target, props: { onClose } });
  await tick();
  return target;
}

async function openUsage(pane: HTMLElement, label = 'Context and token usage') {
  const usage = [...pane.querySelectorAll('button')].find((button) => button.textContent?.trim().startsWith('Usage'));
  expect(usage).toBeDefined();
  usage!.click();
  await tick();
  return document.querySelector(`[aria-label="${label}"]`)!;
}

describe('Conversation actions', () => {
  it('opens SOUL.md for an Agent workspace using its display name', async () => {
    vi.spyOn(connection, 'send').mockImplementation(async (command) => ({
      id: '1',
      success: true,
      data: command.type === 'file_get' ? { path: command.path, exists: true, content: 'Research assistant' } : {},
    }));
    conversationRegistry.bindConversationWorkspace('root', {
      path: '/workspace/ada',
      name: 'ada',
      nature: 'agent',
      agent: { name: 'Ada Lovelace' },
      shortcutCount: 0,
      favorite: false,
      archived: false,
      tags: [],
      missing: false,
      activeConversationCount: 0,
      externalProcessCount: 0,
    });
    const pane = await renderPane();
    expect(pane.textContent).toContain('Ada Lovelace');
    expect(pane.textContent).not.toContain('Edit AGENTS.md');
    pane.querySelector<HTMLButtonElement>('button[aria-label="Edit workspace SOUL.md"]')!.click();
    await vi.waitFor(() => expect(fileEditorStore.open).toBe(true));
    expect(fileEditorStore.path).toBe('/workspace/ada/SOUL.md');
    expect(fileEditorStore.title).toBe('SOUL.md — Ada Lovelace');
  });

  it('offers Team details without workspace editing or runtime controls', async () => {
    vi.spyOn(serverCapabilities, 'voice', 'get').mockReturnValue(true);
    conversationRegistry.updateMeta('root', { durable: true, team: true, gitBranch: null, contextUsage: null, lifetimeCostUsd: 0 });
    conversationRegistry.viewed!.sessionFile = undefined;
    const pane = await renderPane();
    expect(pane.textContent).toContain('Conversation ID');
    expect(pane.querySelector('[aria-label="Start voice call"]')).toBeNull();
    expect(pane.textContent).not.toMatch(/Runtime|Run settings|Workspace|SOUL\.md|AGENTS\.md|Model|Thinking/);
  });

  it('keeps root outputs and participants in the same view as the selected child’s settings and diagnostics', async () => {
    conversationRegistry.viewed!.conversationName = 'Keyboard shortcuts';
    conversationRegistry.handleEvent({ type: 'conversation_chat', conversationId: 'root', cursor: 1, chat: { participants: ['Ada', 'Sam'], pending: [] } });
    conversationRegistry.handleEvent({
      type: 'download_update',
      conversationId: 'root',
      cause: 'restored',
      downloads: [{ id: 'offer', filename: 'audit.md', sizeBytes: 1024, href: '/d/offer' }],
    });
    conversationRegistry.handleEvent({
      type: 'panel_update',
      conversationId: 'root',
      cards: [
        { id: 'report', header: { title: 'Mobile audit' }, href: '/s/audit/' },
        { id: 'widget', header: { title: 'Audit progress', tag: 'Done' }, body: [{ style: 'code', content: 'All passed' }], footer: ['2 checks'] },
      ],
    });
    openChildView();
    conversationRegistry.viewedConversation!.model = { provider: 'anthropic', id: 'opus', name: 'Claude Opus' };
    const pane = await renderPane();

    expect(pane.textContent).toContain('Outputs · Keyboard shortcuts');
    const download = pane.querySelector<HTMLAnchorElement>('a[download][href="/d/offer"]')!;
    download.focus();
    expect(document.activeElement).toBe(download);
    expect(download.textContent).toContain('audit.md');
    expect(download.textContent).toContain('1 KB');
    expect(pane.querySelector('a[href="/s/audit/"]')?.textContent).toContain('Mobile audit');
    for (const text of ['Audit progress', 'Done', 'All passed', '2 checks', 'Run settings', 'Claude Opus', 'Conversation details', 'Ada · Sam', 'child-conversation']) {
      expect(pane.textContent).toContain(text);
    }
  });

  it('withholds root controls and history while the selected child is unattached', async () => {
    conversationRegistry.viewed!.gitBranch = 'root-branch';
    const pane = await renderPane();
    expect(pane.textContent).toContain('root-branch');
    conversationRegistry.selectSubagentView('root', ['worker', 'scout']);
    await tick();
    expect(pane.textContent).not.toContain('root-branch');
    expect(pane.textContent).not.toContain('root-conversation');
    expect(pane.textContent).not.toContain('Edit AGENTS.md');
    expect(pane.textContent).not.toContain('Thinking');
  });
});

describe('Git branch entry', () => {
  it('offers review for a confirmed detached checkout without inventing a branch name', async () => {
    conversationRegistry.updateMeta('root', { gitBranch: null, gitScope: 'detached', contextUsage: null, lifetimeCostUsd: 0 });
    const target = await renderPane();
    expect(target.querySelector('button[aria-label="Git branch info: Detached HEAD"]')).not.toBeNull();
    expect(conversationRegistry.viewed!.gitBranch).toBeNull();
  });

  it('reports that conversation stats need a connection', async () => {
    connection.status = 'disconnected';
    conversationRegistry.viewed!.gitBranch = 'main';
    const target = await renderPane();
    target.querySelector<HTMLButtonElement>('button[aria-label="Git branch info: main"]')!.click();
    await vi.waitFor(() => expect(document.body.textContent).toContain('Connect to view conversation changes'));
  });

  it('ignores an earlier branch response after switching to a child checkout', async () => {
    const rootPreview = Promise.withResolvers<PimoteResponse>();
    conversationRegistry.viewed!.gitBranch = 'main';
    const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => {
      if (command.type !== 'get_change_history_preview') {
        return { id: 'unexpected', success: false, error: 'Unexpected command' };
      }
      if (!command.childConversationId) {
        return rootPreview.promise;
      }
      return { id: 'child', success: true, data: { preview: { historyId: 'child-history', repoIds: ['b'], repositories: [{ label: 'member', counts: null }] } } };
    });
    const target = await renderPane();
    target.querySelector<HTMLButtonElement>('button[aria-label="Git branch info: main"]')!.click();
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ type: 'get_change_history_preview', conversationId: 'root', details: true }));
    openChildView();
    conversationRegistry.updateMeta('child-conversation', { gitBranch: 'worker-branch', gitScope: 'checkout', contextUsage: null, lifetimeCostUsd: 0 });
    await vi.waitFor(() => expect(document.body.querySelector('a[href="/change-history/root/child-history?repo=b"]')).not.toBeNull());
    rootPreview.resolve({ id: 'old', success: true, data: { preview: { historyId: 'root-old', repositories: [] } } });
    await rootPreview.promise;
    await tick();
    expect(document.body.querySelector('a[href="/change-history/root/child-history?repo=b"]')).not.toBeNull();
  });
});

describe('Conversation pane details', () => {
  it('shows and copies the exact working directory, conversation ID, and Pi session file', async () => {
    conversationRegistry.viewed!.cwd = '/workspace/app/api';
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const pane = await renderPane();

    try {
      for (const [label, value] of [
        ['Working directory', '/workspace/app/api'],
        ['Conversation ID', 'root'],
        ['Pi session file', '/pi/root.jsonl'],
      ]) {
        expect(pane.textContent).toContain(label);
        expect(pane.textContent).toContain(value);
        pane.querySelector<HTMLButtonElement>(`button[aria-label="Copy ${label.toLowerCase()}"]`)!.click();
        expect(writeText).toHaveBeenLastCalledWith(value);
      }
    } finally {
      if (clipboard) {
        Object.defineProperty(navigator, 'clipboard', clipboard);
      } else {
        Reflect.deleteProperty(navigator, 'clipboard');
      }
    }
  });

  it('uses child diagnostics and topology usage until live usage arrives', async () => {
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
          contextFill: 28,
          usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, cost: 1.23, turns: 1 },
          channels: [],
          waitingFor: [],
          hasSubgroup: false,
          held: false,
        },
      ],
    });
    conversationRegistry.viewed!.cwd = '/workspace/root';
    openChildView();
    conversationRegistry.viewedConversation!.cwd = '/workspace/child';
    const pane = await renderPane();

    expect(pane.textContent).toContain('/workspace/child');
    expect(pane.textContent).not.toContain('/workspace/root');
    expect(pane.textContent).toContain('child-conversation');
    expect(pane.textContent).toContain('/pi/child.jsonl');
    expect(pane.textContent).not.toContain('/pi/root.jsonl');
    expect(pane.textContent).toContain('28% · $1.23');
    const usage = await openUsage(pane);
    expect(usage.textContent).toContain('30 tok');
    conversationRegistry.updateMeta('child-conversation', { gitBranch: null, contextUsage: { percent: 65, contextWindow: 20_000 }, lifetimeCostUsd: 3 });
    await tick();
    expect(pane.textContent).toContain('65% · $3.00');
    expect(usage.textContent).not.toContain('30 tok');
    expect(usage.textContent).toContain('13,000 of 20,000 tokens');
  });

  it('shows connection, runtime, git branch, and the advertised release', async () => {
    conversationRegistry.viewed!.isStreaming = true;
    conversationRegistry.viewed!.isCompacting = true;
    conversationRegistry.viewed!.gitBranch = 'main';
    const releaseUrl = 'https://example.com/releases/latest';
    vi.spyOn(updateStore, 'showMarker', 'get').mockReturnValue(true);
    vi.spyOn(updateStore, 'status', 'get').mockReturnValue({ currentVersion: '1.0.0', latestVersion: '1.1.0', releaseUrl });
    const pane = await renderPane();

    for (const label of ['Connected', 'Streaming', 'Compacting…', 'main', 'Running 1.0.0', 'Available 1.1.0']) {
      expect(pane.textContent).toContain(label);
    }
    expect(pane.querySelector<HTMLAnchorElement>('a')?.href).toBe(releaseUrl);
  });

  it.each([
    { server: true, advertised: false },
    { server: false, advertised: true },
    { server: true, advertised: true },
  ])('offers calls only for supported conversations (server: $server, conversation: $advertised)', async ({ server, advertised }) => {
    vi.spyOn(serverCapabilities, 'voice', 'get').mockReturnValue(server);
    conversationRegistry.viewed!.features = advertised ? ['voice'] : [];
    const pane = await renderPane();
    expect(Boolean(pane.querySelector('button[aria-label="Start voice call"]'))).toBe(server && advertised);
  });

  it.each(['coding', 'Agent'])('exits before starting a direct voice call (%s chat)', async (kind) => {
    if (kind === 'Agent') {
      conversationRegistry.updateMeta('root', { durable: true, gitBranch: null, contextUsage: null, lifetimeCostUsd: 0 });
    }
    vi.spyOn(serverCapabilities, 'voice', 'get').mockReturnValue(true);
    const onExit = vi.fn();
    let exitedBeforeStart = false;
    const call = vi.spyOn(voiceCallStore, 'startCall').mockImplementation(async () => {
      exitedBeforeStart = onExit.mock.calls.length > 0;
    });
    const pane = await renderPane(onExit);

    pane.querySelector<HTMLButtonElement>('button[aria-label="Start voice call"]')!.click();
    await vi.waitFor(() => expect(call).toHaveBeenCalledWith('root'));
    expect(exitedBeforeStart).toBe(true);
  });

  it('hides voice and edits the viewed child’s workspace, not its working directory', async () => {
    vi.spyOn(serverCapabilities, 'voice', 'get').mockReturnValue(true);
    const open = vi.spyOn(fileEditorStore, 'openWorkspaceInstructions').mockResolvedValue();
    openChildView();
    conversationRegistry.viewedConversation!.workspacePath = '/workspace/child-workspace';
    conversationRegistry.viewedConversation!.cwd = '/workspace/child-runtime';
    const pane = await renderPane();

    expect(pane.textContent).not.toContain('voice call');
    [...pane.querySelectorAll('button')].find((button) => button.textContent?.includes('Edit AGENTS.md'))!.click();
    await vi.waitFor(() => expect(open).toHaveBeenCalledWith('/workspace/child-workspace'));
  });
});

describe('Conversation pane run settings', () => {
  it('shows the harness but hides unsupported controls, branch and participants', async () => {
    const conversation = conversationRegistry.viewed!;
    conversation.harnessLabel = 'Registered Tool';
    conversation.features = [];
    conversation.gitBranch = 'feature-branch';
    conversationRegistry.handleEvent({ type: 'conversation_chat', conversationId: 'root', cursor: 1, chat: { participants: ['Ada', 'Sam'], pending: [] } });
    const pane = await renderPane();

    expect(pane.textContent).toContain('Registered Tool');
    for (const label of ['Run settings', 'Edit AGENTS.md', 'feature-branch', 'In this conversation']) {
      expect(pane.textContent).not.toContain(label);
    }
  });

  it('shows context usage without configuration controls when only context is advertised', async () => {
    const conversation = conversationRegistry.viewed!;
    conversation.features = ['contextUsage'];
    conversation.contextUsage = { percent: 42, contextWindow: 200_000 };
    const pane = await renderPane();

    expect(pane.textContent).not.toMatch(/Model|Thinking/);
    const usage = await openUsage(pane, 'Context usage');
    expect(usage.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('42');
    expect(usage.textContent).not.toContain('Conversation usage');
  });

  it('shows token totals without inventing prices or a context window', async () => {
    const conversation = conversationRegistry.viewed!;
    conversation.features = ['usage'];
    conversation.tokenUsage = { input: 60, output: 15, total: 75 };
    const pane = await renderPane();

    expect(pane.textContent).toContain('75 tok');
    const usage = await openUsage(pane, 'Conversation usage');
    expect(usage.textContent).toContain('60 tok');
    expect(usage.textContent).not.toMatch(/Context|Cost|[$¢]/);
  });

  it('offers thinking without model selection in Conversation actions', async () => {
    const conversation = conversationRegistry.viewed!;
    conversation.features = ['thinkingLevel'];
    conversation.thinkingLevel = 'focused';
    conversation.availableThinkingLevels = ['focused', 'deep'];
    const pane = await renderPane();
    expect(pane.textContent).toContain('Focused');
    expect(pane.textContent).not.toContain('Model');
  });

  it('opens the model picker independently of thinking in Conversation actions', async () => {
    vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }));
    const conversation = conversationRegistry.viewed!;
    conversation.features = ['modelSelection'];
    conversation.model = { provider: 'Registered Tool', id: 'current', name: 'Current model' };
    vi.spyOn(connection, 'send').mockResolvedValue({ id: 'list', success: true, data: { models: [conversation.model] } });
    const pane = await renderPane();
    expect(pane.textContent).not.toContain('Thinking');
    pane.querySelector<HTMLButtonElement>('button[title="Registered Tool/Current model"]')!.click();
    await vi.waitFor(() => expect(document.querySelector('[role="menuitem"]')?.textContent).toContain('Current model'));
  });

  it('lets you filter cached models while the open picker refreshes in the background', async () => {
    vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
    openChildView();
    const refresh = Promise.withResolvers<PimoteResponse>();
    const cached = { provider: 'anthropic', id: 'opus', name: 'Claude Opus' };
    const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => {
      if (command.type !== 'subagent_get_available_models') {
        return { id: 'other', success: false };
      }
      if (command.catalog === 'refresh') {
        return refresh.promise;
      }
      return { id: 'snapshot', success: true, data: { models: [cached] } };
    });
    const pane = await renderPane();
    pane.querySelector<HTMLButtonElement>('button[title="No model selected"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await vi.waitFor(() => expect(document.body.textContent).toContain('Claude Opus'));

    const filter = document.querySelector<HTMLInputElement>('input[aria-label="Filter models"]')!;
    filter.value = 'Sonnet';
    filter.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    expect(document.body.textContent).toContain('No matching models');

    refresh.resolve({ id: 'refresh', success: true, data: { models: [cached, { provider: 'anthropic', id: 'sonnet', name: 'Claude Sonnet' }] } });
    await vi.waitFor(() => expect(document.body.textContent).toContain('Claude Sonnet'));
    expect(document.body.textContent).not.toContain('Claude Opus');
    document.querySelector<HTMLElement>('[role="menuitem"]')!.click();
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'subagent_set_model', modelId: 'sonnet', path: ['worker'] })));
  });

  it('changes thinking for the selected child without changing the root', async () => {
    openChildView();
    conversationRegistry.viewedConversation!.availableThinkingLevels = ['off', 'high'];
    const send = vi.spyOn(connection, 'send').mockResolvedValue({ id: 'thinking', success: true, data: { level: 'high' } });
    const pane = await renderPane();
    const trigger = [...pane.querySelectorAll('button')].find((button) => button.textContent?.includes('Thinking'))!;
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await vi.waitFor(() => expect(document.querySelector('[role="menuitemradio"]')).not.toBeNull());
    const high = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((item) => item.textContent?.includes('High'))!;
    high.click();
    await vi.waitFor(() => expect(conversationRegistry.viewedConversation!.thinkingLevel).toBe('high'));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'subagent_set_thinking_level', level: 'high', path: ['worker'] }));
    expect(conversationRegistry.viewed!.thinkingLevel).toBe('off');
  });

  it.each(['coding', 'Agent'])('shows the viewed model, thinking level, and context usage in the compact settings (%s chat)', async (kind) => {
    const conversation = conversationRegistry.viewed!;
    if (kind === 'Agent') {
      conversation.durable = true;
    }
    conversation.model = { provider: 'anthropic', id: 'opus', name: 'Claude Opus' };
    conversation.thinkingLevel = 'high';
    conversation.contextUsage = { percent: 42, contextWindow: 200_000 };
    conversation.lifetimeCostUsd = 1.23;
    const pane = await renderPane();

    for (const label of ['Run settings', 'Claude Opus', 'High', '42% · $1.23']) {
      expect(pane.textContent).toContain(label);
    }
    const usage = await openUsage(pane);
    expect(usage.textContent).toContain('84,000 of 200,000 tokens');
    expect(usage.querySelector('[role="progressbar"][aria-label="Context window usage"]')?.getAttribute('aria-valuenow')).toBe('42');
  });

  it('shows the context window without implying that unknown usage is zero', async () => {
    conversationRegistry.viewed!.contextUsage = { percent: null, contextWindow: 200_000 };
    const pane = await renderPane();

    const usage = await openUsage(pane);
    expect(usage.textContent).toContain('200,000 tokens');
    expect(usage.textContent).not.toContain('0%');
    expect(usage.querySelector('[role="progressbar"]')).toBeNull();
  });
});
