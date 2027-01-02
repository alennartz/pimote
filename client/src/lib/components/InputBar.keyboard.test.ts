// @vitest-environment jsdom
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import { encodeReply, withAttachments } from '@pimote/shared';
import type { PimoteResponse } from '@pimote/shared';
import { archivedSnapshot } from '../../test/workspace-fixtures.js';
import type { connection as ConnectionStore } from '#lib/stores/connection.svelte.js';
import type { openNewConversation as OpenNewConversation } from '#lib/stores/conversation-registry.svelte.js';
import type { conversationRegistry as ConversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
import type InputBarComponent from './InputBar.svelte';
import { commandStore } from '#lib/stores/command-store.svelte.js';
import { conversationDirectory } from '#lib/stores/conversation-directory.svelte.js';
import { recapDialog } from '#lib/stores/recap-dialog.svelte.js';

const requests = vi.hoisted(() => new Set<string>());
vi.mock('#lib/stores/extension-ui-queue.svelte.js', () => ({
  getExtensionUiQueue: () => ({ hasRequestForConversation: (conversationId: string) => requests.has(conversationId) }),
}));

type ChangeListener = (event: { matches: boolean }) => void;
const changeListeners = new Set<ChangeListener>();
let mobileMatches = false;
vi.stubGlobal(
  'matchMedia',
  vi.fn(() => ({
    get matches() {
      return mobileMatches;
    },
    addEventListener: (_type: 'change', listener: ChangeListener) => changeListeners.add(listener),
    removeEventListener: (_type: 'change', listener: ChangeListener) => changeListeners.delete(listener),
  })),
);

let connection!: typeof ConnectionStore;
let openNewConversation!: typeof OpenNewConversation;
let conversationRegistry!: typeof ConversationRegistry;
let InputBar: typeof InputBarComponent;
const mounted: Array<ReturnType<typeof mount>> = [];

beforeAll(async () => {
  Element.prototype.scrollIntoView ??= () => {};
  ({ connection } = await import('#lib/stores/connection.svelte.js'));
  ({ openNewConversation, conversationRegistry } = await import('#lib/stores/conversation-registry.svelte.js'));
  ({ default: InputBar } = await import('./InputBar.svelte'));
});

function setMobile(matches: boolean) {
  mobileMatches = matches;
  for (const listener of changeListeners) {
    listener({ matches });
  }
}

function userMessage(ageMs: number, text = 'Include dates') {
  return { role: 'user', createdAtMs: Date.now() - ageMs, content: [{ type: 'text' as const, text }] };
}

function setupConversation(conversationId = 's1') {
  conversationRegistry.addConversation(conversationId, `/workspace/${conversationId}`, conversationId);
  conversationRegistry.switchTo(conversationId);
  connection.ready = true;
}

async function settle() {
  for (let i = 0; i < 3; i++) {
    await tick();
  }
}

async function render(props: { draft?: boolean } = {}) {
  const target = document.createElement('div');
  document.body.append(target);
  mounted.push(mount(InputBar, { target, props }));
  await settle();
  return target;
}

function composer(target: HTMLElement): HTMLTextAreaElement {
  return target.querySelector<HTMLTextAreaElement>('#conversation-composer')!;
}

async function enter(target: HTMLElement, text: string) {
  const textarea = composer(target);
  textarea.focus();
  textarea.value = text;
  textarea.setSelectionRange(text.length, text.length);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
  await settle();
  return composer(target);
}

function keydown(element: HTMLElement, key: string, options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options });
  element.dispatchEvent(event);
  return event;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

afterEach(async () => {
  for (const component of mounted.splice(0)) {
    await unmount(component);
  }
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
  setMobile(false);
  requests.clear();
  recapDialog.setEligible('s1', false);
  commandStore.clear();
  conversationRegistry.conversations = {};
  conversationRegistry.viewedConversationId = null;
  connection.ready = false;
});

afterAll(() => vi.unstubAllGlobals());

describe('archived reading', () => {
  async function read(task = false, fail?: string) {
    const { openExistingConversation } = await import('#lib/stores/conversation-registry.svelte.js');
    const conversationId = 'archived';
    const ref = { conversationId, workspacePath: '/repos/cache' };
    const messages = [userMessage(1000, 'Old question')];
    const snapshot = archivedSnapshot(conversationId, messages);
    const preview = {
      ...ref,
      archived: true,
      archivedTask: task ? { id: 'cache', primary: '/repos/app', name: 'Cache cleanup' } : undefined,
    };
    connection.ready = true;
    connection.status = 'connected';
    let first = true;
    const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => {
      if (command.type === 'open_conversation' && first) {
        first = false;
        conversationRegistry.handleEvent(snapshot);
        return { id: 'preview', success: true, data: preview };
      }
      if (command.type === fail) {
        return { id: 'failed', success: false, error: 'No access' };
      }
      if (command.type === 'task_workspace') {
        const task = { ...preview.archivedTask, state: 'archived', path: ref.workspacePath, createdAt: 10, checkouts: [] };
        const data =
          command.request.op === 'list' ? { tasks: [{ ...task, conversations: [] }] } : command.request.op === 'restore' ? { task: { ...task, state: 'active' } } : { choices: [] };
        return { id: 'task', success: true, data };
      }
      if (command.type === 'open_conversation') {
        conversationRegistry.handleEvent({
          type: 'full_resync',
          conversationId,
          state: { ...snapshot.state, features: ['sharedChat', 'promptWhileRunning'] },
          messages,
        });
      }
      return { id: 'ack', success: true, data: command.type === 'open_conversation' ? ref : { outcome: 'started' } };
    });
    await openExistingConversation(conversationId, ref.workspacePath, { archived: true });
    const target = await render();
    const field = await enter(target, 'One more thing');
    const flow = () =>
      send.mock.calls
        .map(([command]) => (command.type === 'task_workspace' ? command.request.op : command.type))
        .filter((type) => ['archive_conversation', 'open_conversation', 'restore', 'prompt', 'submit_chat_message'].includes(type));
    expect(flow()).toEqual(['open_conversation']);
    return { field, target, flow, send, messages };
  }

  afterEach(() => {
    connection.removeSubscribedConversation('archived');
    connection.status = 'disconnected';
  });

  it('reads the snapshot immediately and unarchives and opens only on Send', async () => {
    const { field, flow, messages, send } = await read();
    expect(conversationRegistry.viewed?.messages).toEqual(messages);
    keydown(field, 'Enter');
    await vi.waitFor(() => expect(flow()).toEqual(['open_conversation', 'archive_conversation', 'open_conversation', 'submit_chat_message']));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message', conversationId: 'archived', message: 'One more thing' }));
  });

  it.each(['archive_conversation', 'open_conversation', 'submit_chat_message'])('keeps the draft when %s fails', async (fail) => {
    const { field, flow, target } = await read(false, fail);
    keydown(field, 'Enter');
    await vi.waitFor(() => expect(target.textContent).toContain('No access'));
    expect(flow().at(-1)).toBe(fail);
    expect(field.value).toBe('One more thing');
    expect(conversationRegistry.viewed?.draftText).toBe(field.value);
  });

  it('restores a task only after confirmation and sends exactly once', async () => {
    const { field, flow } = await read(true);
    keydown(field, 'Enter');
    const restore = () => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Restore task');
    await vi.waitFor(() => expect(restore()).toBeDefined());
    expect(flow()).toEqual(['open_conversation']);
    restore()!.click();
    await vi.waitFor(() => expect(flow()).toEqual(['open_conversation', 'restore', 'archive_conversation', 'open_conversation', 'submit_chat_message']));
  });

  it('asks before restoring a task and keeps the draft on cancellation', async () => {
    const { field, flow } = await read(true);
    keydown(field, 'Enter');
    await vi.waitFor(() => expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain('Cache cleanup'));
    await vi.waitFor(() => expect(document.body.textContent).toContain('Cancel'));
    const cancel = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Cancel');
    cancel!.click();
    await settle();
    expect(flow()).toEqual(['open_conversation']);
    expect(field.value).toBe('One more thing');
  });
});

describe('composer files', () => {
  function paste(input: HTMLTextAreaElement, text: string) {
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { files: [], getData: () => text } });
    input.dispatchEvent(event);
    return event.defaultPrevented;
  }

  it('keeps small pastes inline and lets a large paste replace the original selection on request', async () => {
    setupConversation();
    const target = await render();
    const input = await enter(target, 'Before ___ after');
    input.setSelectionRange(7, 10);
    expect(paste(input, 'x'.repeat(4000))).toBe(false);
    expect(paste(input, 'x\n'.repeat(49))).toBe(false);
    const text = 'x'.repeat(4001);
    expect(paste(input, text)).toBe(true);
    await settle();
    expect(input.value).toBe('Before ___ after');
    expect(target.textContent).toContain('pasted.txt');
    Array.from(target.querySelectorAll('button'))
      .find((button) => button.textContent === 'Paste inline')!
      .click();
    await settle();
    expect(input.value).toBe('Before ' + text + ' after');
    expect(target.textContent).not.toContain('pasted.txt');
    expect(conversationRegistry.viewed?.draftText).toBe(input.value);
  });

  it('sends only references, retries only the failed upload and keeps the draft intact until ready', async () => {
    setupConversation();
    const target = await render();
    const input = await enter(target, 'Review these');
    const send = vi.spyOn(connection, 'send').mockResolvedValue({ id: 'r', success: true, data: { outcome: 'started' } });
    const uploads: Array<File> = [];
    vi.spyOn(XMLHttpRequest.prototype, 'send').mockImplementation(function (this: XMLHttpRequest, file) {
      if (!(file instanceof File)) {
        throw new Error('Expected a file');
      }
      uploads.push(file);
      Object.defineProperties(this, {
        status: { value: uploads.length === 2 ? 503 : 201 },
        response: { value: { path: '/cache/pimote/attachments/unique/' + file.name } },
      });
      this.dispatchEvent(new Event('load'));
      this.dispatchEvent(new Event('loadend'));
    });
    const drop = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', { value: { files: [new File(['data'], 'trace.zip')] } });
    input.dispatchEvent(drop);
    const log = 'not in the prompt\n'.repeat(50);
    expect(paste(input, log)).toBe(true);
    await settle();
    expect(uploads).toHaveLength(0);
    keydown(input, 'Enter');
    await vi.waitFor(() => expect(target.textContent).toContain('Upload failed'));
    expect(input.value).toBe('Review these');
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message' }));
    Array.from(target.querySelectorAll('button'))
      .find((button) => button.textContent === 'Retry')!
      .click();
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'submit_chat_message',
          message: expect.stringContaining('/cache/pimote/attachments/unique/pasted.txt'),
        }),
      ),
    );
    expect(uploads.map((file) => file.name)).toEqual(['trace.zip', 'pasted.txt', 'pasted.txt']);
    expect(uploads[1].size).toBe(log.length);
    const wire = JSON.stringify(send.mock.calls);
    expect(wire).toContain('/cache/pimote/attachments/unique/trace.zip');
    expect(wire).not.toContain('not in the prompt');
    expect(input.value).toBe('');
    expect(target.textContent).not.toContain('trace.zip');
    keydown(input, 'ArrowUp');
    await settle();
    expect(input.value).toBe('Review these');
    expect(target.textContent).toContain('trace.zip');
    expect(target.textContent).toContain('pasted.txt');
    expect(uploads).toHaveLength(3);
  });

  it('keeps shared files with their conversation and leaves the dedicated mobile slash button alone', async () => {
    setMobile(true);
    setupConversation();
    const target = await render();
    conversationRegistry.conversations.s1.draftFiles.add([new File(['a'], 'report.pdf')]);
    await settle();
    expect(target.querySelector('button[title="Slash commands"]')).not.toBeNull();
    expect(target.querySelector('[aria-label="Add context"]')).toBeNull();
    expect(target.textContent).toContain('report.pdf');
    setupConversation('s2');
    await settle();
    expect(target.textContent).not.toContain('report.pdf');
    conversationRegistry.switchTo('s1');
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-label="Remove report.pdf"]')!.click();
    await settle();
    expect(target.textContent).not.toContain('report.pdf');
  });
});

describe('desktop composer controls', () => {
  it('offers model and thinking controls in a direct Agent chat without enabling attachments or Team run settings', async () => {
    setupConversation();
    const conversation = conversationRegistry.conversations.s1;
    conversation.durable = true;
    conversation.model = { provider: 'test', id: 'chat', name: 'Chat model' };
    conversation.thinkingLevel = 'high';
    const target = await render();
    expect(target.textContent).toContain('Chat model');
    expect(target.textContent).toContain('High');
    expect(target.querySelector('[aria-label="Add context"]')).toBeNull();
    conversation.team = true;
    await settle();
    expect(target.textContent).not.toContain('Chat model');
    expect(target.textContent).not.toContain('High');
  });

  it('offers desktop voice only when both the server and the conversation support it', async () => {
    const { serverCapabilities } = await import('#lib/stores/server-capabilities.svelte.js');
    setupConversation();
    const target = await render();
    const call = () => target.querySelector('button[aria-label="Start voice call"]');
    expect(call()).toBeNull();
    serverCapabilities.handleEvent({ type: 'server_capabilities', voice: true, tagSnippets: [] });
    await settle();
    expect(call()).not.toBeNull();
    conversationRegistry.conversations.s1.features = [];
    await settle();
    expect(call()).toBeNull();
    conversationRegistry.conversations.s1.features = ['voice'];
    setupConversation('other~remote');
    await settle();
    expect(call()).toBeNull();
    conversationRegistry.switchTo('s1');
    setMobile(true);
    await settle();
    expect(call()).toBeNull();
    serverCapabilities.handleEvent({ type: 'server_capabilities', voice: false, tagSnippets: [] });
  });

  async function openPicker(target: HTMLElement, page: 'files' | 'commands') {
    const add = target.querySelector<HTMLButtonElement>('[aria-label="Add context"]')!;
    add.focus();
    keydown(add, 'Enter');
    await settle();
    expect(document.activeElement?.textContent).toContain('Attach files');
    keydown(document.activeElement as HTMLElement, page === 'files' ? 'ArrowDown' : 'ArrowUp');
    expect(document.activeElement?.textContent).toContain(page === 'files' ? 'Reference workspace file' : 'Slash commands');
    (document.activeElement as HTMLButtonElement).click();
    await settle();
    const input = document.querySelector<HTMLInputElement>(`[aria-label="Search ${page}"]`)!;
    expect(document.activeElement).toBe(input);
    return input;
  }

  it('searches the workspace and inserts the quoted file at the selected draft range', async () => {
    setupConversation();
    const send = vi.spyOn(connection, 'send').mockResolvedValue({
      id: 'files',
      success: true,
      data: { items: [{ label: 'src/a b.ts', value: '@"src/a b.ts"' }] },
    });
    const target = await render();
    const editor = await enter(target, 'Review this now');
    editor.setSelectionRange(7, 11);
    const input = await openPicker(target, 'files');
    input.value = 'a b';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => expect(document.body.textContent).toContain('a b.ts'));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 's1', type: 'complete_file_refs', prefix: '@a b' }));
    expect(editor.value).toBe('Review this now');
    keydown(input, 'Enter');
    await vi.waitFor(() => expect(editor.value).toBe('Review @"src/a b.ts" now'));
    expect(document.activeElement).toBe(editor);
    expect(editor.selectionStart).toBe(editor.value.indexOf(' now'));
  });

  it('offers external prompt commands without native actions or workspace file lookup', async () => {
    setupConversation();
    const conversation = conversationRegistry.conversations.s1;
    conversation.features = ['promptCommands'];
    conversation.promptCommands = [{ name: 'review', description: 'Review changes', argumentHint: '<target>' }];
    const send = vi.spyOn(connection, 'send').mockResolvedValue({ id: 'r', success: true, data: { outcome: 'started' } });
    const target = await render();
    const editor = await enter(target, 'branch');
    const input = await openPicker(target, 'commands');
    keydown(input, 'Enter');
    await vi.waitFor(() => expect(editor.value).toBe('/review branch'));
    expect(target.textContent).toContain('<target>');
    keydown(editor, 'Enter');
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'prompt', message: '/review branch' })));

    conversation.features = [];
    await settle();
    const add = target.querySelector<HTMLButtonElement>('[aria-label="Add context"]')!;
    add.focus();
    keydown(add, 'Enter');
    await settle();
    expect(document.activeElement?.textContent).toContain('Attach files');
    expect(document.body.textContent).not.toContain('Reference workspace file');
    expect(document.body.textContent).not.toContain('Slash commands');
  });

  it('uses the conversation commands and replaces only the command, leaving the arguments intact', async () => {
    setupConversation();
    commandStore.setCommands('s1', [
      { name: 'alpha', description: 'First', hasArgCompletions: false },
      { name: 'beta', description: 'Second', hasArgCompletions: false },
    ]);
    const target = await render();
    const editor = await enter(target, '/old my draft');
    const input = await openPicker(target, 'commands');
    keydown(input, 'ArrowDown');
    keydown(input, 'Enter');
    await vi.waitFor(() => expect(editor.value).toBe('/beta my draft'));
    expect(document.activeElement).toBe(editor);
    expect(editor.selectionStart).toBe('/beta '.length);
  });

  it('backs out of search and closes the menu before Escape can stop a running conversation', async () => {
    setupConversation();
    conversationRegistry.conversations.s1.isStreaming = true;
    const send = vi.spyOn(connection, 'send').mockResolvedValue({ id: 'ack', success: true });
    const target = await render();
    const editor = await enter(target, 'Draft');
    const input = await openPicker(target, 'commands');
    keydown(input, 'Escape');
    await settle();
    expect(document.activeElement?.textContent).toContain('Slash commands');
    keydown(document.activeElement as HTMLElement, 'Escape');
    await vi.waitFor(() => expect(document.activeElement).toBe(target.querySelector('[aria-label="Add context"]')));
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'abort' }));
    expect(editor.value).toBe('Draft');
  });

  it('opens live context and lifetime usage without disturbing the draft', async () => {
    setupConversation();
    const conversation = conversationRegistry.conversations.s1;
    conversation.contextUsage = { percent: 37, contextWindow: 100_000 };
    conversation.lifetimeCostUsd = 2;
    conversation.usageBreakdown = {
      tokens: { input: 1200, output: 300, cacheRead: 0, cacheWrite: 0, total: 1500 },
      cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
    };
    const target = await render();
    await enter(target, 'Draft');
    target.querySelector<HTMLButtonElement>('[aria-label="37% of context used"]')!.click();
    await settle();
    const usage = document.body.querySelector('[aria-label="Context and token usage"]');
    expect(usage?.textContent).toContain('37,000 of 100,000 tokens');
    expect(usage?.textContent).toContain('1,500 tok');
    expect(usage?.textContent).toContain('$2.00');
    expect(composer(target).value).toBe('Draft');
  });
});

describe('conversation mentions', () => {
  const coding = { kind: 'coding', id: 's1', handle: 'coding', name: 'Coding agent' } as const;
  const iris = { kind: 'agent', id: 'agent-1', handle: 'iris', name: 'Iris' } as const;
  const sage = { kind: 'agent', id: 'agent-2', handle: 'sage', name: 'Sage' } as const;
  const ren = { kind: 'human', id: 'Ren', handle: 'ren', name: 'Ren' } as const;
  const tom = { kind: 'human', id: 'Tom', handle: 'tom', name: 'Tom' } as const;

  beforeEach(() => {
    setupConversation();
    conversationDirectory.conversationId = 's1';
    conversationDirectory.members = [coding, ren];
    conversationDirectory.agents = [iris, sage];
    conversationDirectory.humans = [ren, tom];
    conversationDirectory.affinity = [sage.id];
  });

  afterEach(() => {
    conversationDirectory.conversationId = undefined;
    conversationDirectory.teamRecipients = [];
    conversationDirectory.members = [];
    conversationDirectory.agents = [];
    conversationDirectory.humans = [];
    conversationDirectory.affinity = [];
  });

  it('completes a typed mention on mobile without a dedicated button', async () => {
    setMobile(true);
    const target = await render();
    expect(target.querySelector('[aria-label="Mention a person or Agent"]')).toBeNull();
    const field = await enter(target, 'Review this @sa');
    const suggestion = [...target.querySelectorAll('button')].find((button) => button.textContent?.includes('@sage'));
    suggestion!.click();
    await settle();
    expect(field.value.trimEnd()).toBe('Review this @sage');
    expect(target.querySelector('mark')?.textContent).toBe('@sage');
  });

  it('offers participants, workspace Agents and local humans through Add context without changing the draft until selected', async () => {
    const target = await render();
    const field = await enter(target, 'Review this');
    field.setSelectionRange(0, 0);
    target.querySelector<HTMLButtonElement>('[aria-label="Add context"]')!.click();
    await settle();
    const mention = [...document.querySelectorAll('button')].find((button) => button.textContent?.includes('Mention a person or Agent'));
    mention!.click();
    await settle();
    const search = document.querySelector<HTMLInputElement>('[aria-label="Search people and Agents"]')!;
    expect(field.value).toBe('Review this');
    const options = Array.from(document.querySelectorAll('[role="option"]'), (option) => option.textContent);
    expect(options).toEqual(['@coding', '@ren', '@sage', '@tom'].map((handle) => expect.stringContaining(handle)));
    search.value = 'sage';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
    keydown(search, 'Enter');
    await vi.waitFor(() => expect(field.value).toBe('@sage Review this'));
    expect(document.activeElement).toBe(field);
    expect(field.selectionStart).toBe('@sage '.length);
    expect(target.querySelector('mark')?.textContent).toBe('@sage');
    expect(conversationRegistry.viewed?.draftText).toBe(field.value);
  });

  it('posts directly to a guest while an external harness can only queue coding prompts', async () => {
    const conversation = conversationRegistry.conversations.s1;
    conversation.harnessId = 'external';
    conversation.features = ['sharedChat', 'queuedPrompts'];
    conversation.chat = { participants: ['Ren'], pending: [] };
    conversation.isStreaming = true;
    const send = vi.spyOn(connection, 'send').mockResolvedValue({ id: 'r', success: true, data: { outcome: 'handled' } });
    const target = await render();
    const field = await enter(target, 'Review this @sa');
    keydown(field, 'Tab');
    await settle();
    expect(field.value).toBe('Review this @sage ');
    expect(target.querySelector('[aria-label="Send"]')).not.toBeNull();
    keydown(field, 'Enter');
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: 'Review this @sage', delivery: 'steer' })));
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'complete_file_refs' }));
    await enter(target, 'Run the checks');
    keydown(field, 'Enter');
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: 'Run the checks', delivery: 'followUp' })));
  });

  it('recognizes a typed non-affinity Agent without suggesting it or letting a matching file take over Enter', async () => {
    const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => ({
      id: 'r',
      success: true,
      data: command.type === 'complete_file_refs' ? { items: [{ label: 'iris.ts', value: '@iris.ts' }] } : { outcome: 'handled' },
    }));
    const target = await render();
    const field = await enter(target, 'Review this @ir');
    expect(target.textContent).not.toContain('@iris');
    await enter(target, 'Review this @Iris');
    await vi.waitFor(() => expect(target.textContent).toContain('iris.ts'));
    expect(target.querySelector('mark')?.textContent).toBe('@Iris');
    keydown(field, 'Enter');
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: 'Review this @Iris' })));
    conversationDirectory.members = [coding, ren, iris];
    await enter(target, 'Again @ir');
    expect(target.textContent).toContain('@iris');
  });

  it('keeps a selected file distinct from an Agent with the same handle, including after a conversation reference', async () => {
    const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => ({
      id: 'r',
      success: true,
      data: command.type === 'complete_file_refs' ? { items: [{ label: 'iris', value: '@iris' }] } : { outcome: 'handled' },
    }));
    const target = await render();
    const field = await enter(target, '[#Case](conversation:case) ask @ren');
    keydown(field, 'Tab');
    await settle();
    await enter(target, field.value + 'about @iris');
    await vi.waitFor(() => expect([...target.querySelectorAll('button')].some((button) => button.textContent?.trim() === 'iris')).toBe(true));
    keydown(field, 'ArrowDown');
    keydown(field, 'Enter');
    await settle();
    expect(field.value).toBe('#Case ask @ren about @"iris"');
    expect([...target.querySelectorAll('mark')].map((mark) => mark.textContent)).toEqual(['@ren']);
    keydown(field, 'Enter');
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: '[#Case](conversation:case) ask @ren about @"iris"' })),
    );
  });

  it.each([{ ctrlKey: true }, { metaKey: true }])('queues a follow-up in a running Agent chat with modified Enter (%o)', async (modifier) => {
    const conversation = conversationRegistry.conversations.s1;
    conversation.durable = true;
    conversation.isStreaming = true;
    const send = vi.spyOn(connection, 'send').mockResolvedValue({ id: 'r', success: true, data: { outcome: 'queued' } });
    const field = await enter(await render(), 'Check the results afterwards');
    keydown(field, 'Enter', modifier);
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message', delivery: 'followUp', message: 'Check the results afterwards' })),
    );
  });

  it('keeps a completed request visible after messaging only a human, but clears it for the next Agent request', async ({ onTestFinished }) => {
    const { rotation } = await import('#lib/stores/rotation.svelte.js');
    const previous = rotation.snapshot;
    onTestFinished(() => {
      rotation.snapshot = previous;
    });
    rotation.snapshot = { ...previous, rows: [{ conversationId: 's1', workspacePath: '/workspace/s1', durable: true, phase: 'done', since: 1, revision: 'first' }] };
    conversationRegistry.conversations.s1.durable = true;
    conversationDirectory.members = [{ ...iris, id: 's1' }, ren];
    vi.spyOn(connection, 'send').mockResolvedValue({ id: 'r', success: true, data: { outcome: 'handled' } });
    const target = await render();
    const field = await enter(target, '@ren Please review.');
    keydown(field, 'Enter');
    await settle();
    expect(field.value).toBe('');
    expect(field.placeholder).toBe('Type to continue…');

    await enter(target, '/etc/hosts needs a check');
    keydown(field, 'Enter');
    await settle();
    expect(field.value).toBe('');
    expect(field.placeholder).toBe('Message the agent…');
  });

  it('ignores other Agents in a direct chat but supports humans and the resident', async () => {
    const conversation = conversationRegistry.conversations.s1;
    conversation.durable = true;
    conversation.isStreaming = true;
    conversationDirectory.members = [{ ...iris, id: 's1' }, ren];
    const send = vi.spyOn(connection, 'send').mockResolvedValue({ id: 'r', success: true, data: { outcome: 'handled' } });
    const target = await render();
    const field = await enter(target, 'Review this @');
    expect(target.textContent).toContain('@iris');
    expect(target.textContent).toContain('@tom');
    expect(target.textContent).not.toContain('@sage');
    await enter(target, 'Review this @sage ');
    expect(target.querySelector('mark')).toBeNull();
    expect(target.querySelector('[aria-label="Steer"]')).not.toBeNull();
    await enter(target, '@iris @tom @sage ');
    expect([...target.querySelectorAll('mark')].map((mark) => mark.textContent)).toEqual(['@iris', '@tom']);
    expect(target.querySelector('[aria-label="Steer"]')).not.toBeNull();
    await enter(target, '@sage @to');
    keydown(field, 'Enter');
    await settle();
    expect(field.value).toBe('@sage @tom ');
    expect(target.querySelector('[aria-label="Message delivery options"]')).toBeNull();
    target.querySelector<HTMLButtonElement>('[aria-label="Send"]')!.click();
    await settle();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: '@sage @tom' }));
    expect(target.querySelector('[aria-label="Steer"]')).not.toBeNull();
  });

  it.each([false, true])('shows the previous Team address until a new mention takes over (mobile=%s)', async (mobile) => {
    setMobile(mobile);
    const conversation = conversationRegistry.conversations.s1;
    conversation.team = conversation.durable = true;
    conversationDirectory.members = [ren, iris];
    conversationDirectory.teamRecipients = [iris];
    const target = await render();
    const field = await enter(target, 'Why?');
    const address = target.querySelector<HTMLButtonElement>('[aria-label="Mention a Team member"]')!;
    expect(address.textContent).toContain('@iris');
    expect(field.value).toBe('Why?');
    address.click();
    await settle();
    expect(field.value).toBe('Why? @');
    keydown(field, 'Tab');
    await settle();
    expect(field.value).toBe('Why? @ren ');
    expect(address.textContent).toContain('@ren');
    expect(address.textContent).not.toContain('@iris');
    conversation.messages = [
      { role: 'user', username: 'user', content: [{ type: 'text', text: field.value }], teamRecipients: [ren] },
      { role: 'user', username: ren.id, content: [{ type: 'text', text: '@iris Thoughts?' }], teamRecipients: [iris] },
    ];
    await enter(target, 'Anything else?');
    expect(address.textContent).toContain('@ren');
    expect(field.value).toBe('Anything else?');
  });

  it('restricts a Team to its roster, posts without a model or a workspace and does not recall guest posts', async () => {
    const conversation = conversationRegistry.conversations.s1;
    conversation.team = conversation.durable = true;
    conversation.conversationName = 'Review';
    conversation.messages = [{ role: 'user', author: iris, content: [{ type: 'text', text: 'From Iris' }] }];
    conversationDirectory.members = [ren, iris];
    const send = vi.spyOn(connection, 'send').mockResolvedValue({ id: 'r', success: true, data: { outcome: 'handled' } });
    const target = await render();
    const field = await enter(target, 'What changed, @');
    expect(field.placeholder).toBe('Message Review…');
    keydown(field, 'Enter', { ctrlKey: true });
    await settle();
    expect(field.value).toBe('What changed, @');
    expect(send).not.toHaveBeenCalled();
    expect(target.textContent).toContain('@ren');
    expect(target.textContent).toContain('@iris');
    expect(target.textContent).not.toContain('@sage');
    expect(target.textContent).not.toContain('@tom');
    expect(target.querySelector('[aria-label="Context and token usage"]')).toBeNull();
    await enter(target, '@sage @tom @iris ');
    expect([...target.querySelectorAll('mark')].map((mark) => mark.textContent)).toEqual(['@iris', '@iris']);
    expect(target.querySelector('#team-recipients mark svg')).not.toBeNull();
    expect(field.value).toBe('@sage @tom @iris ');
    await enter(target, 'What changed, @');
    keydown(field, 'Tab');
    await settle();
    keydown(field, 'Enter');
    await settle();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: 'What changed, @ren' }));
    expect(send).toHaveBeenCalledTimes(1);
    keydown(field, 'ArrowUp');
    await settle();
    expect(field.value).toBe('');
  });
});

describe('composer autocomplete keyboard behavior', () => {
  it.each(['submit_chat_message', 'prompt'])('keeps the selected conversation ID through edits, copying and %s delivery', async (type) => {
    setupConversation('office~abc-123');
    conversationRegistry.conversations['office~abc-123'].conversationName = 'Auth migration';
    setupConversation();
    if (type === 'prompt') {
      conversationRegistry.conversations.s1.features = [];
    }
    const send = vi.spyOn(connection, 'send').mockResolvedValue({ id: 'r', success: true, data: { outcome: 'started' } });
    const target = await render();
    const field = await enter(target, 'Ask #amig');
    expect(keydown(field, 'Enter').defaultPrevented).toBe(true);
    await settle();
    expect(field.value).toBe('Ask #Auth migration ');
    expect(target.querySelector('a[href="/conversations/office~abc-123"]')?.textContent).toBe('#Auth migration');
    await enter(target, field.value + 'about login');
    conversationRegistry.switchTo('office~abc-123');
    await settle();
    conversationRegistry.conversations['office~abc-123'].conversationName = 'Login';
    conversationRegistry.switchTo('s1');
    await settle();
    expect(field.value).toBe('Ask #Auth migration about login');
    field.select();
    const copy = new Event('copy', { bubbles: true, cancelable: true });
    const setData = vi.fn();
    Object.defineProperty(copy, 'clipboardData', { value: { setData } });
    field.dispatchEvent(copy);
    const message = 'Ask [#Auth migration](conversation:office~abc-123) about login';
    expect(setData).toHaveBeenCalledWith('text/plain', message);
    keydown(field, 'Enter');
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ type, message })));
  });

  it('pastes two identically named references and removes only the first destination', async () => {
    setupConversation();
    const target = await render();
    const field = await enter(target, 'Ask [#Review](conversation:one) and [#Review](conversation:two)');
    expect(field.value).toBe('Ask #Review and #Review');
    field.setSelectionRange(11, 11);
    field.dispatchEvent(new InputEvent('beforeinput', { inputType: 'deleteContentBackward', cancelable: true, bubbles: true }));
    await settle();
    expect(field.value).toBe('Ask  and #Review');
    expect(conversationRegistry.viewed?.draftText).toBe('Ask  and [#Review](conversation:two)');
  });

  it('closes an empty draft on Escape but ignores composition and held keys', async () => {
    const { rotation } = await import('#lib/stores/rotation.svelte.js');
    const close = vi.spyOn(rotation, 'close').mockImplementation(() => {});
    setupConversation();
    const textarea = composer(await render({ draft: true }));
    textarea.focus();
    keydown(textarea, 'Escape', { isComposing: true });
    keydown(textarea, 'Escape', { repeat: true });
    expect(close).not.toHaveBeenCalled();

    keydown(textarea, 'Escape');
    expect(close).toHaveBeenCalledWith('s1');
  });

  it('keeps drafts with text or attachments open on Escape', async () => {
    const { rotation } = await import('#lib/stores/rotation.svelte.js');
    const close = vi.spyOn(rotation, 'close').mockImplementation(() => {});
    setupConversation();
    const target = await render({ draft: true });
    keydown(await enter(target, 'Keep this'), 'Escape');
    await enter(target, '');
    conversationRegistry.conversations.s1.chatDraftImages = ['data:image/png;base64,AAA'];
    await settle();
    keydown(composer(target), 'Escape');
    expect(close).not.toHaveBeenCalled();
  });

  it('dismisses autocomplete before Escape aborts a streaming conversation', async () => {
    setupConversation();
    conversationRegistry.conversations.s1.isStreaming = true;
    commandStore.setCommands('s1', [{ name: 'alpha', description: 'First command', hasArgCompletions: false }]);
    const send = vi.spyOn(connection, 'send').mockResolvedValue({ id: 'abort', success: true, data: { steering: [], followUp: [] } });
    const target = await render();
    const textarea = await enter(target, '/');
    expect(target.textContent).toContain('First command');

    keydown(textarea, 'Escape');
    await settle();
    expect(target.textContent).not.toContain('First command');
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'abort' }));

    keydown(textarea, 'Escape');
    await settle();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'abort', conversationId: 's1' }));
  });

  it.each(['/unmatched', 'inspect @missing'])('aborts on the first Escape when %s has no visible suggestions', async (draft) => {
    setupConversation();
    conversationRegistry.conversations.s1.isStreaming = true;
    const send = vi.spyOn(connection, 'send').mockResolvedValue({ id: 'abort', success: true, data: { steering: [], followUp: [] } });
    const target = await render();
    const textarea = await enter(target, draft);

    keydown(textarea, 'Escape');
    await settle();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'abort', conversationId: 's1' }));
  });

  it('lets Tab and Shift+Tab pass and submits text when no commands match', async () => {
    setupConversation();
    commandStore.setCommands('s1', [{ name: 'alpha', description: 'First', hasArgCompletions: false }]);
    const sent = vi.spyOn(connection, 'send').mockResolvedValue({ id: 'prompt', success: true, data: { outcome: 'handled' } });
    const target = await render();
    const textarea = await enter(target, '/unmatched');

    expect(keydown(textarea, 'Tab').defaultPrevented).toBe(false);
    expect(keydown(textarea, 'Tab', { shiftKey: true }).defaultPrevented).toBe(false);
    expect(keydown(textarea, 'ArrowUp').defaultPrevented).toBe(false);
    expect(keydown(textarea, 'ArrowDown').defaultPrevented).toBe(false);
    expect(keydown(textarea, 'Enter').defaultPrevented).toBe(true);
    await settle();

    expect(sent).toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message', conversationId: 's1', message: '/unmatched' }));
  });

  it('offers file references without exposing slash commands', async () => {
    setupConversation();
    const conversation = conversationRegistry.conversations.s1;
    conversation.harnessId = 'registered-tool';
    conversation.features = ['fileReferences'];
    commandStore.setCommands('s1', [{ name: 'alpha', description: 'First command', hasArgCompletions: false }]);
    vi.useFakeTimers();
    vi.spyOn(connection, 'send').mockResolvedValue({ id: 'references', success: true, data: { items: [{ label: 'guide.md', value: 'guide.md' }] } });
    const target = await render();

    await enter(target, '/alpha');
    expect(target.textContent).not.toContain('First command');

    await enter(target, 'Read @gui');
    await vi.runOnlyPendingTimersAsync();
    await settle();
    expect(target.textContent).toContain('guide.md');
  });

  it('updates an open slash query when prompt command suggestions arrive or clear', async () => {
    setupConversation();
    conversationRegistry.conversations.s1.features = [];
    commandStore.setCommands('s1', [{ name: 'native', description: 'Native command', hasArgCompletions: false }]);
    const target = await render();
    const textarea = await enter(target, '/');

    expect(target.textContent).not.toContain('Native command');
    expect(keydown(textarea, 'Tab').defaultPrevented).toBe(false);

    conversationRegistry.handleEvent({
      type: 'conversation_prompt_commands',
      conversationId: 's1',
      cursor: 1,
      features: ['promptCommands'],
      promptCommands: [{ name: 'review', description: 'Review changes' }],
    });
    await settle();
    expect(target.textContent).toContain('Review changes');
    expect(target.textContent).not.toContain('Native command');

    conversationRegistry.handleEvent({ type: 'conversation_prompt_commands', conversationId: 's1', cursor: 2, features: ['promptCommands'], promptCommands: [] });
    await settle();
    expect(target.textContent).not.toContain('Review changes');
    expect(keydown(textarea, 'Tab').defaultPrevented).toBe(false);

    await enter(target, '');
    expect(target.querySelector('button[title="Slash commands"]')).toBeNull();
  });

  it('picks a prompt command with the slash shortcut and sends it with the user’s arguments', async () => {
    setupConversation();
    setMobile(true);
    vi.useFakeTimers();
    commandStore.setCommands('s1', [{ name: 'new', description: 'Native command', hasArgCompletions: true }]);
    conversationRegistry.handleEvent({
      type: 'conversation_prompt_commands',
      conversationId: 's1',
      cursor: 1,
      features: ['pimoteNewConversation', 'promptCommands'],
      promptCommands: [{ name: 'new', description: 'Create a workspace', argumentHint: '<workspace>' }],
    });
    const sent = vi.spyOn(connection, 'send').mockResolvedValue({ id: 'prompt', success: true, data: { outcome: 'started' } });
    const target = await render();
    target.querySelector<HTMLButtonElement>('button[title="Slash commands"]')!.click();
    await settle();

    const choice = Array.from(target.querySelectorAll('button')).find((button) => button.textContent?.includes('Create a workspace'));
    expect(choice).toBeDefined();
    expect(target.textContent).not.toContain('Start a new conversation');
    choice!.click();
    await settle();
    const textarea = composer(target);
    expect(textarea.value).toBe('/new ');
    expect(target.textContent).toContain('<workspace>');

    await enter(target, '/new demo');
    await vi.runOnlyPendingTimersAsync();
    expect(sent).not.toHaveBeenCalled();

    keydown(textarea, 'Enter');
    await settle();
    expect(sent).toHaveBeenCalledWith(expect.objectContaining({ type: 'prompt', conversationId: 's1', message: '/new demo' }));
  });

  it('does not trap Tab or Enter while file suggestions are loading', async () => {
    setupConversation();
    vi.useFakeTimers();
    const sent = vi.spyOn(connection, 'send').mockResolvedValue({ id: 'prompt', success: true, data: { outcome: 'started' } });
    const target = await render();
    const textarea = await enter(target, 'inspect @missing');

    expect(keydown(textarea, 'Tab').defaultPrevented).toBe(false);
    expect(keydown(textarea, 'Tab', { shiftKey: true }).defaultPrevented).toBe(false);
    expect(keydown(textarea, 'Enter').defaultPrevented).toBe(true);
    await settle();

    expect(sent).toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message', conversationId: 's1', message: 'inspect @missing' }));
  });

  it('selects a highlighted completion while leaving Shift+Tab available', async () => {
    setupConversation();
    commandStore.setCommands('s1', [
      { name: 'alpha', description: 'First', hasArgCompletions: false },
      { name: 'beta', description: 'Second', hasArgCompletions: false },
    ]);
    const sent = vi.spyOn(connection, 'send');
    const target = await render();
    const textarea = await enter(target, '/');

    expect(keydown(textarea, 'Tab', { shiftKey: true }).defaultPrevented).toBe(false);
    expect(textarea.value).toBe('/');
    expect(keydown(textarea, 'ArrowDown').defaultPrevented).toBe(true);
    await settle();
    expect(keydown(textarea, 'Enter').defaultPrevented).toBe(true);
    await settle();

    expect(textarea.value).toBe('/beta ');
    expect(document.activeElement).toBe(textarea);
    expect(sent).not.toHaveBeenCalled();
  });

  it('accepts a visible completion with Tab', async () => {
    setupConversation();
    commandStore.setCommands('s1', [{ name: 'alpha', description: 'First', hasArgCompletions: false }]);
    const target = await render();
    const textarea = await enter(target, '/');

    expect(keydown(textarea, 'Tab').defaultPrevented).toBe(true);
    await settle();
    expect(textarea.value).toBe('/alpha ');
    expect(document.activeElement).toBe(textarea);
  });

  it('clears the previous conversation autocomplete when switching conversations', async () => {
    setupConversation();
    conversationRegistry.addConversation('s2', '/workspace/s2', 's2');
    conversationRegistry.conversations.s2.draftText = 'next draft';
    commandStore.setCommands('s1', [{ name: 'alpha', description: 'First', hasArgCompletions: false }]);
    const sent = vi.spyOn(connection, 'send').mockResolvedValue({ id: 'prompt', success: true, data: { outcome: 'started' } });
    const target = await render();
    await enter(target, '/');

    conversationRegistry.switchTo('s2');
    await settle();
    const textarea = composer(target);
    expect(textarea.value).toBe('next draft');
    keydown(textarea, 'Enter');
    await settle();
    expect(sent).toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message', conversationId: 's2', message: 'next draft' }));
  });
});

describe('composer recap', () => {
  it.each([false, true])('lists the local command and preserves the remaining draft and attachment (mobile: %s)', async (mobile) => {
    setMobile(mobile);
    setupConversation();
    recapDialog.setEligible('s1', true);
    const send = vi.spyOn(connection, 'send');
    conversationRegistry.conversations.s1.isStreaming = true;
    const target = await render();
    conversationRegistry.conversations.s1.chatDraftImages = ['data:image/png;base64,AAA'];
    const textarea = await enter(target, '/');
    const option = [...target.querySelectorAll('button')].find((button) => button.textContent?.includes('Open the conversation recap'));
    expect(option).toBeDefined();
    option!.click();
    await settle();
    expect(recapDialog.take('s1')).toBe(true);
    expect(textarea.value).toBe('');
    await enter(target, '/recap keep this draft');
    target.querySelector<HTMLButtonElement>('button[title="Steer"]')!.click();
    await settle();

    expect(recapDialog.take('s1')).toBe(true);
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message' }));
    expect(textarea.value).toBe('keep this draft');
    expect(conversationRegistry.conversations.s1.draftText).toBe('keep this draft');
    expect(target.querySelector('img[alt="Staged"]')).not.toBeNull();
  });

  it('hides an unavailable recap and never dispatches its name as a Pi command', async () => {
    setupConversation();
    const send = vi.spyOn(connection, 'send');
    commandStore.setCommands('s1', [{ name: 'recap', description: 'Remote recap', hasArgCompletions: true }]);
    const target = await render();
    const textarea = await enter(target, '/recap');
    expect(target.textContent).not.toMatch(/remote recap|conversation recap/i);
    keydown(textarea, 'Enter');
    await settle();

    expect(textarea.value).toBe('');
    expect(recapDialog.take('s1')).toBe(false);
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message' }));
  });

  it('does not abort an active run when Escape comes from a modal', async () => {
    setupConversation();
    conversationRegistry.conversations.s1.isStreaming = true;
    const send = vi.spyOn(connection, 'send');
    await render();
    const modal = document.createElement('div');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    const button = document.createElement('button');
    modal.append(button);
    document.body.append(modal);
    button.focus();
    keydown(button, 'Escape');
    await settle();
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'abort' }));
  });
});

describe('composer on conversation navigation', () => {
  it('leaves the composer blank between conversations', async () => {
    setupConversation();
    const target = await render();
    await enter(target, '!pwd');

    conversationRegistry.goHome();
    await settle();
    expect(composer(target).value).toBe('');
    expect(target.querySelector('textarea:placeholder-shown')).toBeNull();

    conversationRegistry.switchTo('s1');
    await settle();
    expect(composer(target).value).toBe('!pwd');
  });

  it('focuses the composer when a conversation view opens', async () => {
    setupConversation();
    const target = await render();
    expect(document.activeElement).toBe(composer(target));
  });

  it('focuses the active editor when switching to an open conversation', async () => {
    setupConversation();
    conversationRegistry.addConversation('s2', '/workspace/s2', 's2');
    conversationRegistry.conversations.s2.draftText = '!git status';
    const target = await render();
    const conversationButton = document.createElement('button');
    document.body.append(conversationButton);
    conversationButton.focus();

    conversationRegistry.switchTo('s2');
    await settle();

    expect(composer(target).getAttribute('aria-label')).toBe('Bash command');
    expect(document.activeElement).toBe(composer(target));
  });

  it('gives the composer focus through an automatic arrival and dismisses context on the first keystroke', async () => {
    const { default: Transition } = await import('./RotationTransition.svelte');
    const { rotation } = await import('#lib/stores/rotation.svelte.js');
    setupConversation();
    conversationRegistry.addConversation('s2', '/tasks/export', 'Export');
    conversationRegistry.conversations.s2.conversationName = 'Write CSV';
    conversationRegistry.conversations.s2.messages = [userMessage(61_000), { role: 'user', username: 'Other', content: [{ type: 'text', text: 'Not my message' }] }];
    rotation.snapshot = { ...rotation.snapshot, tasks: [{ id: 'export', name: 'Export', path: '/tasks/export', primary: '/repos/reports' }] };
    const target = await render();
    mounted.push(mount(Transition, { target }));
    conversationRegistry.switchTo('s2', { automatic: true });
    await settle();
    expect(document.activeElement).toBe(composer(target));
    expect(target.textContent).toMatch(/Export.*reports.*Write CSV.*Include dates/s);
    expect(target.textContent).not.toContain('Not my message');
    keydown(composer(target), 'a');
    await settle();
    expect(target.textContent).not.toContain('Include dates');
  });

  it('shows quoted feedback and attachments without their transport markup on automatic arrival', async () => {
    const { default: Transition } = await import('./RotationTransition.svelte');
    setupConversation();
    conversationRegistry.addConversation('s2', '/tasks/export', 'Export');
    const quote = {
      ref: 'passage:1',
      source: 'passage:1',
      title: 'CSV format',
      body: 'Include dates & totals',
      passage: { conversationId: 's2', message: 'entry:1', block: '0', start: 0, end: 10, excerpt: 'CSV format' },
    };
    const file = { name: 'sample.csv', bytes: 12, path: '/tmp/pimote/attachments/sample.csv' };
    const message = userMessage(61_000, withAttachments(encodeReply([quote], ''), [file]));
    const destination = conversationRegistry.conversations.s2;
    destination.messages = [{ ...message, content: [...message.content, { type: 'image', image: { url: '/i/example', mimeType: 'image/png' } }] }];
    destination.firstMessage = conversationRegistry.firstUserMessage(destination.messages);
    const target = await render();
    mounted.push(mount(Transition, { target }));
    conversationRegistry.switchTo('s2', { automatic: true });
    await settle();
    const reminder = target.querySelector('[role="status"]')!;
    expect(reminder.textContent).toContain(quote.title);
    expect(reminder.textContent).toContain(quote.body);
    expect(reminder.textContent).toContain(file.name);
    expect(reminder.textContent).not.toMatch(/<passage|Attached files|\/tmp\//);
    expect(reminder.querySelector('img')?.getAttribute('src')).toBe('/i/example');
  });

  it('only shows a reminder when the latest interaction is over a minute old at arrival', async () => {
    const { default: Transition } = await import('./RotationTransition.svelte');
    vi.useFakeTimers();
    setupConversation();
    const target = await render();
    mounted.push(mount(Transition, { target }));
    conversationRegistry.addConversation('s2', '/tasks/export', 'Export');
    conversationRegistry.conversations.s2.messages = [userMessage(90_000), userMessage(60_000)];
    conversationRegistry.switchTo('s2', { automatic: true });
    await settle();
    expect(target.textContent).not.toContain('Export');
    await vi.advanceTimersByTimeAsync(1);
    conversationRegistry.switchTo('s1');
    await settle();
    conversationRegistry.switchTo('s2', { automatic: true });
    await settle();
    expect(target.textContent).toContain('Include dates');
  });

  it('dismisses the conversation reminder without typing and shows the next automatic arrival', async () => {
    const { default: Transition } = await import('./RotationTransition.svelte');
    setupConversation();
    const target = await render();
    mounted.push(mount(Transition, { target }));
    conversationRegistry.addConversation('s2', '/tasks/export', 'Export');
    conversationRegistry.conversations.s1.messages = [userMessage(61_000)];
    conversationRegistry.conversations.s2.messages = [userMessage(61_000)];
    conversationRegistry.switchTo('s2', { automatic: true });
    await settle();
    target.querySelector<HTMLButtonElement>('button[aria-label="Dismiss conversation reminder"]')!.click();
    await settle();
    expect(target.textContent).not.toContain('Export');
    conversationRegistry.switchTo('s1', { automatic: true });
    await settle();
    target.querySelector<HTMLElement>('[role="status"]')!.click();
    await settle();
    expect(target.querySelector('button[aria-label="Dismiss conversation reminder"]')).not.toBeNull();
    composer(target).click();
    await settle();
    expect(target.querySelector('button[aria-label="Dismiss conversation reminder"]')).toBeNull();
  });

  it.each([
    [1500, 'Include dates'],
    [2400, 'Include dates and totals in the exported CSV'],
    [7500, 'Include dates '.repeat(30)],
  ])('dismisses automatic context after %i ms', async (duration, text) => {
    const { default: Transition } = await import('./RotationTransition.svelte');
    vi.useFakeTimers();
    setupConversation();
    const target = await render();
    mounted.push(mount(Transition, { target }));
    conversationRegistry.addConversation('s2', '/tasks/export', 'Export');
    conversationRegistry.conversations.s2.messages = [userMessage(61_000, text)];
    conversationRegistry.switchTo('s2', { automatic: true });
    await settle();
    await vi.advanceTimersByTimeAsync(duration - 1);
    expect(target.textContent).toContain('Export');
    await vi.advanceTimersByTimeAsync(1);
    expect(target.textContent).not.toContain('Export');
  });

  it('skips automatic context when a question is open', async () => {
    const { default: Transition } = await import('./RotationTransition.svelte');
    setupConversation();
    const target = await render();
    mounted.push(mount(Transition, { target }));
    conversationRegistry.addConversation('s2', '/tasks/export', 'Export');
    conversationRegistry.conversations.s2.messages = [userMessage(61_000)];
    requests.add('s2');
    conversationRegistry.conversations.s2.conversationName = 'Pending question';
    conversationRegistry.switchTo('s2', { automatic: true });
    await settle();
    expect(target.textContent).not.toContain('Pending question');
  });

  it('does not focus the composer over an extension question', async () => {
    setupConversation();
    requests.add('s1');
    const target = await render();
    expect(document.activeElement).not.toBe(composer(target));
  });

  it('does not take focus from an open modal when switching conversations', async () => {
    setupConversation();
    conversationRegistry.addConversation('s2', '/workspace/s2', 's2');
    const target = await render();
    const modal = document.createElement('div');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    const input = document.createElement('input');
    modal.append(input);
    document.body.append(modal);
    input.focus();

    conversationRegistry.switchTo('s2');
    await settle();
    expect(document.activeElement).toBe(input);
    expect(document.activeElement).not.toBe(composer(target));
  });

  it('does not steal focus from another control on updates or remote replacement', async () => {
    setupConversation();
    const target = await render();
    const other = document.createElement('button');
    document.body.append(other);
    other.focus();
    conversationRegistry.conversations.s1.isStreaming = true;
    await settle();
    expect(document.activeElement).toBe(other);

    conversationRegistry.replaceConversation('s1', 's2', '/workspace/s2', 's2');
    await settle();
    expect(document.activeElement).toBe(other);
    expect(composer(target).disabled).toBe(false);
  });

  it.each([false, true])('focuses a new conversation only if the user has not moved focus while it opens (moved=%s)', async (moved) => {
    setupConversation();
    const target = await render();
    const start = document.createElement('button');
    const other = document.createElement('button');
    document.body.append(start, other);
    start.focus();
    const response = deferred<PimoteResponse>();
    vi.spyOn(connection, 'send').mockImplementation((request) => {
      if (request.type === 'open_conversation') {
        return response.promise;
      }
      return Promise.resolve({ id: 'background', success: false });
    });

    const opening = openNewConversation('/workspace/new');
    await settle();
    expect(document.activeElement).toBe(composer(target));
    await enter(target, 'draft while starting');
    if (moved) {
      other.focus();
    }
    response.resolve({ id: 'open', success: true, data: { conversationId: 'new-conversation' } });
    await opening;
    await settle();

    expect(composer(target).disabled).toBe(false);
    expect(composer(target).value).toBe('draft while starting');
    expect(document.activeElement).toBe(moved ? other : composer(target));
  });

  it('recovers typing on retry without overwriting the previous conversation draft', async () => {
    setupConversation();
    const target = await render();
    await enter(target, 'previous conversation');
    const first = deferred<PimoteResponse>();
    vi.spyOn(connection, 'send')
      .mockResolvedValue({ id: 'retry', success: true, data: { conversationId: 'retry' } })
      .mockReturnValueOnce(first.promise);
    const opening = openNewConversation('/workspace/new');
    await settle();
    await enter(target, 'new conversation');
    first.resolve({ id: 'open', success: false, error: 'failed' });
    await opening;
    await settle();
    expect(composer(target).value).toBe('previous conversation');

    await openNewConversation('/workspace/new');
    await settle();
    expect(composer(target).value).toBe('new conversation');
  });

  it('focuses an existing conversation when switching away from a pending conversation', async () => {
    setupConversation();
    const target = await render();
    const response = deferred<PimoteResponse>();
    vi.spyOn(connection, 'send').mockReturnValue(response.promise);
    const opening = openNewConversation('/workspace/new');
    await settle();

    const conversationButton = document.createElement('button');
    document.body.append(conversationButton);
    conversationButton.focus();
    conversationRegistry.switchTo('s1');
    await settle();
    expect(document.activeElement).toBe(composer(target));

    response.resolve({ id: 'open', success: false, error: 'failed' });
    await opening;
  });

  it('does not open the mobile keyboard on conversation open or switch', async () => {
    setMobile(true);
    setupConversation();
    conversationRegistry.addConversation('s2', '/workspace/s2', 's2');
    const target = await render();
    expect(document.activeElement).not.toBe(composer(target));

    const conversationButton = document.createElement('button');
    document.body.append(conversationButton);
    conversationButton.focus();
    conversationRegistry.switchTo('s2');
    await settle();
    expect(document.activeElement).toBe(conversationButton);

    composer(target).focus();
    conversationRegistry.switchTo('s1', { automatic: true });
    await settle();
    expect(document.activeElement).not.toBe(composer(target));
  });
});

describe('composer history recall', () => {
  function seedUserMessages(...texts: Array<string>) {
    conversationRegistry.conversations.s1.messages = texts.map((text) => ({
      role: 'user',
      content: [{ type: 'text', text }],
    }));
  }

  it('does not intercept ArrowUp when no history exists', async () => {
    setupConversation();
    const target = await render();
    const textarea = composer(target);
    textarea.focus();

    expect(keydown(textarea, 'ArrowUp').defaultPrevented).toBe(false);
    expect(keydown(textarea, 'ArrowDown').defaultPrevented).toBe(false);
  });

  it('walks transcript user messages with ArrowUp and ArrowDown, restoring the draft', async () => {
    setupConversation();
    seedUserMessages('first prompt', 'second prompt');
    const target = await render();
    const textarea = composer(target);
    textarea.focus();

    expect(keydown(textarea, 'ArrowUp').defaultPrevented).toBe(true);
    await settle();
    expect(textarea.value).toBe('second prompt');
    expect(textarea.selectionStart).toBe('second prompt'.length);

    expect(keydown(textarea, 'ArrowUp').defaultPrevented).toBe(true);
    await settle();
    expect(textarea.value).toBe('first prompt');

    expect(keydown(textarea, 'ArrowDown').defaultPrevented).toBe(true);
    await settle();
    expect(textarea.value).toBe('second prompt');

    expect(keydown(textarea, 'ArrowDown').defaultPrevented).toBe(true);
    await settle();
    expect(textarea.value).toBe('');
  });

  it('recalls a queued steering message with ArrowUp and dequeues it', async () => {
    setupConversation();
    const sent: Array<Record<string, unknown>> = [];
    vi.spyOn(connection, 'send').mockImplementation(async (command) => {
      const payload = command as unknown as Record<string, unknown>;
      sent.push(payload);
      if (payload.type === 'dequeue_steering') {
        return { id: 'r', success: true, data: { steering: [payload.message], followUp: [] } };
      }
      return { id: 'r', success: true };
    });
    conversationRegistry.conversations.s1.pendingSteeringMessages = ['queued one', 'queued two'];
    const target = await render();
    const textarea = composer(target);
    textarea.focus();

    expect(keydown(textarea, 'ArrowUp').defaultPrevented).toBe(true);
    await settle();
    expect(textarea.value).toBe('queued two');
    expect(sent).toContainEqual(expect.objectContaining({ type: 'dequeue_steering', message: 'queued two' }));

    expect(keydown(textarea, 'ArrowUp').defaultPrevented).toBe(true);
    await settle();
    expect(textarea.value).toBe('queued one');
    expect(sent).toContainEqual(expect.objectContaining({ type: 'dequeue_steering', message: 'queued one' }));
  });

  it('keeps multiline caret navigation and stashes the draft at the first-line boundary', async () => {
    setupConversation();
    seedUserMessages('older message');
    const target = await render();
    const textarea = await enter(target, 'line one\nline two');

    expect(keydown(textarea, 'ArrowUp').defaultPrevented).toBe(false);
    expect(textarea.value).toBe('line one\nline two');

    textarea.setSelectionRange(0, 0);
    expect(keydown(textarea, 'ArrowUp').defaultPrevented).toBe(true);
    await settle();
    expect(textarea.value).toBe('older message');

    expect(keydown(textarea, 'ArrowDown').defaultPrevented).toBe(true);
    await settle();
    expect(textarea.value).toBe('line one\nline two');
    expect(textarea.selectionStart).toBe('line one\nline two'.length);
  });

  it('exits history mode when the user edits the recalled text', async () => {
    setupConversation();
    seedUserMessages('older message');
    const target = await render();
    const textarea = composer(target);
    textarea.focus();

    keydown(textarea, 'ArrowUp');
    await settle();
    expect(textarea.value).toBe('older message');

    textarea.value = 'older message!';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();

    expect(keydown(textarea, 'ArrowDown').defaultPrevented).toBe(false);
    expect(textarea.value).toBe('older message!');
  });

  it('shows history chevrons while navigating and hides them back at the draft', async () => {
    setupConversation();
    seedUserMessages('older message', 'newer message');
    const target = await render();
    const textarea = composer(target);
    textarea.focus();

    const nav = () => target.querySelector('[data-testid="composer-history-nav"]');
    expect(nav()).toBeNull();

    keydown(textarea, 'ArrowUp');
    await settle();
    expect(textarea.value).toBe('newer message');
    expect(nav()).not.toBeNull();
    // Newest entry: one entry above, draft below.
    expect(nav()!.querySelectorAll('svg')).toHaveLength(2);

    keydown(textarea, 'ArrowUp');
    await settle();
    expect(textarea.value).toBe('older message');
    expect(nav()!.querySelectorAll('svg')).toHaveLength(1);

    keydown(textarea, 'ArrowDown');
    keydown(textarea, 'ArrowDown');
    await settle();
    expect(textarea.value).toBe('');
    expect(nav()).toBeNull();
  });

  it('drops straight to the draft with End from the end of a recalled entry', async () => {
    setupConversation();
    seedUserMessages('older message', 'newer message');
    conversationRegistry.conversations.s1.draftText = 'draft in progress';
    const target = await render();
    const textarea = composer(target);
    textarea.focus();

    // Deep in history, one End skips every newer entry.
    keydown(textarea, 'ArrowUp');
    keydown(textarea, 'ArrowUp');
    await settle();
    expect(textarea.value).toBe('older message');
    expect(textarea.selectionStart).toBe('older message'.length);

    expect(keydown(textarea, 'End').defaultPrevented).toBe(true);
    await settle();
    expect(textarea.value).toBe('draft in progress');
    expect(textarea.selectionStart).toBe('draft in progress'.length);
    expect(target.querySelector('[data-testid="composer-history-nav"]')).toBeNull();
    expect(keydown(textarea, 'ArrowDown').defaultPrevented).toBe(false);
  });

  it('keeps End native while the caret sits before the end of a recalled entry', async () => {
    setupConversation();
    seedUserMessages('older message');
    conversationRegistry.conversations.s1.draftText = 'my draft';
    const target = await render();
    const textarea = composer(target);
    textarea.focus();

    keydown(textarea, 'ArrowUp');
    await settle();
    textarea.setSelectionRange(0, 0);
    expect(keydown(textarea, 'End').defaultPrevented).toBe(false);
    expect(textarea.value).toBe('older message');
    expect(target.querySelector('[data-testid="composer-history-nav"]')).not.toBeNull();
  });

  it('leaves plain End native outside history mode', async () => {
    setupConversation();
    seedUserMessages('older message');
    const target = await render();
    const textarea = await enter(target, 'typed text');

    expect(keydown(textarea, 'End').defaultPrevented).toBe(false);
    expect(textarea.value).toBe('typed text');
  });

  it('resizes the composer when a recalled entry has more lines than the draft', async () => {
    setupConversation();
    seedUserMessages('alpha\nbeta');
    const target = await render();

    const lineCount = (element: HTMLTextAreaElement) => element.value.split('\n').length;
    Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', {
      configurable: true,
      get() {
        return lineCount(this) * 20;
      },
    });
    try {
      const textarea = await enter(target, 'hello');
      expect(textarea.style.height).toBe('20px');

      keydown(textarea, 'ArrowUp');
      await settle();
      expect(textarea.value).toBe('alpha\nbeta');
      expect(textarea.style.height).toBe('40px');

      keydown(textarea, 'ArrowDown');
      await settle();
      expect(textarea.value).toBe('hello');
      expect(textarea.style.height).toBe('20px');
    } finally {
      delete (HTMLTextAreaElement.prototype as unknown as Record<string, unknown>).scrollHeight;
    }
  });
});
