// @vitest-environment jsdom
import { mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PimoteAgentMessage, PimoteResponse, ConversationState } from '@pimote/shared';
import { decodeReply } from '#lib/rich/interactive/replies.js';
import MessageList from '#lib/components/MessageList.svelte';
import { connection } from '#lib/stores/connection.svelte.js';
import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
import ConversationPage from './+page.svelte';
import ResponsePage from '../../response/+page.svelte';

vi.mock('$app/state', () => ({ navigating: { type: null }, page: { params: { conversationId: 'root' } } }));
const viewport = vi.hoisted(() => ({ mobile: false }));
vi.mock('#lib/mobile-viewport.svelte.js', () => ({ isMobileViewport: () => viewport.mobile }));

const text = '```interactive\nchosen = pick(["Tea", "Coffee"], "Drinks")\nreply("Drinks", chosen, id: "drinks")\n```';
const question: PimoteAgentMessage = { role: 'assistant', content: [{ type: 'text', text }] };
let page: ReturnType<typeof mount>;

beforeEach(() => {
  vi.spyOn(connection, 'send').mockResolvedValue({ id: 'test', success: true });
  connection.ready = true;
  conversationRegistry.addConversation('root', '/work', 'work');
  conversationRegistry.switchTo('root');
  const root = conversationRegistry.viewed!;
  root.messages = [question];
  root.messageKeys = conversationRegistry.generateMessageKeys(1);
});

afterEach(async () => {
  await unmount(page);
  conversationRegistry.conversations = {};
  conversationRegistry.clearSubagentRoot('root');
  conversationRegistry.viewedConversationId = null;
  connection.ready = false;
  viewport.mobile = false;
  vi.restoreAllMocks();
});

function conversationState(conversationId: string): ConversationState {
  return {
    conversationId,
    sessionFile: undefined,
    model: null,
    thinkingLevel: 'high',
    availableThinkingLevels: [],
    isStreaming: false,
    isCompacting: false,
    autoCompactionEnabled: true,
    messageCount: 1,
  };
}

function attachWorker() {
  conversationRegistry.handleEvent({
    type: 'subagent_view_snapshot',
    conversationId: 'root',
    childConversationId: 'child',
    path: ['worker'],
    incarnation: 'inc',
    viewCursor: 0,
    state: conversationState('child'),
    messages: [question],
  });
}

function composer() {
  return document.querySelector<HTMLTextAreaElement>('#conversation-composer')!;
}

function control(label: string, index = 0) {
  const controls = [...document.querySelectorAll<HTMLElement>('button, label')];
  return controls.filter((el) => (el.getAttribute('aria-label') ?? el.textContent?.trim()) === label).at(index);
}

async function click(label: string, index = 0) {
  control(label, index)!.click();
  await tick();
}

async function typeDraft(text: string) {
  const editor = composer();
  editor.value = text;
  editor.dispatchEvent(new Event('input', { bubbles: true }));
  await tick();
}

function submittedMessage() {
  const commands = vi.mocked(connection.send).mock.calls.map(([command]) => command);
  return commands.find((command) => command.type === 'submit_chat_message')?.message;
}

async function select(node: Element) {
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
  const range = document.createRange();
  range.selectNodeContents(node);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  document.dispatchEvent(new Event('selectionchange'));
  await tick();
  expect(control('Quote')?.closest('.conversation-composer')).toBeNull();
  await click('Quote');
  const comment = document.querySelector<HTMLTextAreaElement>('[aria-label="Comment on quote"]')!;
  expect(comment.closest('.conversation-composer')).toBeNull();
  expect(document.activeElement).toBe(comment);
  return comment;
}

async function addQuote(node: Element, body = '') {
  const comment = await select(node);
  if (body) {
    await edit('Comment on quote', body);
  }
  comment.form!.requestSubmit();
  await tick();
}

async function edit(field: string, value: string) {
  const input = document.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${field}"]`)!;
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await tick();
}

it('keeps a half-written comment open through a surface switch, resync and reload until Done', async () => {
  viewport.mobile = true;
  const messages: Array<PimoteAgentMessage> = [{ role: 'assistant', entryId: 'saved', content: [{ type: 'text', text: '**First** or *second*?' }] }];
  conversationRegistry.viewed!.messages = messages;
  attachWorker();
  page = mount(ConversationPage, { target: document.body });
  await tick();
  await addQuote(document.querySelector('.assistant-message strong')!, 'Already finished');
  await addQuote(document.querySelector('.assistant-message em')!);
  await click('second');
  const comment = () => document.querySelector<HTMLTextAreaElement>('[aria-label="Edit comment for second"]');
  await edit('Edit comment for second', 'What if we');
  conversationRegistry.selectSubagentView('root', ['worker']);
  await tick();
  expect(comment()).toBeNull();
  await typeDraft('Separate draft');
  conversationRegistry.selectSubagentView('root', null);
  await tick();
  expect(comment()?.value).toBe('What if we');

  connection.ready = false;
  await edit('Edit comment for second', 'What if we\n  tried ');
  connection.ready = true;
  conversationRegistry.handleEvent({
    type: 'full_resync',
    conversationId: 'root',
    state: conversationState('root'),
    messages,
  });
  await tick();
  expect(comment()?.value).toBe('What if we\n  tried ');

  const reload = async () => {
    await unmount(page);
    conversationRegistry.conversations = {};
    page = mount(ConversationPage, { target: document.body });
    await tick();
    conversationRegistry.addConversation('root', '/work', 'work', { restoreDraft: true });
    await tick();
  };
  await reload();
  expect(comment()?.value).toBe('What if we\n  tried ');
  await click('Done');
  await reload();
  expect(comment()).toBeNull();
  await click('Send');
  expect(decodeReply(submittedMessage()!)).toMatchObject({
    chips: [
      { passage: { excerpt: 'First' }, body: 'Already finished' },
      { passage: { excerpt: 'second' }, body: 'What if we\n  tried ' },
    ],
    text: '',
  });
  await reload();
  expect(control('First')).toBeUndefined();
  expect(control('second')).toBeUndefined();
});

it.each([false, true])('collects, revisits and annotates passages and keeps the excerpt when a source disappears (mobile: %s)', async (mobile) => {
  viewport.mobile = mobile;
  const root = conversationRegistry.viewed!;
  root.messages = [
    { role: 'assistant', entryId: 'first', content: [{ type: 'text', text: 'Check **A & B**. Then check **A & B** again.' }] },
    { role: 'assistant', entryId: 'second', content: [{ type: 'text', text: 'Try *another option* or **skip**.' }] },
  ];
  root.messageKeys = conversationRegistry.generateMessageKeys(2);
  page = mount(ConversationPage, { target: document.body });
  await tick();
  await typeDraft('My main reply');
  if (mobile) {
    expect(document.querySelector('[title="Slash commands"]')).not.toBeNull();
  }
  const passage = document.querySelectorAll('.assistant-message strong')[1];
  const comment = await select(passage);
  await edit('Comment on quote', 'Never mind');
  expect(root.draftText).toBe('My main reply');
  await click('Cancel');
  expect(comment.isConnected).toBe(false);
  expect(root.draftText).toBe('My main reply');
  const note = await select(passage);
  await edit('Comment on quote', 'Why twice?');
  const enter = (shiftKey: boolean) => note.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey, bubbles: true, cancelable: true }));
  expect(enter(true)).toBe(true);
  expect(enter(false)).toBe(mobile);
  if (mobile) {
    note.form!.requestSubmit();
  }
  await tick();
  expect(control('A & B')?.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).not.toBe(composer());
  await click('A & B');
  await click('Remove quote');
  expect(control('A & B')).toBeUndefined();
  expect(root.draftText).toBe('My main reply');
  await click('Undo');
  await vi.waitFor(() => expect(document.querySelector<HTMLTextAreaElement>('[aria-label="Edit comment for A & B"]')?.value).toBe('Why twice?'));
  await addQuote(document.querySelector('.assistant-message em')!);
  await addQuote(document.querySelectorAll('.assistant-message strong')[2], 'Temporary');
  await click('skip');
  await click('Clear comment');
  expect(decodeReply(root.draftText).chips.at(-1)).toMatchObject({ title: 'skip', body: '' });
  await click('Remove quote');
  expect(control('skip')).toBeUndefined();
  expect(composer().value).toBe('My main reply');
  expect(submittedMessage()).toBeUndefined();

  root.messageKeys = conversationRegistry.generateMessageKeys(2);
  await tick();
  await click('A & B');
  await tick();
  const original = document.querySelectorAll('.assistant-message strong')[1];
  expect(window.getSelection()?.anchorNode).toBe(original.firstChild);
  expect(window.getSelection()?.toString()).toBe('A & B');
  window.getSelection()?.removeAllRanges();
  root.messages = root.messages.slice(0, 1);
  await tick();
  await click('another option');
  await tick();
  expect(document.body.textContent).toContain('Original passage unavailable');
  await edit('Edit comment for another option', 'Keep </comment> verbatim');
  await click('Send');
  expect(control('Undo')).toBeUndefined();
  expect(decodeReply(submittedMessage()!)).toMatchObject({
    chips: [
      { passage: { excerpt: 'A & B' }, body: 'Why twice?' },
      { passage: { excerpt: 'another option' }, body: 'Keep </comment> verbatim' },
    ],
    text: 'My main reply',
  });
});

it('stages and removes a titled answer without steering a running agent or disturbing the draft and attachments', async () => {
  const root = conversationRegistry.viewed!;
  root.isStreaming = true;
  page = mount(ConversationPage, { target: document.body });
  await tick();
  const editor = composer();
  await typeDraft('Please also bring milk.\n');
  root.chatDraftImages = ['data:image/png;base64,AAAA'];
  await tick();
  vi.mocked(connection.send).mockClear();
  await click('Tea');
  expect(control('Remove Drinks')).toBeUndefined();
  await click('Add to reply');
  expect(control('Drinks')?.textContent?.trim()).toBe('Drinks');
  expect(editor.value).toBe('Please also bring milk.\n');
  await click('Remove Drinks');
  expect(control('Drinks')).toBeUndefined();
  expect(editor.value).toBe('Please also bring milk.\n');
  expect(document.querySelector('img[alt="Staged"]')?.getAttribute('src')).toBe('data:image/png;base64,AAAA');
  expect(connection.send).not.toHaveBeenCalled();
});

it.each([
  ['prose', 'A long paragraph. '.repeat(320)],
  ['lists', '- Item\n'.repeat(80)],
])('offers Pop out directly for long %s without duplicating it in the menu', async (_, text) => {
  conversationRegistry.viewed!.messages = [{ role: 'assistant', content: [{ type: 'text', text }] }];
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  page = mount(ConversationPage, { target: document.body });
  await tick();
  await click('Pop out');
  expect(open).toHaveBeenCalledOnce();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Allow pop-ups');
  expect(control('Assistant message actions')?.getAttribute('aria-expanded')).toBe('false');
  await click('Assistant message actions');
  expect(control('Copy message')).toBeDefined();
  expect(control('Pop out', 1)).toBeUndefined();
});

it('pops out only rich text and stages answers in the originating conversation, never the next one', async () => {
  const root = conversationRegistry.viewed!;
  const chart = '```chart\n{"type":"bar","title":"Orders","items":[{"label":"Tea","value":3}]}\n```';
  root.messages = [
    {
      role: 'assistant',
      entryId: 'orders',
      content: [
        { type: 'thinking', text: 'Private reasoning' },
        { type: 'text', text: '## Menu\n\n' + chart },
        { type: 'text', text },
      ],
    },
  ];
  const popup = { closed: false };
  const open = vi.spyOn(window, 'open').mockReturnValue(popup as Window);
  page = mount(ConversationPage, { target: document.body });
  await tick();
  await typeDraft('With milk.');
  await click('Tea');
  await click('Add to reply');
  expect(control('Pop out')).toBeUndefined();
  await click('Assistant message actions');
  await click('Pop out');
  const previous = location.href;
  history.replaceState(null, '', String(open.mock.calls[0][0]));
  const target = document.createElement('div');
  document.body.append(target);
  const reader = mount(ResponsePage, { target });
  try {
    await vi.waitFor(() => expect(target.querySelector('figure')?.textContent).toContain('Orders'));
    expect(target.querySelector('h2')?.textContent).toBe('Menu');
    expect(target.textContent).not.toContain('Private reasoning');
    expect(target.querySelector('#conversation-composer')).toBeNull();
    expect(target.textContent).toContain('Drinks: Tea');
    await click('Coffee', 1);
    await click('Add to reply', 1);
    await vi.waitFor(() => expect(target.textContent).toContain('Added to reply'));
    expect(composer().value).toBe('With milk.');
    expect(control('Remove Drinks', 1)).toBeUndefined();
    expect(root.draftText).toContain('Drinks: Tea, Coffee');

    const comment = await select(target.querySelector('h2')!);
    expect(target.contains(comment)).toBe(true);
    await edit('Comment on quote', 'Which menu?');
    expect(decodeReply(root.draftText).chips).toHaveLength(1);
    comment.form!.requestSubmit();
    await vi.waitFor(() => expect(comment.isConnected).toBe(false));
    expect(decodeReply(root.draftText)).toMatchObject({
      chips: [{ title: 'Drinks' }, { passage: { message: 'entry:orders', excerpt: 'Menu' }, body: 'Which menu?' }],
      text: 'With milk.',
    });
    expect(control('Menu')?.getAttribute('aria-expanded')).toBe('false');
    expect(submittedMessage()).toBeUndefined();

    attachWorker();
    conversationRegistry.selectSubagentView('root', ['worker']);
    await tick();
    expect(composer().value).toBe('');
    await click('Add to reply', 1);
    await vi.waitFor(() => expect(target.textContent).toContain('Couldn’t add to reply'));
    expect(control('Remove Drinks')).toBeUndefined();

    const retry = await select(target.querySelector('h2')!);
    await edit('Comment on quote', 'Keep this note');
    retry.form!.requestSubmit();
    await vi.waitFor(() => expect(retry.form?.querySelector('[role="alert"]')?.textContent).toContain('Couldn’t add to reply'));
    expect(retry.value).toBe('Keep this note');
    expect(composer().value).toBe('');
    conversationRegistry.selectSubagentView('root', null);
    await tick();
    retry.form!.requestSubmit();
    await vi.waitFor(() => expect(decodeReply(root.draftText).chips.at(-1)?.body).toBe('Keep this note'));
    expect(decodeReply(root.draftText).chips).toHaveLength(3);
  } finally {
    popup.closed = true;
    await unmount(reader);
    target.remove();
    history.replaceState(null, '', previous);
  }
});

it('sends the answer separately from commentary and restores both on rejection', async () => {
  page = mount(ConversationPage, { target: document.body });
  await tick();
  await click('Tea');
  await click('Add to reply');
  await typeDraft('Please also bring milk.');

  const pending = Promise.withResolvers<PimoteResponse>();
  vi.mocked(connection.send).mockReturnValueOnce(pending.promise);
  await click('Send');
  expect(submittedMessage()).toMatch(/^<answer ref="drinks" source="[^"]+" title="Drinks">Drinks: Tea<\/answer>\n\nPlease also bring milk\.$/);
  expect(control('Remove Drinks')).toBeUndefined();
  expect(composer().value).toBe('');

  vi.spyOn(console, 'error').mockImplementation(() => {});
  pending.resolve({ id: 'test', success: false, error: 'Rejected' });
  await vi.waitFor(() => expect(control('Remove Drinks')).toBeDefined());
  expect(composer().value).toBe('Please also bring milk.');
});

it('sends chips alone, updating the first block in place without losing the second', async () => {
  const snack = '```interactive\nchosen = pick(["Cake", "Toast"], "Snacks")\nreply("Snacks", chosen)\n```';
  conversationRegistry.viewed!.messages = [{ role: 'assistant', content: [{ type: 'text', text: `${text}\n\n${snack}` }] }];
  page = mount(ConversationPage, { target: document.body });
  await tick();
  await click('Tea');
  await click('Add to reply');
  await click('Cake');
  await click('Add to reply', 1);
  await click('Coffee');
  await click('Add to reply');
  await click('Send');

  const reply = new DOMParser().parseFromString(`<reply>${submittedMessage()}</reply>`, 'application/xml');
  const answers = [...reply.querySelectorAll('answer')];
  expect(answers.map((answer) => answer.textContent)).toEqual(['Drinks: Tea, Coffee', 'Snacks: Cake']);
  expect(answers[1].getAttribute('source')).not.toBe(answers[0].getAttribute('source'));
  expect(control('Remove Drinks')).toBeUndefined();
  expect(control('Remove Snacks')).toBeUndefined();
});

it('keeps the same answer when the final message revises prose around a streamed fence', async () => {
  const root = conversationRegistry.viewed!;
  root.messages = [];
  root.messageKeys = [];
  conversationRegistry.handleEvent({ type: 'message_start', conversationId: 'root', cursor: 1, role: 'assistant' });
  conversationRegistry.handleEvent({ type: 'message_update', conversationId: 'root', cursor: 2, subtype: 'start', contentIndex: 0, content: { type: 'text', text: '' } });
  conversationRegistry.handleEvent({
    type: 'message_update',
    conversationId: 'root',
    cursor: 3,
    subtype: 'delta',
    contentIndex: 0,
    content: { type: 'text', text: `${text}\n\nAlmost done…` },
  });
  page = mount(ConversationPage, { target: document.body });
  await tick();
  await click('Tea');
  await click('Add to reply');
  expect(control('Remove Drinks')).toBeDefined();
  conversationRegistry.handleEvent({ type: 'message_end', conversationId: 'root', cursor: 4, message: { ...question, entryId: 'saved-answer' } });
  await tick();
  // A transcript snapshot replaces local row keys, but not persisted entry identities.
  const rootConversation = conversationRegistry.viewed!;
  rootConversation.messageKeys = conversationRegistry.generateMessageKeys(rootConversation.messages.length);
  await tick();
  await click('Coffee');
  await click('Add to reply');
  await click('Send');
  expect(submittedMessage()).toMatch(/^<answer [^>]+>Drinks: Tea, Coffee<\/answer>$/);
});

it('keeps answers and drafts with their original transcript across a subagent switch and remount', async () => {
  attachWorker();
  page = mount(ConversationPage, { target: document.body });
  await tick();
  await click('Tea');
  const rootButton = control('Add to reply')!;
  conversationRegistry.selectSubagentView('root', ['worker']);
  rootButton.click(); // The root DOM is still mounted until the next tick.
  await tick();
  expect(control('Remove Drinks')).toBeUndefined();
  await click('Coffee');
  await click('Add to reply');
  await typeDraft('For the worker');
  conversationRegistry.selectSubagentView('root', null);
  await tick();
  expect(control('Remove Drinks')).toBeUndefined();
  expect(composer().value).toBe('');
  await click('Add to reply');
  await click('Send');
  expect(submittedMessage()).toContain('Drinks: Tea</answer>');
  conversationRegistry.selectSubagentView('root', ['worker']);
  await tick();
  expect(control('Remove Drinks')).toBeDefined();
  expect(composer().value).toBe('For the worker');
});

it.each(['!echo hello', '/compact'])('does not stage a reply on a command draft (%s)', async (command) => {
  conversationRegistry.viewed!.draftText = command;
  page = mount(ConversationPage, { target: document.body });
  await tick();
  await click('Tea');
  await click('Add to reply');
  expect(composer().value).toBe(command);
  expect(control('Remove Drinks')).toBeUndefined();
  expect(document.querySelector('[role="alert"]')?.textContent).toMatch(/command/i);
});

it.each(['!echo hello', '/compact'])('blocks a command entered after staging a reply (%s)', async (command) => {
  page = mount(ConversationPage, { target: document.body });
  await tick();
  await click('Tea');
  await click('Add to reply');
  await typeDraft(command);
  vi.mocked(connection.send).mockClear();
  await click('Send');
  expect(connection.send).not.toHaveBeenCalled();
  expect(composer().value).toBe(command);
  expect(control('Remove Drinks')).toBeDefined();
});

it.each(['read-only', 'detached', 'user-authored', 'without a composer'])('offers no draft action for transcript content that is %s', async (mode) => {
  if (mode === 'user-authored') {
    conversationRegistry.viewed!.messages = [{ role: 'user', content: question.content }];
  }
  page = mount(MessageList, {
    target: document.body,
    props: {
      readOnly: mode === 'read-only',
      source: mode === 'detached' ? conversationRegistry.viewed : null,
      onAddToReply: mode === 'without a composer' ? undefined : vi.fn(),
    },
  });
  await tick();
  expect(document.body.textContent).toContain('Drinks');
  expect(control('Add to reply')).toBeUndefined();
});
