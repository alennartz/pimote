// @vitest-environment jsdom
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
import { connection } from '#lib/stores/connection.svelte.js';
import { editorTextRequest, setEditorText } from '#lib/stores/input-bar.svelte.js';
import type InputBarComponent from './InputBar.svelte';

// mobile-viewport.svelte.ts seeds its state from matchMedia at module load,
// and InputBar imports it statically — so the stub must be installed before
// the component module (and its imports) are first evaluated below.
type ChangeListener = (event: { matches: boolean }) => void;
const changeListeners = new Set<ChangeListener>();
const mobileMatches = false;

vi.stubGlobal(
  'matchMedia',
  vi.fn(() => ({
    get matches() {
      return mobileMatches;
    },
    addEventListener: (_type: 'change', listener: ChangeListener) => {
      changeListeners.add(listener);
    },
    removeEventListener: (_type: 'change', listener: ChangeListener) => {
      changeListeners.delete(listener);
    },
  })),
);

let InputBar: typeof InputBarComponent;

beforeAll(async () => {
  ({ default: InputBar } = await import('./InputBar.svelte'));
});

function setupConversation(conversationId = 's1') {
  conversationRegistry.addConversation(conversationId, `/workspace/${conversationId}`, conversationId);
  conversationRegistry.switchTo(conversationId);
  connection.ready = true;
  return conversationRegistry.conversations[conversationId];
}

function render() {
  const target = document.createElement('div');
  const component = mount(InputBar, { target });
  return {
    target,
    destroy: () => {
      void unmount(component);
    },
  };
}

function messageTextarea(target: HTMLElement): HTMLTextAreaElement {
  return target.querySelector('textarea[aria-label="Message"]')!;
}

function goHome() {
  conversationRegistry.viewedConversationId = null;
}

function selectChild() {
  conversationRegistry.handleEvent({
    type: 'subagent_view_snapshot',
    conversationId: 's1',
    childConversationId: 'child-s1',
    path: ['worker'],
    incarnation: 'inc-1',
    viewCursor: 1,
    state: {
      model: null,
      thinkingLevel: 'off',
      availableThinkingLevels: [],
      isStreaming: false,
      isCompacting: false,
      sessionFile: undefined,
      conversationId: 'child-s1',
      autoCompactionEnabled: true,
      messageCount: 0,
    },
    messages: [],
  } as any);
  conversationRegistry.selectSubagentView('s1', ['worker']);
}

afterEach(() => {
  conversationRegistry.clearSubagentRoot('s1');
  conversationRegistry.conversations = {};
  conversationRegistry.viewedConversationId = null;
  connection.ready = false;
  editorTextRequest.conversationId = '';
  editorTextRequest.text = '';
  editorTextRequest.seq = 0;
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe('InputBar editor text request replay', () => {
  it('does not replay a stale editor text request when remounting the same conversation', async () => {
    const conversation = setupConversation();
    const first = render();
    await tick();
    first.destroy();

    // Simulate a past setEditorText for this conversation (tree navigation,
    // dequeue-steering, fork, extension) delivered while previously mounted.
    setEditorText('s1', 'old message from history');

    // Navigate home, then reopen the same conversation (fresh InputBar mount).
    goHome();
    conversationRegistry.switchTo('s1');
    const second = render();
    await tick();

    expect(messageTextarea(second.target).value).toBe('');
    expect(conversation.draftText).toBe('');
    second.destroy();
  });

  it('restores the persisted draft, not a stale request, on remount', async () => {
    const conversation = setupConversation();
    const first = render();
    await tick();
    first.destroy();

    setEditorText('s1', 'old message from history');
    conversation.draftText = 'saved draft';

    goHome();
    conversationRegistry.switchTo('s1');
    const second = render();
    await tick();

    expect(messageTextarea(second.target).value).toBe('saved draft');
    second.destroy();
  });

  it('still applies a request that arrives while the conversation is mounted', async () => {
    setupConversation();
    const { target, destroy } = render();
    await tick();

    setEditorText('s1', 'live text');
    await tick();

    expect(messageTextarea(target).value).toBe('live text');
    destroy();
  });

  it('does not apply a root request while a child surface is selected', async () => {
    const conversation = setupConversation();
    selectChild();
    const { target, destroy } = render();
    await tick();

    conversationRegistry.setDraftText('s1', 'restored root draft');
    await tick();

    expect(conversation.draftText).toBe('restored root draft');
    expect(messageTextarea(target).value).toBe('');
    destroy();
  });

  it('persists ordinary typing in the viewed conversation draft', async () => {
    const conversation = setupConversation();
    const { target, destroy } = render();
    await tick();

    const textarea = messageTextarea(target);
    textarea.value = 'typed text';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();

    expect(conversation.draftText).toBe('typed text');
    destroy();
  });

  it('restores each conversation draft when switching views', async () => {
    const first = setupConversation('s1');
    first.draftText = 'first draft';
    conversationRegistry.addConversation('s2', '/workspace/s2', 's2');
    conversationRegistry.conversations.s2.draftText = 'second draft';
    const { target, destroy } = render();
    await tick();

    expect(messageTextarea(target).value).toBe('first draft');
    conversationRegistry.switchTo('s2');
    await tick();
    expect(messageTextarea(target).value).toBe('second draft');
    conversationRegistry.switchTo('s1');
    await tick();
    expect(messageTextarea(target).value).toBe('first draft');
    destroy();
  });

  it('keeps injected text in the target draft while switching away and back', async () => {
    const conversation = setupConversation('s1');
    conversationRegistry.addConversation('s2', '/workspace/s2', 's2');
    const { target, destroy } = render();
    await tick();

    conversationRegistry.setDraftText('s1', 'injected text');
    await tick();
    expect(messageTextarea(target).value).toBe('injected text');

    conversationRegistry.switchTo('s2');
    await tick();
    conversationRegistry.switchTo('s1');
    await tick();

    expect(conversation.draftText).toBe('injected text');
    expect(messageTextarea(target).value).toBe('injected text');
    destroy();
  });

  it('restores injected text when the composer mounts after the injection', async () => {
    const conversation = setupConversation('s1');
    conversationRegistry.setDraftText('s1', 'injected while unmounted');

    const { target, destroy } = render();
    await tick();

    expect(conversation.draftText).toBe('injected while unmounted');
    expect(messageTextarea(target).value).toBe('injected while unmounted');
    destroy();
  });
});
