// @vitest-environment jsdom
import type { ExtensionUiResponseCommand, QuestionState } from '@pimote/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';

interface Request {
  requestId: string;
  conversationId: string;
  method: 'select' | 'confirm';
  title: string;
  options?: Array<string | { label: string; value: string }>;
  allowCustomAnswer?: boolean;
  question?: QuestionState;
}

const requestKey = (conversationId: string, requestId: string) => `${conversationId}:${requestId}`;
const requests = new SvelteMap<string, Request>();
const fakeQueue = {
  get all() {
    return [...requests.values()];
  },
  sendResponse: vi.fn((requestId: string, conversationId: string, data: Pick<ExtensionUiResponseCommand, 'vote' | 'questionControl' | 'cancelled'>) => {
    const key = requestKey(conversationId, requestId);
    if (!requests.get(key)?.question || data.cancelled) {
      const request = requests.get(key);
      if (request) {
        resolve(request);
      }
    }
    return Promise.resolve(true);
  }),
};
let mobile = false;

vi.mock('#lib/stores/extension-ui-queue.svelte.js', async (importOriginal) => {
  const actual = await importOriginal<{ getExtensionUiQueue: typeof getExtensionUiQueue }>();
  const { getAnswerDraft, setAnswerDraft } = actual.getExtensionUiQueue();
  return { ...actual, getExtensionUiQueue: () => Object.assign(fakeQueue, { getAnswerDraft, setAnswerDraft }) };
});
vi.mock('#lib/mobile-viewport.svelte.js', () => ({ isMobileViewport: () => mobile }));

const { getExtensionUiQueue } = await import('#lib/stores/extension-ui-queue.svelte.js');
const { default: InlineSelect } = await import('./InlineSelect.svelte');

const selectRequest: Request = {
  requestId: 'r1',
  conversationId: 's1',
  method: 'select',
  title: 'Pick one',
  options: [
    { label: 'Option A', value: 'a' },
    { label: 'Option B', value: 'b' },
  ],
};

const editableRequest: Request = { ...selectRequest, allowCustomAnswer: true };

let component: ReturnType<typeof mount> | undefined;
let target: HTMLDivElement;
let composer: HTMLTextAreaElement;

function enqueue(request: Request): void {
  requests.set(requestKey(request.conversationId, request.requestId), request);
}

function resolve(request: Request): void {
  getExtensionUiQueue().setAnswerDraft(request, null);
  requests.delete(requestKey(request.conversationId, request.requestId));
}

function button(label: string): HTMLButtonElement {
  const found = [...target.querySelectorAll('button')].find((candidate) => (candidate.getAttribute('aria-label') ?? candidate.textContent)?.includes(label));
  if (!found) {
    throw new Error(`Button not found: ${label}`);
  }
  return found;
}

async function waitForFocus(element: HTMLElement): Promise<void> {
  await vi.waitFor(() => expect(document.activeElement).toBe(element));
}

async function waitForFocusedButton(label: string): Promise<HTMLButtonElement> {
  await vi.waitFor(() => expect(document.activeElement).toBe(button(label)));
  return button(label);
}

function pressKey(element: HTMLElement, key: string, modifiers: KeyboardEventInit = {}): boolean {
  return element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...modifiers }));
}

function pressEnter(element: HTMLButtonElement): void {
  if (pressKey(element, 'Enter')) {
    element.click();
  } // jsdom does not synthesize native button activation.
}

function editorField(label: string): HTMLTextAreaElement {
  const field = [...target.querySelectorAll('textarea')].find((element) => [...(element.labels ?? [])].some((node) => node.textContent === label));
  if (!field) {
    throw new Error(`Text area not found: ${label}`);
  }
  return field;
}

async function typeText(element: HTMLTextAreaElement, text: string): Promise<void> {
  element.value = text;
  element.dispatchEvent(new Event('input', { bubbles: true }));
  await tick();
}

// A pointer tap reports a click count; keyboard and scripted clicks report 0.
function tap(element: HTMLButtonElement): void {
  element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
}

// Longer than the tap guard window.
const WAIT_OUT_GUARD = 450;

beforeEach(async () => {
  conversationRegistry.addConversation('s1', '/workspace/project', 'project');
  conversationRegistry.switchTo('s1');
  target = document.createElement('div');
  composer = document.createElement('textarea');
  composer.id = 'conversation-composer';
  document.body.append(target, composer);
  component = mount(InlineSelect, { target });
  await tick();
});

afterEach(async () => {
  if (component) {
    await unmount(component);
  }
  component = undefined;
  for (const request of requests.values()) {
    resolve(request);
  }
  vi.useRealTimers();
  mobile = false;
  fakeQueue.sendResponse.mockClear();
  conversationRegistry.conversations = {};
  conversationRegistry.viewedConversationId = null;
  document.body.replaceChildren();
});

describe('InlineSelect keyboard focus', () => {
  it('focuses the first answer when a desktop question arrives while typing', async () => {
    composer.focus();
    enqueue(selectRequest);
    await waitForFocusedButton('Option A');
  });

  it('exposes an empty selection as a named dialog that can be cancelled', async () => {
    enqueue({ ...selectRequest, options: [] });
    await tick();
    const dialog = target.querySelector<HTMLElement>('[role="dialog"][aria-label="Pick one"]');
    expect(dialog).not.toBeNull();
    if (!dialog) {
      throw new Error('Selection dialog not found');
    }
    await waitForFocus(dialog);
    pressKey(dialog, 'Escape');
    expect(fakeQueue.sendResponse).toHaveBeenCalledWith('r1', 's1', { cancelled: true });
    await waitForFocus(composer);
  });

  it('focuses the first answer of a confirmation', async () => {
    composer.focus();
    enqueue({ requestId: 'confirm', conversationId: 's1', method: 'confirm', title: 'Confirm' });
    await waitForFocusedButton('No');
  });

  it('does not take focus from an open modal', async () => {
    const modal = document.createElement('div');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    const input = document.createElement('input');
    modal.append(input);
    document.body.append(modal);
    input.focus();
    enqueue(selectRequest);
    await tick();
    await tick();
    expect(document.activeElement).toBe(input);
  });

  it('navigates and submits a normal select without offering an editor', async () => {
    enqueue(selectRequest);
    const first = await waitForFocusedButton('Option A');
    expect(target.textContent).not.toContain('Other…');
    expect(target.textContent).not.toContain('Annotate');
    expect(pressKey(first, 'Tab')).toBe(true);
    first.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    const second = button('Option B');
    expect(document.activeElement).toBe(second);
    pressEnter(second);
    expect(fakeQueue.sendResponse).toHaveBeenCalledWith('r1', 's1', { value: 'b' });
    await waitForFocus(composer);
  });

  it('activates the focused answer rather than a different highlighted answer', async () => {
    enqueue(selectRequest);
    const first = await waitForFocusedButton('Option A');
    const second = button('Option B');
    second.focus();
    first.dispatchEvent(new MouseEvent('mouseenter'));
    pressEnter(second);
    expect(fakeQueue.sendResponse).toHaveBeenCalledWith('r1', 's1', { value: 'b' });
    await waitForFocus(composer);
  });

  it('lets Enter activate Cancel even when an answer is highlighted', async () => {
    enqueue(selectRequest);
    await waitForFocusedButton('Option A');
    const cancel = button('cancel');
    cancel.focus();
    pressEnter(cancel);
    expect(fakeQueue.sendResponse).toHaveBeenCalledWith('r1', 's1', { cancelled: true });
    await waitForFocus(composer);
  });

  it('does not intercept modified browser shortcuts', async () => {
    enqueue(selectRequest);
    const first = await waitForFocusedButton('Option A');
    for (const modifiers of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
      const event = new KeyboardEvent('keydown', { key: '1', bubbles: true, cancelable: true, ...modifiers });
      first.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    }
    expect(fakeQueue.sendResponse).not.toHaveBeenCalled();
    first.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true, cancelable: true }));
    expect(fakeQueue.sendResponse).toHaveBeenCalledWith('r1', 's1', { value: 'a' });
  });

  it('returns to the composer when Escape dismisses the question', async () => {
    enqueue(selectRequest);
    const first = await waitForFocusedButton('Option A');
    first.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(fakeQueue.sendResponse).toHaveBeenCalledWith('r1', 's1', { cancelled: true });
    await waitForFocus(composer);
  });

  it('focuses the next queued question before returning to the composer', async () => {
    enqueue(selectRequest);
    enqueue({ ...selectRequest, requestId: 'r2', options: [{ label: 'Next answer', value: 'next' }] });
    const first = await waitForFocusedButton('Option A');
    pressEnter(first);
    const next = await waitForFocusedButton('Next answer');
    pressEnter(next);
    await waitForFocus(composer);
  });

  it('focuses a queued confirmation after a selection', async () => {
    enqueue(selectRequest);
    enqueue({ requestId: 'confirm', conversationId: 's1', method: 'confirm', title: 'Confirm' });
    const first = await waitForFocusedButton('Option A');
    pressEnter(first);
    const no = await waitForFocusedButton('No');
    pressEnter(no);
    expect(fakeQueue.sendResponse).toHaveBeenCalledWith('confirm', 's1', { confirmed: false });
    await waitForFocus(composer);
  });

  it('returns to the composer when a remote resolution removes the focused question', async () => {
    enqueue(selectRequest);
    await waitForFocusedButton('Option A');
    resolve(selectRequest);
    await waitForFocus(composer);
  });

  it('does not steal focus after a remote resolution if the user left the question', async () => {
    const outside = document.createElement('button');
    document.body.append(outside);
    enqueue(selectRequest);
    await waitForFocusedButton('Option A');
    outside.focus();
    resolve(selectRequest);
    await tick();
    await tick();
    expect(document.activeElement).toBe(outside);
  });

  it('does not restore focus into a different conversation', async () => {
    conversationRegistry.addConversation('s2', '/workspace/other', 'other');
    enqueue(selectRequest);
    const first = await waitForFocusedButton('Option A');
    pressEnter(first);
    conversationRegistry.switchTo('s2');
    await tick();
    await tick();
    expect(document.activeElement).not.toBe(composer);
  });

  it.each(['mobile', 'desktop'] as const)('preserves focus on a %s composer that contains text', async (viewport) => {
    mobile = viewport === 'mobile';
    composer.value = 'draft text';
    composer.focus();
    enqueue(selectRequest);
    await tick();
    await tick();
    expect(document.activeElement).toBe(composer);
  });

  it('focuses an empty mobile composer when a question arrives', async () => {
    mobile = true;
    composer.focus();
    enqueue(selectRequest);
    await waitForFocusedButton('Option A');
  });

  it('does not focus the mobile composer when a question is answered', async () => {
    mobile = true;
    enqueue(selectRequest);
    await tick();
    button('Option A').click();
    await tick();
    await tick();
    expect(document.activeElement).not.toBe(composer);
  });

  it('keeps an explicit focus change made while the question opens', async () => {
    enqueue(selectRequest);
    await tick();
    const collapse = target.querySelector<HTMLButtonElement>('button[aria-label="Collapse"]')!;
    collapse.focus();
    collapse.click();
    await tick();
    expect(document.activeElement).toBe(collapse);
    expect(collapse.getAttribute('aria-expanded')).toBe('false');
  });
});

describe('InlineSelect custom answers', () => {
  it('opens a note inline with Tab and returns focus to the answer with Escape', async () => {
    enqueue(editableRequest);
    const first = await waitForFocusedButton('Option A');
    pressKey(first, 'ArrowDown');
    const second = button('Option B');
    expect(pressKey(second, 'Tab', { shiftKey: true })).toBe(true);
    expect(pressKey(second, 'Tab')).toBe(false);
    const field = editorField('Note for Option B (optional)');
    expect(document.activeElement).toBe(field);
    expect(second.compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(field.compareDocumentPosition(button('Other…')) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);

    pressKey(field, 'Escape');
    expect(document.activeElement).toBe(second);
    expect(fakeQueue.sendResponse).not.toHaveBeenCalled();
  });

  it('opens Other with Tab, leaves editing keys alone, and sends free text with Enter', async () => {
    enqueue(editableRequest);
    const first = await waitForFocusedButton('Option A');
    pressKey(first, 'ArrowDown');
    pressKey(button('Option B'), 'ArrowDown');
    const other = button('Other…');
    expect(document.activeElement).toBe(other);
    expect(pressKey(other, 'Tab')).toBe(false);
    const field = editorField('Your answer');
    expect(document.activeElement).toBe(field);

    await typeText(field, '  \n ');
    const submit = button('Submit answer');
    expect(submit.disabled).toBe(true);
    submit.click();
    for (const key of ['1', 'ArrowUp']) {
      expect(pressKey(field, key)).toBe(true);
    }
    expect(pressKey(field, 'Enter')).toBe(false);
    expect(fakeQueue.sendResponse).not.toHaveBeenCalled();

    const answer = '  1: Use the next step\nthen stop.  ';
    await typeText(field, answer);
    expect(pressKey(field, 'Enter', { shiftKey: true })).toBe(true);
    expect(pressKey(field, 'Enter', { isComposing: true })).toBe(true);
    expect(fakeQueue.sendResponse).not.toHaveBeenCalled();
    expect(pressKey(field, 'Enter')).toBe(false);
    expect(fakeQueue.sendResponse).toHaveBeenCalledWith('r1', 's1', { value: answer });
    await waitForFocus(composer);
  });

  it('keeps Enter as a newline in the mobile editor', async () => {
    mobile = true;
    enqueue(editableRequest);
    await waitForFocusedButton('Option A');
    button('Other…').click();
    const field = editorField('Your answer');
    await tick();
    expect(document.activeElement).not.toBe(field);
    field.focus();
    await typeText(field, 'Mobile answer');
    expect(pressKey(field, 'Enter')).toBe(true);
    expect(fakeQueue.sendResponse).not.toHaveBeenCalled();
    button('Submit answer').click();
    expect(fakeQueue.sendResponse).toHaveBeenCalledWith('r1', 's1', { value: 'Mobile answer' });
  });

  it('offers Other as the first action when there are no stock choices', async () => {
    enqueue({ ...editableRequest, options: [] });
    const other = await waitForFocusedButton('Other…');
    pressEnter(other);
    expect(document.activeElement).toBe(editorField('Your answer'));
  });

  it('preserves the original stock choice and the note in the response', async () => {
    const choice = '1. Option A — Description  ';
    enqueue({ ...editableRequest, options: [choice] });
    await waitForFocusedButton('Option A');
    const addNote = button('Annotate Option A');
    addNote.focus();
    pressEnter(addNote);
    const field = editorField('Note for Option A (optional)');
    expect(document.activeElement).toBe(field);
    const note = '  My note\ncontinues here.  ';
    await typeText(field, note);
    pressKey(field, 'Enter');
    expect(fakeQueue.sendResponse).toHaveBeenCalledWith('r1', 's1', { value: `${choice}\nAnnotation: ${note}` });
  });

  it('submits a plain choice from an empty note editor', async () => {
    enqueue(editableRequest);
    await waitForFocusedButton('Option A');
    button('Annotate Option B').click();
    await typeText(editorField('Note for Option B (optional)'), ' \n ');
    button('Submit answer').click();
    expect(fakeQueue.sendResponse).toHaveBeenCalledWith('r1', 's1', { value: 'b' });
  });

  it('keeps single-key stock choices for editable requests', async () => {
    enqueue(editableRequest);
    const first = await waitForFocusedButton('Option A');
    pressKey(first, '2');
    expect(fakeQueue.sendResponse).toHaveBeenCalledWith('r1', 's1', { value: 'b' });
  });

  it('returns focus to the edit action before Escape cancels the question', async () => {
    enqueue(editableRequest);
    await waitForFocusedButton('Option A');
    button('Annotate Option B').click();
    pressKey(editorField('Note for Option B (optional)'), 'Escape');
    const addNote = await waitForFocusedButton('Annotate Option B');
    expect(fakeQueue.sendResponse).not.toHaveBeenCalled();
    pressKey(addNote, 'Escape');
    expect(fakeQueue.sendResponse).toHaveBeenCalledWith('r1', 's1', { cancelled: true });
    await waitForFocus(composer);
  });

  it('does not carry a draft into the next question after a remote answer', async () => {
    enqueue(editableRequest);
    enqueue({ ...editableRequest, requestId: 'r2' });
    await waitForFocusedButton('Option A');
    button('Other…').click();
    await typeText(editorField('Your answer'), 'Unsent draft');
    resolve(editableRequest);
    await waitForFocusedButton('Option A');
    button('Other…').click();
    expect(editorField('Your answer').value).toBe('');
  });
});

describe('InlineSelect voting', () => {
  const question: Request = { ...editableRequest, question: { voteCount: 0 } };

  function activeCountdown() {
    const startedAtMs = Date.now();
    return { held: false, startedAtMs, deadlineMs: startedAtMs + 3000 };
  }

  it.each([false, true])('restores the unsent annotation for each conversation after switching (mobile: %s)', async (isMobile) => {
    mobile = isMobile;
    conversationRegistry.addConversation('s2', '/workspace/other', 'other');
    enqueue(question);
    enqueue({ ...question, conversationId: 's2' });
    await tick();
    button(isMobile ? 'Add note to Option B' : 'Annotate Option B').click();
    const note = '  First line\nsecond line  ';
    await typeText(editorField('Note for Option B (optional)'), note);
    conversationRegistry.switchTo('s2');
    await tick();
    expect(target.querySelector('textarea')).toBeNull();
    button('Other…').click();
    await typeText(editorField('Your answer'), 'Different answer');
    conversationRegistry.switchTo('s1');
    await tick();
    expect(editorField('Note for Option B (optional)').value).toBe(note);
    expect(fakeQueue.sendResponse).not.toHaveBeenCalled();
    button('Back').click();
    conversationRegistry.switchTo('s2');
    await tick();
    expect(editorField('Your answer').value).toBe('Different answer');
    conversationRegistry.switchTo('s1');
    await tick();
    expect(target.querySelector('textarea')).toBeNull();
  });

  it('sends a choice index and a separate annotation, then lets the voter edit the note', async () => {
    const duplicateChoices = {
      ...question,
      options: [
        { label: 'Option A', value: 'same' },
        { label: 'Option B', value: 'same' },
      ],
    };
    enqueue(duplicateChoices);
    await waitForFocusedButton('Option A');
    button('Annotate Option B').click();
    const note = '  Keep this\non two lines.  ';
    const field = editorField('Note for Option B (optional)');
    await typeText(field, note);
    pressKey(field, 'Enter');
    const ownVote = { optionIndex: 1, annotation: note };
    expect(fakeQueue.sendResponse).toHaveBeenLastCalledWith('r1', 's1', { vote: ownVote });
    enqueue({ ...duplicateChoices, question: { voteCount: 1, countdown: activeCountdown(), ownVote } });
    await vi.waitFor(() => expect(target.textContent).toContain('Vote sent. You can change it.'));
    expect(button('Option B').getAttribute('aria-pressed')).toBe('true');

    button('Annotate Option B').click();
    const next = editorField('Note for Option B (optional)');
    expect(next.value).toBe(note);
    await typeText(next, 'Revised note');
    button('Update vote').click();
    expect(fakeQueue.sendResponse).toHaveBeenLastCalledWith('r1', 's1', { vote: { optionIndex: 1, annotation: 'Revised note' } });
  });

  it('sends a typed custom vote and restores its text when edited', async () => {
    enqueue(question);
    await waitForFocusedButton('Option A');
    button('Other…').click();
    const answer = '  My own answer\nwith a second line.  ';
    await typeText(editorField('Your answer'), answer);
    button('Submit answer').click();
    const ownVote = { customAnswer: answer };
    expect(fakeQueue.sendResponse).toHaveBeenLastCalledWith('r1', 's1', { vote: ownVote });
    enqueue({ ...question, question: { voteCount: 1, countdown: activeCountdown(), ownVote } });
    await vi.waitFor(() => expect(target.querySelector('textarea')).toBeNull());

    button('Other…').click();
    expect(editorField('Your answer').value).toBe(answer);
  });

  it('shows an updated vote from another tab without interrupting an unsent edit', async () => {
    const countdown = activeCountdown();
    enqueue({ ...question, question: { voteCount: 1, countdown, ownVote: { customAnswer: 'My vote' } } });
    await waitForFocusedButton('Option A');
    button('Other…').click();
    const field = editorField('Your answer');
    await typeText(field, 'Unsent edit');

    enqueue({ ...question, question: { voteCount: 1, countdown, ownVote: { optionIndex: 0 } } });
    await tick();
    expect(button('Option A').getAttribute('aria-pressed')).toBe('true');
    expect(button('Option A').textContent).toContain('Your vote');
    expect(button('Other…').textContent).not.toContain('Your vote');
    expect(editorField('Your answer').value).toBe('Unsent edit');
    expect(document.activeElement).toBe(editorField('Your answer'));
  });

  it('keeps a rejected vote editable for retry', async () => {
    enqueue(question);
    await waitForFocusedButton('Option A');
    button('Other…').click();
    const field = editorField('Your answer');
    await typeText(field, 'Try this');
    fakeQueue.sendResponse.mockResolvedValueOnce(false);
    button('Submit answer').click();
    await vi.waitFor(() => expect(target.querySelector('[role="alert"]')?.textContent).toContain('Could not send your vote'));
    expect(editorField('Your answer').value).toBe('Try this');
    expect(button('Submit answer').disabled).toBe(false);
  });

  it('updates the countdown and sends controls without closing the panel', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    const countdown = activeCountdown();
    enqueue(question);
    await waitForFocusedButton('Option A');
    expect(target.textContent).not.toContain('0 votes');
    expect(target.querySelector('[aria-label="Voting countdown"]')).toBeNull();
    pressKey(button('Option B'), '2');
    expect(fakeQueue.sendResponse).toHaveBeenLastCalledWith('r1', 's1', { vote: { optionIndex: 1 } });

    enqueue({ ...question, question: { voteCount: 1, countdown } });
    await tick();
    expect(target.textContent).toContain('1 vote');
    expect(target.textContent).toContain('3s remaining');
    expect(target.textContent).not.toContain('On hold');
    vi.advanceTimersByTime(1200);
    await tick();
    expect(target.textContent).toContain('2s remaining');

    fakeQueue.sendResponse.mockClear();
    button('Collapse').click();
    enqueue({ ...question, question: { voteCount: 2, countdown } });
    await tick();
    expect(target.textContent).toContain('2 votes');
    expect(target.querySelector('[aria-label="Voting countdown"]')).toBeNull();
    expect(fakeQueue.sendResponse).not.toHaveBeenCalled();
    button('Expand').click();
    await tick();

    button('Hold').click();
    expect(fakeQueue.sendResponse).toHaveBeenLastCalledWith('r1', 's1', { questionControl: 'hold' });
    enqueue({ ...question, question: { voteCount: 2, countdown: { ...countdown, held: true } } });
    await tick();
    vi.advanceTimersByTime(2000);
    await tick();
    expect(target.textContent).toContain('0s remaining');
    expect(target.textContent).toContain('On hold');
    button('Resume').click();
    expect(fakeQueue.sendResponse).toHaveBeenLastCalledWith('r1', 's1', { questionControl: 'resume' });
    await tick();
    button('Finish now').click();
    expect(fakeQueue.sendResponse).toHaveBeenLastCalledWith('r1', 's1', { questionControl: 'finish' });
    expect(target.querySelector('[role="dialog"]')).not.toBeNull();
    resolve(question);
    await tick();
    expect(target.querySelector('[role="dialog"]')).toBeNull();
  });
});

describe('InlineSelect tap guard', () => {
  it('ignores a tap that lands as the question appears', async () => {
    enqueue(selectRequest);
    await tick();
    tap(button('Option A'));
    expect(fakeQueue.sendResponse).not.toHaveBeenCalled();
  });

  it('ignores a tap on a confirmation button that lands as it appears', async () => {
    enqueue({ requestId: 'confirm', conversationId: 's1', method: 'confirm', title: 'Confirm' });
    await tick();
    tap(button('Yes'));
    expect(fakeQueue.sendResponse).not.toHaveBeenCalled();
  });

  it('answers a tap after the guard window', async () => {
    enqueue(selectRequest);
    await tick();
    await new Promise((resolve) => {
      setTimeout(resolve, WAIT_OUT_GUARD);
    });
    tap(button('Option B'));
    expect(fakeQueue.sendResponse).toHaveBeenCalledWith('r1', 's1', { value: 'b' });
  });

  it('arms the guard again for the next question', async () => {
    enqueue(selectRequest);
    enqueue({ ...selectRequest, requestId: 'r2', options: [{ label: 'Next answer', value: 'next' }] });
    await tick();
    await new Promise((resolve) => {
      setTimeout(resolve, WAIT_OUT_GUARD);
    });
    tap(button('Option A'));
    await tick();
    tap(button('Next answer'));
    expect(fakeQueue.sendResponse).toHaveBeenCalledTimes(1);
    expect(fakeQueue.sendResponse).toHaveBeenCalledWith('r1', 's1', { value: 'a' });
  });

  it('keeps keyboard answers available during the guard', async () => {
    enqueue(selectRequest);
    await tick();
    const first = button('Option A');
    first.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true, cancelable: true }));
    expect(fakeQueue.sendResponse).toHaveBeenCalledWith('r1', 's1', { value: 'a' });
  });
});
