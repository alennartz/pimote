// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { Component } from 'svelte';
import type { PimoteConversationEvent, ConversationChatSnapshot } from '@pimote/shared';
import { connection } from '#lib/stores/connection.svelte.js';
import { branchTreeStore } from '#lib/stores/branch-tree-store.svelte.js';
import { commandStore } from '#lib/stores/command-store.svelte.js';
import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
import { userIdentity } from '#lib/stores/user-identity.svelte.js';
import { dismissShare, queueSharedFiles, queueSharedImages } from '#lib/stores/share-target.svelte.js';
import InputBar from './InputBar.svelte';
import MessageList from './MessageList.svelte';
import PendingSteeringMessages from './PendingSteeringMessages.svelte';
import StatusBar from './StatusBar.svelte';

Element.prototype.scrollIntoView ??= () => {};

const viewport = vi.hoisted(() => ({ mobile: false }));
vi.mock('#lib/mobile-viewport.svelte.js', () => ({ isMobileViewport: () => viewport.mobile }));

const mounted: Array<ReturnType<typeof mount>> = [];
const participants = ['Ada', 'Sam'];
const noPending = { participants, pending: [] };
let cursor = 0;

type CursorEvent = Extract<PimoteConversationEvent, { cursor: number }>;
type ConversationEventPayload<E = CursorEvent> = E extends CursorEvent ? Omit<E, 'cursor' | 'conversationId'> : never;

function dispatch(event: ConversationEventPayload): void {
  conversationRegistry.handleEvent({ ...event, conversationId: 'root', cursor: ++cursor });
}

function chat(snapshot: Partial<ConversationChatSnapshot> = {}): void {
  dispatch({ type: 'conversation_chat', chat: { ...noPending, ...snapshot } });
}

function resyncExternal(
  chatSnapshot?: ConversationChatSnapshot,
  { sharedChat = false, stageContext = sharedChat, isStreaming = true }: { sharedChat?: boolean; stageContext?: boolean; isStreaming?: boolean } = {},
): void {
  conversationRegistry.handleEvent({
    type: 'full_resync',
    conversationId: 'root',
    chat: chatSnapshot,
    messages: [],
    state: {
      conversationId: 'root',
      sessionFile: undefined,
      harnessId: 'registered-tool',
      features: ['queuedPrompts', 'imageInput', 'cancel', ...(stageContext ? (['stageContext'] as const) : []), ...(sharedChat ? (['sharedChat'] as const) : [])],
      model: null,
      thinkingLevel: 'off',
      availableThinkingLevels: [],
      isStreaming,
      isCompacting: false,
      autoCompactionEnabled: false,
      messageCount: 0,
    },
  });
}

async function render(component: Component): Promise<HTMLElement> {
  const target = document.createElement('div');
  document.body.append(target);
  mounted.push(mount(component, { target }));
  await tick();
  return target;
}

function button(container: ParentNode, name: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll<HTMLButtonElement>('button')].find((element) => (element.getAttribute('aria-label') ?? element.textContent?.trim()) === name);
}

async function draftIn(target: HTMLElement, text: string): Promise<HTMLTextAreaElement> {
  const field = target.querySelector<HTMLTextAreaElement>('#conversation-composer')!;
  field.value = text;
  field.dispatchEvent(new Event('input', { bubbles: true }));
  await tick();
  return field;
}

function key(element: HTMLElement, options: KeyboardEventInit = {}): void {
  element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...options }));
}

function touch(element: HTMLElement, type: string, y: number): void {
  if (type === 'pointerdown') {
    vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(new DOMRect(9, 84, 32, 32));
  }
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 25, clientY: y });
  Object.defineProperties(event, { pointerType: { value: 'touch' }, pointerId: { value: 1 } });
  element.dispatchEvent(event);
}

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  connection.ready = true;
  commandStore.clear();
  conversationRegistry.addConversation('root', '/workspace', 'workspace');
  conversationRegistry.switchTo('root');
  userIdentity.name = 'Ada';
  chat();
});

afterEach(async () => {
  for (const component of mounted.splice(0)) {
    await unmount(component);
  }
  document.body.replaceChildren();
  dismissShare();
  conversationRegistry.conversations = {};
  conversationRegistry.viewedConversationId = null;
  connection.ready = false;
  userIdentity.name = null;
  branchTreeStore.close();
  viewport.mobile = false;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('recalls only my prompts and unattributed history even after a peer leaves', async () => {
  for (const [username, text] of [
    [undefined, 'Legacy'],
    ['Ada', 'Mine'],
    ['Sam', 'Theirs'],
  ] as const) {
    dispatch({ type: 'message_end', message: { role: 'user', username, content: [{ type: 'text', text }] } });
  }
  const field = await draftIn(await render(InputBar), 'Unfinished');
  key(field, { key: 'ArrowUp', altKey: true });
  await tick();
  expect(field.value).toBe('Unfinished');
  chat({ participants: ['Ada'] });
  for (const [action, text] of [
    ['ArrowUp', 'Mine'],
    ['ArrowUp', 'Legacy'],
    ['ArrowDown', 'Mine'],
    ['ArrowDown', 'Unfinished'],
  ]) {
    key(field, { key: action });
    await tick();
    expect(field.value).toBe(text);
  }
});

it('uses Ctrl or Command+Enter for the current alternate delivery as the agent starts', async () => {
  chat({ participants: ['Ada'] });
  const send = vi.spyOn(connection, 'send').mockResolvedValue({ success: true, id: 'sent' });
  const target = await render(InputBar);
  const field = await draftIn(target, 'Context first');
  expect(target.textContent).not.toContain('Enter');

  button(target, 'Message delivery options')!.click();
  await tick();
  expect(button(document, 'Follow up')).toBeUndefined();
  expect(button(document, 'With next message')?.getAttribute('aria-keyshortcuts')).toBe('Control+Enter Meta+Enter');
  key(field, { altKey: true });
  await tick();
  expect(field.value).toBe('Context first');
  expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message' }));
  key(field, { ctrlKey: true });
  await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: 'Context first', delivery: 'nextTurn' })));
  expect(field.value).toBe('');

  await draftIn(target, 'More context');
  key(field, { metaKey: true });
  await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: 'More context', delivery: 'nextTurn' })));

  dispatch({ type: 'agent_start' });
  await draftIn(target, 'When done');
  button(target, 'Message delivery options')!.click();
  await tick();
  expect(button(document, 'With next message')?.hasAttribute('aria-keyshortcuts')).toBe(false);
  expect(button(document, 'Follow up')?.getAttribute('aria-keyshortcuts')).toBe('Control+Enter Meta+Enter');
  key(field, { altKey: true });
  await tick();
  expect(field.value).toBe('When done');
  expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: 'When done' }));
  key(field, { ctrlKey: true });
  await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: 'When done', delivery: 'followUp' })));

  await draftIn(target, 'One more thing');
  key(field, { metaKey: true });
  await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: 'One more thing', delivery: 'followUp' })));

  await draftIn(target, 'Immediately');
  key(field);
  await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: 'Immediately', delivery: 'steer' })));
});

it('keeps Enter for Send and Mod+Enter for context when sharing an idle chat', async () => {
  const send = vi.spyOn(connection, 'send').mockResolvedValue({ success: true, id: 'sent' });
  const target = await render(InputBar);
  const field = await draftIn(target, 'Context');
  expect(button(target, 'Send')).toBeDefined();
  key(field, { metaKey: true });
  await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: 'Context', delivery: 'nextTurn' })));
  await draftIn(target, 'Start');
  key(field);
  await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: 'Start', delivery: 'steer' })));
  await draftIn(target, 'Solo');
  chat({ participants: ['Ada'] });
  await tick();
  expect(button(target, 'Send')).toBeDefined();
  key(field);
  await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: 'Solo', delivery: 'steer' })));
});

it.each([false, true])('posts context from the delivery menu without steering or following up (mobile: %s)', async (mobile) => {
  viewport.mobile = mobile;
  const send = vi.spyOn(connection, 'send').mockResolvedValue({ success: true, id: 'sent' });
  dispatch({ type: 'agent_start' });
  const target = await render(InputBar);
  await draftIn(target, 'For later');
  button(target, 'Message delivery options')!.click();
  await tick();
  expect(button(document, 'Follow up')).toBeDefined();
  button(document, 'With next message')!.click();
  await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: 'For later', delivery: 'nextTurn' })));
  expect(send.mock.calls.filter(([command]) => command.type === 'submit_chat_message')).toHaveLength(1);
});

it.each([false, true])('keeps external Follow up while streaming and ordinary prompt when idle, stageContext=%s', async (stageContext) => {
  resyncExternal(undefined, { stageContext });
  const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => ({
    success: true,
    id: 'sent',
    data: { outcome: command.type === 'submit_chat_message' ? 'queued' : 'started' },
  }));
  const target = await render(InputBar);
  const field = await draftIn(target, 'When done');
  expect(button(target, 'Follow up')).toBeUndefined();
  expect(button(target, 'Send')?.disabled).toBe(true);

  chat({ participants: [] });
  await tick();
  expect(button(target, 'Steer')).toBeUndefined();
  expect(button(target, 'Message delivery options')).toBeUndefined();
  key(field, { ctrlKey: true });
  expect(send).not.toHaveBeenCalled();

  button(target, 'Follow up')!.click();
  await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: 'When done', delivery: 'followUp' })));

  dispatch({ type: 'agent_settled' });
  await draftIn(target, 'Now idle');
  expect(button(target, 'Follow up')).toBeUndefined();
  expect(Boolean(button(target, 'Message delivery options'))).toBe(stageContext);
  key(field);
  await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'prompt', message: 'Now idle' })));
});

it.each(['menu', 'Control+Enter', 'Meta+Enter'] as const)('stages external context without shared chat using %s', async (method) => {
  resyncExternal(undefined, { stageContext: true, isStreaming: false });
  const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => {
    if (command.type === 'submit_chat_message' && command.delivery === 'nextTurn') {
      dispatch({ type: 'message_start', role: 'user', clientMessageId: command.clientMessageId });
      dispatch({
        type: 'message_end',
        clientMessageId: command.clientMessageId,
        message: { role: 'user', content: [{ type: 'text', text: command.message }] },
      });
    }
    return { success: true, id: 'sent' };
  });
  const transcript = await render(MessageList);
  const composer = await render(InputBar);
  const field = await draftIn(composer, 'Context to stage');
  expect(button(composer, 'Send')?.disabled).toBe(false);

  if (method === 'menu') {
    button(composer, 'Message delivery options')!.click();
    await tick();
    expect(button(document, 'Follow up')).toBeUndefined();
    button(document, 'With next message')!.click();
  } else {
    key(field, { ctrlKey: method === 'Control+Enter', metaKey: method === 'Meta+Enter' });
  }

  await vi.waitFor(() => expect(transcript.textContent).toContain('Context to stage'));
  expect(send).toHaveBeenLastCalledWith(
    expect.objectContaining({ type: 'submit_chat_message', conversationId: 'root', message: 'Context to stage', delivery: 'nextTurn', clientMessageId: expect.any(String) }),
  );
  expect(field.value).toBe('');
  expect(button(composer, 'Send')).toBeDefined();
});

it('starts and controls an external shared kickoff, then offers only Follow up', async () => {
  resyncExternal(noPending, { sharedChat: true, isStreaming: false });
  const send = vi.spyOn(connection, 'send').mockResolvedValue({ success: true, id: 'sent' });
  const transcript = await render(MessageList);
  const target = await render(InputBar);
  const field = await draftIn(target, 'Context first');
  key(field, { ctrlKey: true });
  await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: 'Context first', delivery: 'nextTurn' })));

  await draftIn(target, 'Check this change');
  button(target, 'Send')!.click();
  await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: 'Check this change', delivery: 'steer' })));

  const now = Date.now();
  const kickoff = { startedAtMs: now, deadlineMs: now + 10_000, held: false };
  chat({ kickoff });
  await tick();
  button(transcript, 'Hold')!.click();
  await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'set_chat_hold', held: true })));
  chat({ kickoff: { ...kickoff, held: true } });
  await tick();
  expect(button(transcript, 'Resume')).toBeDefined();
  await vi.waitFor(() => expect(button(transcript, 'Run now')?.disabled).toBe(false));
  button(transcript, 'Run now')!.click();
  await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'run_chat_now' })));

  chat();
  dispatch({ type: 'agent_start' });
  await draftIn(target, '/review files');
  expect(button(transcript, 'Run now')).toBeUndefined();
  expect(button(target, 'Steer')).toBeUndefined();
  expect(button(target, 'Message delivery options')).toBeUndefined();
  button(target, 'Follow up')!.click();
  await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: '/review files', delivery: 'followUp' })));
});

it('sends an image-only external shared prompt through kickoff', async () => {
  resyncExternal(noPending, { sharedChat: true, isStreaming: false });
  const send = vi.spyOn(connection, 'send').mockResolvedValue({ success: true, id: 'sent' });
  const target = await render(InputBar);
  const image = `/i/${'a'.repeat(64)}`;
  queueSharedImages([image]);
  conversationRegistry.stageWorkspaceShare('root');
  await tick();
  button(target, 'Send')!.click();
  await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: '', images: [image], delivery: 'steer' })));
});

it.each([false, true])('keeps an idle external slash command out of staging and kickoff, sharedChat=%s', async (sharedChat) => {
  resyncExternal(sharedChat ? noPending : undefined, { sharedChat, stageContext: true, isStreaming: false });
  const send = vi.spyOn(connection, 'send').mockResolvedValue({ success: true, id: 'sent' });
  const target = await render(InputBar);
  const field = await draftIn(target, '/review files');
  expect(button(target, 'Message delivery options')).toBeUndefined();
  key(field, { ctrlKey: true });
  await tick();
  expect(field.value).toBe('/review files');
  expect(send).not.toHaveBeenCalled();

  button(target, 'Send')!.click();
  await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'prompt', message: '/review files' })));
});

it('keeps shared images pending until supported and sends the uploaded file as an external follow-up', async () => {
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL() {
        return 'blob:preview';
      }
      static revokeObjectURL() {}
    },
  );
  const image = `/i/${'e'.repeat(64)}`;
  vi.spyOn(XMLHttpRequest.prototype, 'send').mockImplementation(function (this: XMLHttpRequest) {
    Object.defineProperties(this, { status: { value: 201 }, response: { value: { url: image } } });
    this.dispatchEvent(new Event('load'));
    this.dispatchEvent(new Event('loadend'));
  });
  const send = vi.spyOn(connection, 'send').mockResolvedValue({ success: true, id: 'accepted' });
  conversationRegistry.conversations.root.features = [];
  const target = await render(InputBar);
  queueSharedFiles([new File(['image data'], 'example.png', { type: 'image/png' })]);
  conversationRegistry.stageWorkspaceShare('root');
  await tick();
  expect(target.textContent).not.toContain('example.png');
  resyncExternal(noPending);
  conversationRegistry.stageWorkspaceShare('root');
  await tick();
  expect(target.textContent).toContain('example.png');
  button(target, 'Follow up')!.click();
  await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: '', delivery: 'followUp', images: [image] })));
  expect(target.textContent).not.toContain('example.png');
});

it('recalls an image-only external follow-up from a resync and sends it again while streaming', async () => {
  const image = `/i/${'a'.repeat(64)}`;
  resyncExternal({ participants: [], pending: [{ submissionId: 'queued-image', username: 'Ada', message: '', delivery: 'followUp', images: [image] }] });
  const send = vi.spyOn(connection, 'send').mockResolvedValue({ success: true, id: 'sent' });
  const queue = await render(PendingSteeringMessages);
  const composer = await render(InputBar);
  expect(queue.querySelector('[role="group"][aria-label="Follow-ups"]')).not.toBeNull();
  expect(queue.querySelector('[role="group"][aria-label="Steers"]')).toBeNull();

  button(queue, 'Recall image attachment')!.click();
  await vi.waitFor(() => expect(composer.querySelector('img[alt="Staged"]')?.getAttribute('src')).toBe(image));
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'recall_chat_message', submissionId: 'queued-image' }));
  expect(button(composer, 'Follow up')?.disabled).toBe(false);

  key(composer.querySelector<HTMLTextAreaElement>('#conversation-composer')!);
  await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: '', images: [image], delivery: 'followUp' })));
});

it.each(['abort response', 'restoration event'])('merges queued text and images into the current draft from an external %s', async (source) => {
  resyncExternal({ participants: [], pending: [] });
  const queuedImage = `/i/${'b'.repeat(64)}`;
  const stagedImage = 'data:image/webp;base64,AQIDBA==';
  const data = { steering: [], followUp: ['queued draft'], images: [queuedImage] };
  vi.spyOn(connection, 'send').mockResolvedValue({ success: true, id: 'aborted', data });
  const target = await render(InputBar);
  const field = await draftIn(target, 'keep typing');
  queueSharedImages([stagedImage]);
  conversationRegistry.stageWorkspaceShare('root');
  await tick();

  if (source === 'abort response') {
    target.querySelector<HTMLButtonElement>('button[title="Abort"]')!.click();
  } else {
    conversationRegistry.handleEvent({ type: 'queued_drafts_restored', conversationId: 'root', ...data });
  }
  await vi.waitFor(() => expect(field.value).toBe('queued draft\nkeep typing'));
  const images = [...target.querySelectorAll('img[alt="Staged"]')].map((image) => image.getAttribute('src'));
  expect(images).toEqual(expect.arrayContaining([queuedImage, stagedImage]));
});

it('routes uncached slash drafts through chat and opens the tree from a server response', async () => {
  commandStore.clear();
  const send = vi.spyOn(connection, 'send').mockResolvedValue({ success: true, id: 'sent' });
  const target = await render(InputBar);
  await draftIn(target, '/uncached-template this change');
  expect(button(target, 'Message delivery options')).toBeUndefined();
  button(target, 'Send')!.click();
  await vi.waitFor(() =>
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: '/uncached-template this change', delivery: 'steer' })),
  );

  dispatch({ type: 'agent_start' });
  send.mockResolvedValue({ success: true, id: 'tree', data: { tree: [], currentLeafId: null } });
  await draftIn(target, '/tree');
  button(target, 'Steer')!.click();
  await vi.waitFor(() => expect(branchTreeStore.state).toMatchObject({ open: true, conversationId: 'root' }));
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: '/tree', delivery: 'steer' }));
});

it.each([
  { name: 'skill:debugging', source: 'skill' as const },
  { name: 'review', source: 'prompt' as const },
])('offers follow-up delivery for /$name only while streaming', async ({ name, source }) => {
  commandStore.setCommands('root', [{ name, source, description: 'Model input', hasArgCompletions: false }]);
  const send = vi.spyOn(connection, 'send').mockResolvedValue({ success: true, id: 'sent' });
  const target = await render(InputBar);
  const message = `/${name} check this change`;
  const field = await draftIn(target, message);
  expect(button(target, 'Message delivery options')).toBeUndefined();
  key(field, { ctrlKey: true });
  await tick();
  expect(field.value).toBe(message);
  expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message' }));

  dispatch({ type: 'agent_start' });
  await tick();
  button(target, 'Message delivery options')!.click();
  await tick();
  expect(button(document, 'With next message')).toBeUndefined();
  button(document, 'Follow up')!.click();
  await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'submit_chat_message', message, delivery: 'followUp' })));
  expect(field.value).toBe('');

  await draftIn(target, `  ${message}`);
  key(field, { ctrlKey: true });
  await vi.waitFor(() => expect(field.value).toBe(''));
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'submit_chat_message', message, delivery: 'followUp' }));
});

it('keeps follow-up delivery unavailable for action commands, unknown commands, and shell commands', async () => {
  commandStore.setCommands('root', [
    { name: 'tree', source: 'builtin', description: 'Conversation tree', hasArgCompletions: false },
    { name: 'skill:action', source: 'extension', description: 'Extension action', hasArgCompletions: false },
  ]);
  const send = vi.spyOn(connection, 'send').mockResolvedValue({ success: true, id: 'sent' });
  dispatch({ type: 'agent_start' });
  const target = await render(InputBar);
  for (const message of ['/tree', '/skill:action', '/skill:unknown', '!pwd']) {
    const field = await draftIn(target, message);
    expect(button(target, 'Message delivery options')).toBeUndefined();
    key(field, { ctrlKey: true });
    await tick();
    expect(field.value).toBe(message);
  }
  expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message' }));
});

it.each([
  { name: 'skill:debugging', source: 'skill' as const },
  { name: 'review', source: 'prompt' as const },
])('sends /$name as a follow-up with the mobile swipe', async ({ name, source }) => {
  viewport.mobile = true;
  commandStore.setCommands('root', [{ name, source, description: 'Model input', hasArgCompletions: false }]);
  const send = vi.spyOn(connection, 'send').mockResolvedValue({ success: true, id: 'sent' });
  dispatch({ type: 'agent_start' });
  const target = await render(InputBar);
  const message = `/${name} check this change`;
  const field = await draftIn(target, message);
  const sendButton = button(target, 'Steer')!;
  touch(sendButton, 'pointerdown', 100);
  touch(sendButton, 'pointermove', 35);
  await tick();
  expect(target.textContent).toContain('Release to send');
  touch(sendButton, 'pointerup', 35);
  await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'submit_chat_message', message, delivery: 'followUp' })));
  expect(field.value).toBe('');
});

it.each([
  { motion: [150, 101], delivery: 'nextTurn' },
  { motion: [101, 53], delivery: 'followUp' },
])('releases on the selected streaming action after sliding back to $delivery', async ({ motion, delivery }) => {
  viewport.mobile = true;
  const send = vi.spyOn(connection, 'send').mockResolvedValue({ success: true, id: 'sent' });
  dispatch({ type: 'agent_start' });
  const target = await render(InputBar);
  await draftIn(target, 'More context');
  const steer = button(target, 'Steer')!;
  touch(steer, 'pointerdown', 100);
  for (const distance of motion) {
    touch(steer, 'pointermove', 100 - distance);
  }
  await tick();
  expect(target.textContent).toContain('Follow up');
  expect(target.textContent).toContain('With next message');
  touch(steer, 'pointerup', 100 - motion[1]);
  await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: 'More context', delivery })));
});

it.each([false, true])('previews the alternate and sends once on release past the threshold, external=%s', async (external) => {
  if (external) {
    resyncExternal(undefined, { stageContext: true, isStreaming: false });
  } else {
    chat({ participants: ['Ada'] });
  }
  viewport.mobile = true;
  const send = vi.spyOn(connection, 'send').mockResolvedValue({ success: true, id: 'sent' });
  const target = await render(InputBar);
  const field = await draftIn(target, 'Context');
  field.focus();
  const sendButton = button(target, 'Send')!;
  touch(sendButton, 'pointerdown', 100);
  touch(sendButton, 'pointermove', 89);
  await tick();
  expect(target.textContent).toContain('With next message');
  expect(target.textContent).not.toContain('Release to send');
  expect(document.activeElement).toBe(field);
  expect(document.querySelector('[role="dialog"]')).toBeNull();

  touch(sendButton, 'pointermove', 35);
  await tick();
  expect(target.textContent).toContain('Release to send');
  expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message' }));
  expect(document.activeElement).toBe(field);

  touch(sendButton, 'pointerup', 35);
  sendButton.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
  await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: 'Context', delivery: 'nextTurn' })));
  expect(send.mock.calls.filter(([command]) => command.type === 'submit_chat_message')).toHaveLength(1);
  expect(target.textContent).not.toContain('Release to send');
  expect(document.activeElement).toBe(field);
  expect(field.value).toBe('');
});

it.each([
  { name: 'releases above both choices', motion: [-55], end: 'pointerup' },
  { name: 'releases before the threshold', motion: [85], end: 'pointerup' },
  { name: 'moves back to Send before releasing', motion: [35, 100], end: 'pointerup' },
  { name: 'loses the touch after the threshold', motion: [35], end: 'pointercancel' },
])('keeps the draft when the finger $name', async ({ motion, end }) => {
  viewport.mobile = true;
  const send = vi.spyOn(connection, 'send').mockResolvedValue({ success: true, id: 'sent' });
  dispatch({ type: 'agent_start' });
  const target = await render(InputBar);
  const field = await draftIn(target, 'When done');
  field.focus();
  const sendButton = button(target, 'Steer')!;
  touch(sendButton, 'pointerdown', 100);
  for (const y of motion) {
    touch(sendButton, 'pointermove', y);
    await tick();
    expect(target.textContent?.includes('Follow up')).toBe(y !== 100);
    expect(target.textContent?.includes('Release to send')).toBe(y === 35);
  }
  touch(sendButton, end, motion.at(-1)!);
  sendButton.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
  await tick();
  expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message' }));
  expect(field.value).toBe('When done');
  expect(document.activeElement).toBe(field);
  expect(target.textContent).not.toContain('Follow up');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it('taps to send and swipes to contribute context in shared chat', async () => {
  viewport.mobile = true;
  const send = vi.spyOn(connection, 'send').mockResolvedValue({ success: true, id: 'sent' });
  const target = await render(InputBar);
  await draftIn(target, 'Send now');
  const sendButton = button(target, 'Send')!;
  touch(sendButton, 'pointerdown', 100);
  touch(sendButton, 'pointerup', 99);
  sendButton.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
  await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: 'Send now', delivery: 'steer' })));
  await draftIn(target, 'Context');
  touch(sendButton, 'pointerdown', 100);
  touch(sendButton, 'pointerup', 35);
  await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: 'Context', delivery: 'nextTurn' })));
  expect(send.mock.calls.filter(([command]) => command.type === 'submit_chat_message')).toHaveLength(2);
});

it('preserves the mobile draft when a tap dismisses the accessible delivery sheet', async () => {
  chat({ participants: ['Ada'] });
  viewport.mobile = true;
  vi.useFakeTimers();
  const send = vi.spyOn(connection, 'send').mockResolvedValue({ success: true, id: 'sent' });
  const target = await render(InputBar);
  const field = await draftIn(target, 'Context');
  button(target, 'Message delivery options')!.click();
  await tick();
  const sheet = document.querySelector('[role="dialog"]')!;
  expect(button(sheet, 'With next message')).toBeDefined();
  expect(sheet.textContent).toContain('Context');
  expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message' }));

  // The overlay, not the button underneath it, receives the outside tap.
  const overlay = document.querySelector<HTMLElement>('[data-slot="dialog-overlay"]')!;
  await vi.advanceTimersByTimeAsync(25);
  touch(overlay, 'pointerdown', 30);
  await vi.advanceTimersByTimeAsync(25);
  touch(overlay, 'pointerup', 30);
  overlay.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
  expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message' }));
  expect(field.value).toBe('Context');

  button(target, 'Message delivery options')!.click();
  await tick();
  button(document.querySelector('[role="dialog"]')!, 'With next message')!.click();
  await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: 'Context', delivery: 'nextTurn' })));
  expect(field.value).toBe('');
});

it('keeps two running groups and recalls only the selected owned message, with its attachments', async () => {
  const image = `/i/${'a'.repeat(64)}`;
  const send = vi.spyOn(connection, 'send').mockResolvedValue({ success: true, id: 'sent' });
  dispatch({ type: 'agent_start' });
  chat({
    pending: [
      { submissionId: 'peer', username: 'Sam', message: 'same text', delivery: 'steer' },
      { submissionId: 'owned', username: 'Ada', message: 'same text', delivery: 'followUp', images: [image] },
    ],
  });
  const queue = await render(PendingSteeringMessages);
  const composer = await render(InputBar);
  const field = await draftIn(composer, 'keep this draft');
  const steers = queue.querySelector('[role="group"][aria-label="Steers"]')!;
  const followUps = queue.querySelector('[role="group"][aria-label="Follow-ups"]')!;
  expect(steers.textContent).toContain('Sam');
  expect(followUps.textContent).toContain('Ada');
  expect(queue.textContent).not.toMatch(/After the current turn|When current work ends/);
  expect(button(steers, 'Recall message: same text')).toBeUndefined();
  button(followUps, 'Recall message: same text')!.click();
  await vi.waitFor(() => expect(field.value).toBe('same text\nkeep this draft'));
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'recall_chat_message', submissionId: 'owned' }));
  expect(composer.querySelector('img[alt="Staged"]')?.getAttribute('src')).toBe(image);

  key(field);
  await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: 'same text\nkeep this draft', images: [image] })));
});

it('keeps a chat send rejection visible and restores the draft', async () => {
  vi.spyOn(connection, 'send').mockResolvedValue({ success: false, id: 'sent', error: 'Message rejected' });
  const target = await render(InputBar);
  const field = await draftIn(target, 'Retain this');
  key(field);
  await vi.waitFor(() => expect(target.querySelector('[role="alert"]')?.textContent).toBe('Message rejected'));
  expect(field.value).toBe('Retain this');
});

it('uses server authors and preserves an active assistant draft when a post arrives', async () => {
  const target = await render(MessageList);
  dispatch({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: 'History' }] } });
  dispatch({ type: 'agent_start' });
  dispatch({ type: 'message_start', role: 'assistant' });
  dispatch({ type: 'message_update', subtype: 'start', contentIndex: 0, content: { type: 'text', text: '' } });
  dispatch({ type: 'message_update', subtype: 'delta', contentIndex: 0, content: { type: 'text', text: 'Assistant draft before the post.' } });
  dispatch({ type: 'message_start', role: 'user' });
  const post = { role: 'user', username: 'Sam', submissionId: 'post', content: [{ type: 'text' as const, text: 'New context' }] };
  dispatch({ type: 'message_end', message: post });
  dispatch({ type: 'message_end', message: { ...post, entryId: 'native-id' } });
  await tick();
  expect(target.textContent).toContain('Assistant draft');
  expect(target.textContent).toContain('History');
  expect(target.textContent).not.toContain('Ada');
  expect(target.textContent).toContain('Sam');
  expect(target.textContent?.match(/New context/g)).toHaveLength(1);
});

it('shows chat usernames only while more than one user has the conversation open', async () => {
  const pending = [{ submissionId: 'my-steer', username: 'Ada', message: 'Pending text', delivery: 'steer' as const }];
  chat({ participants: ['Ada'], pending });
  const transcript = await render(MessageList);
  const queue = await render(PendingSteeringMessages);
  const header = await render(StatusBar);
  dispatch({ type: 'message_end', message: { role: 'user', username: 'Ada', content: [{ type: 'text', text: 'Posted text' }] } });
  await tick();
  expect(transcript.textContent).toContain('Posted text');
  expect(queue.textContent).toContain('Pending text');
  expect(button(queue, 'Recall message: Pending text')).toBeDefined();
  expect(transcript.textContent).not.toContain('Ada');
  expect(queue.textContent).not.toContain('Ada');
  expect(header.textContent).not.toContain('Ada');

  chat({ participants, pending });
  await tick();
  expect(transcript.textContent).toContain('Ada');
  expect(queue.textContent).toContain('Ada');
  expect(header.textContent).not.toContain('Sam');
  button(header, 'Conversation actions')!.click();
  await tick();
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Sam');

  chat({ participants: ['Ada'], pending });
  await tick();
  expect(transcript.textContent).not.toContain('Ada');
  expect(queue.textContent).not.toContain('Ada');
  expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain('Sam');
});

it('follows kickoff state until held zero', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
  const send = vi.spyOn(connection, 'send').mockResolvedValue({ success: true, id: 'sent' });
  chat({ kickoff: { startedAtMs: 10_000, deadlineMs: 12_000, held: false } });
  const transcript = await render(MessageList);
  expect(transcript.textContent).not.toContain('Ada, Sam');
  expect(button(transcript, 'Hold')?.textContent).toContain('2s');
  expect(transcript.textContent).not.toContain('On hold');
  button(transcript, 'Hold')!.click();
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'set_chat_hold', held: true }));
  chat({ kickoff: { startedAtMs: 10_000, deadlineMs: 12_000, held: true } });
  await tick();
  expect(button(transcript, 'Resume')).toBeDefined();
  await vi.advanceTimersByTimeAsync(2050);
  await tick();
  expect(transcript.textContent).toContain('On hold');
  expect(button(transcript, 'Resume')).toBeUndefined();
  button(transcript, 'Run now')!.click();
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'run_chat_now' }));
});

it('reports actual draft edits without sharing text or treating focus and restores as typing', async () => {
  vi.useFakeTimers();
  const send = vi.spyOn(connection, 'send').mockResolvedValue({ success: true, id: 'sent' });
  conversationRegistry.setDraftText('root', 'Saved draft');
  const target = await render(InputBar);
  const field = target.querySelector<HTMLTextAreaElement>('#conversation-composer')!;
  field.focus();
  await tick();
  expect(field.value).toBe('Saved draft');
  expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'set_chat_typing' }));

  conversationRegistry.setDraftText('root', 'Restored draft');
  await tick();
  await draftIn(target, 'Restored draft');
  expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'set_chat_typing' }));

  await draftIn(target, 'Private draft');
  expect(send).toHaveBeenCalledWith({ type: 'set_chat_typing', conversationId: 'root', typing: true });
  await vi.advanceTimersByTimeAsync(19_900);
  send.mockClear();
  await draftIn(target, 'Private draft, last edit');
  expect(send).toHaveBeenCalledWith({ type: 'set_chat_typing', conversationId: 'root', typing: true });

  send.mockClear();
  await draftIn(target, '');
  expect(send).toHaveBeenCalledWith({ type: 'set_chat_typing', conversationId: 'root', typing: false });
  await vi.advanceTimersByTimeAsync(20_000);
  expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'set_chat_typing', typing: true }));
});

it('clears typing on send and does not renew it when a rejected draft returns', async () => {
  const send = vi.spyOn(connection, 'send').mockResolvedValue({ success: false, id: 'sent', error: 'Message rejected' });
  const target = await render(InputBar);
  await draftIn(target, 'Retain this');
  send.mockClear();
  button(target, 'Send')!.click();
  await vi.waitFor(() => expect(target.querySelector('[role="alert"]')?.textContent).toBe('Message rejected'));
  expect(send).toHaveBeenCalledWith({ type: 'set_chat_typing', conversationId: 'root', typing: false });
  expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'set_chat_typing', typing: true }));
  expect(target.querySelector<HTMLTextAreaElement>('#conversation-composer')?.value).toBe('Retain this');
});

it('clears the old conversation on switch and the current conversation on composer removal', async () => {
  const send = vi.spyOn(connection, 'send').mockResolvedValue({ success: true, id: 'sent' });
  conversationRegistry.addConversation('other', '/other', 'other');
  conversationRegistry.handleEvent({ type: 'conversation_chat', conversationId: 'other', cursor: 1, chat: noPending });
  conversationRegistry.setDraftText('other', 'Other saved draft');
  const target = await render(InputBar);
  await draftIn(target, 'Root draft');
  send.mockClear();
  conversationRegistry.switchTo('other');
  await tick();
  expect(send).toHaveBeenCalledWith({ type: 'set_chat_typing', conversationId: 'root', typing: false });
  expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'set_chat_typing', typing: true }));
  expect(target.querySelector<HTMLTextAreaElement>('#conversation-composer')?.value).toBe('Other saved draft');

  await draftIn(target, 'Other edited draft');
  send.mockClear();
  await unmount(mounted.pop()!);
  expect(send).toHaveBeenCalledWith({ type: 'set_chat_typing', conversationId: 'other', typing: false });
});

it.each([
  { name: 'Ada', username: 'Ada' },
  { name: null, username: 'default' },
])('never shows the current user typing ($username)', async ({ name, username }) => {
  userIdentity.name = name;
  chat({ participants: [username, 'Sam'], typingUsers: [username] });
  const transcript = await render(MessageList);
  expect(transcript.querySelector('[role="status"]')).toBeNull();

  chat({ participants: [username, 'Sam'], typingUsers: [username, 'Sam'] });
  await tick();
  const status = transcript.querySelector('[role="status"]');
  expect(status?.textContent).toContain('Sam is typing…');
  expect(status?.textContent).not.toContain(username);
});

it('hides typing presence when the conversation becomes single-user', async () => {
  chat({ typingUsers: ['Ada', 'Sam'] });
  const transcript = await render(MessageList);
  expect(transcript.querySelector('[role="status"]')?.textContent).toContain('Sam is typing…');

  chat({ participants: ['Ada'], typingUsers: ['Ada', 'Sam'] });
  await tick();
  expect(transcript.querySelector('[role="status"]')).toBeNull();
});

it('shows typing names without a kickoff and clears them with the next snapshot', async () => {
  chat({ typingUsers: ['Bob', 'Sam'] });
  const transcript = await render(MessageList);
  expect(transcript.querySelector('[role="status"]')?.textContent).toContain('Bob and Sam are typing…');
  chat({ typingUsers: ['Bob'] });
  await tick();
  expect(transcript.querySelector('[role="status"]')?.textContent).toContain('Bob is typing…');
  chat();
  await tick();
  expect(transcript.querySelector('[role="status"]')).toBeNull();
});

it('shows manual attribution before typing names and toggles manual hold while typing keeps the countdown paused', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
  const send = vi.spyOn(connection, 'send').mockResolvedValue({ success: true, id: 'sent' });
  const kickoff = { startedAtMs: 10_000, deadlineMs: 15_000, held: true, manualHeld: false, autoHeld: true, pausedAtMs: 11_000 };
  chat({ typingUsers: ['Bob', 'Sam'], kickoff });
  const transcript = await render(MessageList);
  expect(button(transcript, 'Hold')?.textContent).toContain('4s');
  await vi.advanceTimersByTimeAsync(30_000);
  await tick();
  expect(button(transcript, 'Hold')?.textContent).toContain('4s');
  button(transcript, 'Hold')!.click();
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'set_chat_hold', held: true }));

  chat({ typingUsers: ['Bob', 'Sam'], kickoff: { ...kickoff, manualHeld: true, heldBy: 'Bob' } });
  await tick();
  const statusText = transcript.querySelector('[role="status"]')!.textContent;
  expect(statusText).toContain('Held by Bob');
  expect(statusText).toContain('Bob and Sam are typing…');
  expect(statusText.indexOf('Held by Bob')).toBeLessThan(statusText.indexOf('Bob and Sam are typing…'));
  await vi.waitFor(() => expect(button(transcript, 'Resume')?.disabled).toBe(false));
  button(transcript, 'Resume')!.click();
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'set_chat_hold', held: false }));

  chat({ typingUsers: [], kickoff: { startedAtMs: 39_000, deadlineMs: 44_000, held: false, manualHeld: false } });
  await tick();
  await vi.advanceTimersByTimeAsync(1100);
  await tick();
  expect(button(transcript, 'Hold')?.textContent).toContain('3s');
});

it('offers Steer and Follow up while streaming on a steerable external conversation with sharedChat and promptCommands', async () => {
  conversationRegistry.handleEvent({
    type: 'full_resync',
    conversationId: 'root',
    chat: noPending,
    messages: [],
    state: {
      conversationId: 'root',
      sessionFile: undefined,
      harnessId: 'claude',
      features: ['cancel', 'queuedPrompts', 'imageInput', 'stageContext', 'sharedChat', 'promptCommands', 'promptWhileRunning'],
      promptCommands: [{ name: 'context', description: 'View context usage' }],
      model: null,
      thinkingLevel: 'off',
      availableThinkingLevels: [],
      isStreaming: true,
      isCompacting: false,
      autoCompactionEnabled: false,
      messageCount: 0,
    },
  });
  const send = vi.spyOn(connection, 'send').mockResolvedValue({ success: true, id: 'sent', data: { outcome: 'queued' } });
  const target = await render(InputBar);

  const field = await draftIn(target, 'Focus on cobalt');
  expect(button(target, 'Steer')).toBeDefined();
  expect(button(target, 'Message delivery options')).toBeDefined();
  key(field);
  await vi.waitFor(() =>
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'submit_chat_message', message: 'Focus on cobalt', delivery: 'steer', clientMessageId: expect.any(String) }),
    ),
  );

  await draftIn(target, 'Queue for later');
  key(field, { ctrlKey: true });
  await vi.waitFor(() =>
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'submit_chat_message', message: 'Queue for later', delivery: 'followUp', clientMessageId: expect.any(String) }),
    ),
  );

  await draftIn(target, '/context');
  expect(button(target, 'Message delivery options')).toBeDefined();
  key(field, { ctrlKey: true });
  await vi.waitFor(() =>
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: '/context', delivery: 'followUp', clientMessageId: expect.any(String) })),
  );
});
