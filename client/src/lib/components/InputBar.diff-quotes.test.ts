// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import { beforeNavigate } from '../../test/mocks/app-navigation.js';
import type { PimoteEvent, PimoteResponse } from '@pimote/shared';
import { connection } from '#lib/stores/connection.svelte.js';
import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
import { decodeReply, encodeReply } from '#lib/rich/interactive/replies.js';
import ReplyChips from '#lib/rich/interactive/ReplyChips.svelte';
import InputBar from './InputBar.svelte';

const ref = { historyId: 'h1', revision: { through: 5, digest: 'abc' }, from: 1, to: 5, repoId: 'client', fileKey: 'f1' };
const quote = {
  source: 'diff:1',
  ref: 'diff:1',
  title: 'app.ts · L7',
  body: 'Use a constant',
  diff: { ...ref, conversationId: 'root', repoLabel: 'client', path: 'src/app.ts', patch: '@@ -7,1 +7,1 @@\n-let a = 1\n+let a = "<b>"' },
};
const answer = { source: 'q:1', ref: 'q:1', title: 'Which option?', body: 'Second' };
const draft = encodeReply([answer, quote], 'Also run tests');
const fresh = { id: 'check', success: true, data: { stale: [] } };
const stale = { id: 'check', success: true, data: { stale: [0] } };
const mounted: Array<ReturnType<typeof mount>> = [];

beforeEach(() => {
  conversationRegistry.addConversation('root', '/workspace', 'workspace');
  conversationRegistry.switchTo('root');
  connection.ready = true;
});

afterEach(async () => {
  for (const component of mounted.splice(0)) {
    await unmount(component);
  }
  document.body.replaceChildren();
  conversationRegistry.conversations = {};
  conversationRegistry.viewedConversationId = null;
  connection.ready = false;
  vi.restoreAllMocks();
});

async function render(message = draft) {
  conversationRegistry.setDraftText('root', message);
  mounted.push(mount(InputBar, { target: document.body }));
  await tick();
  return document.querySelector<HTMLTextAreaElement>('#conversation-composer')!;
}

function sendButton() {
  return document.querySelector<HTMLButtonElement>('button[title="Send"],button[title="Steer"]')!;
}

function enter(field: HTMLElement, options: KeyboardEventInit = {}) {
  field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...options }));
}

async function typeInto(field: HTMLTextAreaElement, value: string) {
  field.value = value;
  field.dispatchEvent(new Event('input', { bubbles: true }));
  await tick();
}

it.each([fresh, stale])('checks quoted changes only after resuming the archive and keeps stale feedback ($data.stale)', async (result) => {
  const conversation = conversationRegistry.conversations.root;
  conversation.archived = true;
  conversation.transcriptLoaded = true;
  const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => (command.type === 'check_change_quotes' ? result : { id: 'ok', success: true }));
  const field = await render();
  expect(send).not.toHaveBeenCalled();
  enter(field);
  await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ type: 'check_change_quotes', conversationId: 'root', quotes: [ref] }));
  expect(send.mock.calls.slice(0, 2).map(([command]) => command.type)).toEqual(['archive_conversation', 'open_conversation']);
  if (result === stale) {
    await vi.waitFor(() => expect(document.body.textContent).toContain('Review latest'));
    expect(conversation.draftText).toBe(draft);
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message' }));
  } else {
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: draft })));
  }
});

it('edits only the comment, reorders mixed chips, and discloses the original lines and comment read-only in the optimistic message', async () => {
  const submit = Promise.withResolvers<PimoteResponse>();
  const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => (command.type === 'submit_chat_message' ? submit.promise : fresh));
  const field = await render();
  expect(field.value).toBe('Also run tests');
  expect(send).toHaveBeenCalledWith({ type: 'check_change_quotes', conversationId: 'root', quotes: [ref] });
  document.querySelector<HTMLButtonElement>(`button[title="${quote.title}"]`)!.click();
  await tick();
  expect(document.querySelector('pre')?.textContent).toBe(quote.diff.patch);
  expect(document.body.textContent).not.toContain('Make text');
  const comment = document.querySelector<HTMLTextAreaElement>('textarea[aria-label^="Edit comment"]')!;
  expect(comment.value).toBe(quote.body);
  await typeInto(comment, '  ');
  expect(sendButton().disabled).toBe(true);
  await typeInto(comment, 'Use <b>const</b>');
  document.querySelector(`[aria-label="Reorder ${quote.title}"]`)!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
  await tick();
  const updated = encodeReply([{ ...quote, body: comment.value }, answer], field.value);
  const conversation = conversationRegistry.conversations.root;
  expect(conversation.draftText).toBe(updated);
  expect(send).toHaveBeenCalledTimes(1);
  enter(field);
  await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'submit_chat_message', message: updated, delivery: 'steer' })));
  expect(field.value).toBe('');
  const message = conversation.messages[0].content.find((item) => item.type === 'text')!.text!;
  const transcript = document.createElement('div');
  document.body.append(transcript);
  mounted.push(mount(ReplyChips, { target: transcript, props: { chips: decodeReply(message).chips } }));
  transcript.querySelector('button')!.click();
  await tick();
  expect(transcript.textContent).toContain('Use <b>const</b>');
  expect(transcript.querySelector('pre')?.textContent).toBe(quote.diff.patch);
  expect(transcript.querySelector('textarea, b, [role="slider"]')).toBeNull();
  submit.resolve({ id: 'submit', success: false, error: 'rejected' });
  await vi.waitFor(() => expect(conversation.draftText).toBe(updated));
  expect(conversation.messages).toHaveLength(0);
});

it.each([
  { delivery: 'steer', streaming: true, key: {} },
  { delivery: 'followUp', streaming: true, key: { ctrlKey: true } },
  { delivery: 'nextTurn', streaming: false, key: { ctrlKey: true } },
])('rechecks before $delivery, keeps stale drafts and allows sending after re-review', async ({ delivery, streaming, key }) => {
  const conversation = conversationRegistry.conversations.root;
  conversation.chat = { participants: [], pending: [] };
  conversation.isStreaming = streaming;
  const send = vi.spyOn(connection, 'send').mockResolvedValueOnce(fresh).mockResolvedValueOnce(stale).mockResolvedValue(fresh);
  const field = await render();
  await vi.waitFor(() => expect(sendButton().disabled).toBe(false));
  enter(field, key);
  await vi.waitFor(() => expect(document.body.textContent).toContain('Review latest'));
  expect(new URL(document.querySelector('a')!.href).searchParams.get('quote')).toBe(quote.source);
  expect(sendButton().disabled).toBe(true);
  enter(field, key);
  expect(conversation.draftText).toBe(draft);
  expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message' }));
  const updated = encodeReply([answer, { ...quote, diff: { ...quote.diff, to: 6, revision: { through: 6, digest: 'def' } } }], field.value);
  conversationRegistry.setDraftText('root', updated);
  await vi.waitFor(() => expect(sendButton().disabled).toBe(false));
  enter(field, key);
  await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'submit_chat_message', delivery, message: updated })));
});

it('checks after uploading, keeps images for review, and unblocks the ordinary reply when the stale quote is removed', async () => {
  const upload = Promise.withResolvers<Array<string>>();
  vi.spyOn(await import('#lib/image-upload.js'), 'uploadImages').mockReturnValueOnce(upload.promise);
  const send = vi.spyOn(connection, 'send').mockResolvedValueOnce(fresh).mockResolvedValueOnce(stale);
  const field = await render();
  const image = 'data:image/png;base64,AQIDBA==';
  conversationRegistry.conversations.root.chatDraftImages = [image];
  await vi.waitFor(() => expect(sendButton().disabled).toBe(false));
  enter(field);
  await tick();
  expect(send).toHaveBeenCalledTimes(1);
  upload.resolve(['/i/abc']);
  await vi.waitFor(() => expect(document.body.textContent).toContain('Review latest'));
  beforeNavigate.mock.lastCall?.[0]({ to: { route: { id: '/change-history/[conversationId]/[historyId]' } } });
  await tick();
  const conversation = conversationRegistry.conversations.root;
  expect(conversation.chatDraftImages).toEqual([image]);
  expect(conversation.draftText).toBe(draft);
  document.querySelector<HTMLButtonElement>(`[aria-label="Remove ${quote.title}"]`)!.click();
  await tick();
  expect(sendButton().disabled).toBe(false);
  expect(conversation.draftText).toBe(encodeReply([answer], 'Also run tests'));
});

it('invalidates in-flight approval when a newer snapshot arrives and checks again on reconnect', async () => {
  const listeners = new Set<(event: PimoteEvent) => void>();
  vi.spyOn(connection, 'onEvent').mockImplementation((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  });
  const pending = Promise.withResolvers<PimoteResponse>();
  const send = vi.spyOn(connection, 'send').mockResolvedValueOnce(fresh).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(stale).mockResolvedValue(fresh);
  const field = await render();
  await vi.waitFor(() => expect(sendButton().disabled).toBe(false));
  enter(field);
  enter(field);
  expect(send).toHaveBeenCalledTimes(2);
  for (const listener of listeners) {
    listener({ type: 'change_history_changed', conversationId: 'root', historyId: 'h1' });
  }
  pending.resolve(fresh);
  await vi.waitFor(() => expect(document.body.textContent).toContain('Review latest'));
  expect(conversationRegistry.conversations.root.draftText).toBe(draft);
  expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message' }));
  connection.ready = false;
  await tick();
  connection.ready = true;
  await vi.waitFor(() => expect(sendButton().disabled).toBe(false));
  expect(document.body.textContent).not.toContain('Review latest');
});

it('never clears or submits a draft edited during validation, and fails closed on a malformed check', async () => {
  const pending = Promise.withResolvers<PimoteResponse>();
  const send = vi.spyOn(connection, 'send').mockResolvedValueOnce(fresh).mockReturnValueOnce(pending.promise).mockResolvedValue({ id: 'bad', success: true });
  const field = await render();
  await vi.waitFor(() => expect(sendButton().disabled).toBe(false));
  enter(field);
  await typeInto(field, 'Wait for me');
  pending.resolve(fresh);
  await vi.waitFor(() => expect(sendButton().disabled).toBe(false));
  enter(field);
  await vi.waitFor(() => expect(document.body.textContent).toContain('Could not check'));
  expect(sendButton().disabled).toBe(true);
  expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'submit_chat_message' }));
  expect(conversationRegistry.conversations.root.draftText).toBe(encodeReply([answer, quote], 'Wait for me'));
});

it('does not send a pasted quote or offer re-review in another conversation', async () => {
  const send = vi.spyOn(connection, 'send').mockResolvedValue(fresh);
  const field = await render('');
  await typeInto(field, encodeReply([{ ...quote, diff: { ...quote.diff, conversationId: 'another' } }], 'Keep my notes'));
  enter(field);
  await tick();
  expect(document.body.textContent).toContain('other conversations');
  expect(document.body.textContent).not.toContain('Review latest');
  expect(sendButton().disabled).toBe(true);
  enter(field);
  expect(send).not.toHaveBeenCalled();
});
