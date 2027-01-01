// @vitest-environment jsdom
import { mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { localActivity } from '#lib/local-activity.svelte.js';
import { connection } from '#lib/stores/connection.svelte.js';
import { routeNotificationIntent, conversationRegistry, switchToConversation } from '#lib/stores/conversation-registry.svelte.js';
import ConversationPage from './+page.svelte';

vi.mock('$app/state', () => ({ navigating: { type: null }, page: { params: { conversationId: 'root' } } }));

let page: ReturnType<typeof mount>;
let stop: () => void;
let interact: () => void;
const acknowledgements = () =>
  vi
    .mocked(connection.send)
    .mock.calls.map(([command]) => command)
    .filter((command) => command.type === 'acknowledge_notification');

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(640);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  // jsdom cannot dispatch trusted input through dispatchEvent.
  const target: EventTarget = window;
  const listen = vi.spyOn(target, 'addEventListener');
  stop = localActivity.start();
  const wheel = listen.mock.calls.find(([type]) => type === 'wheel')![1] as EventListener;
  listen.mockRestore();
  interact = () => wheel({ isTrusted: true } as Event);
  vi.spyOn(connection, 'send').mockResolvedValue({ id: 'test', success: true });
  connection.ready = true;
  conversationRegistry.addConversation('root', '/work', 'work');
  conversationRegistry.conversations.root.messages.push({ role: 'assistant', content: [{ type: 'text', text: 'Result' }] });
});

afterEach(async () => {
  await unmount(page);
  stop();
  conversationRegistry.conversations = {};
  conversationRegistry.clearSubagentRoot('root');
  conversationRegistry.viewedConversationId = null;
  connection.ready = false;
  connection.notificationState = null;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function notify(notificationId: number) {
  connection.notificationState = {
    type: 'notification_state',
    user: 'user',
    version: notificationId,
    pending: [
      { conversationId: 'other', notificationId: 1, reason: 'idle' },
      { conversationId: 'root', notificationId: 2, reason: 'interaction', itemId: 'q' },
      { conversationId: 'root', notificationId: 3, reason: 'download', itemId: 'file' },
      { conversationId: 'root', notificationId, reason: 'idle' },
    ],
  };
}

async function settle() {
  await tick();
  await vi.advanceTimersByTimeAsync(1000);
}

it('acknowledges only the current idle result after a manual open settles', async () => {
  switchToConversation('root');
  notify(4);
  page = mount(ConversationPage, { target: document.body });
  await tick();
  notify(5);
  await settle();
  expect(acknowledgements()).toEqual([{ type: 'acknowledge_notification', conversationId: 'root', notificationId: 5 }]);
});

it.each(['sync', 'auto-advance', 'restore'])('does not carry local input through %s, but notices a result arriving during reading', async (visit) => {
  interact();
  if (visit === 'restore') {
    conversationRegistry.adoptRouteView('root');
  } else {
    conversationRegistry.switchTo('root', { automatic: visit === 'auto-advance' });
  }
  notify(4);
  page = mount(ConversationPage, { target: document.body });
  await settle();
  expect(acknowledgements()).toEqual([]);
  interact();
  await settle();
  notify(5);
  await settle();
  expect(acknowledgements().map((ack) => ack.notificationId)).toEqual([4, 5]);
});

it('waits for the latest visible transcript even after an OS notification click', async () => {
  await routeNotificationIntent({ conversationId: 'root' });
  notify(4);
  page = mount(ConversationPage, { target: document.body });
  await tick();
  const transcript = document.querySelector<HTMLElement>('[aria-label="Conversation transcript"]')!;
  transcript.scrollTop = -300;
  transcript.dispatchEvent(new Event('scroll'));
  await settle();
  expect(acknowledgements()).toEqual([]);
  transcript.scrollTop = 0;
  transcript.dispatchEvent(new Event('scroll'));
  await settle();
  expect(acknowledgements()).toEqual([{ type: 'acknowledge_notification', conversationId: 'root', notificationId: 4 }]);
});

it('does not read a root result from its child transcript', async () => {
  switchToConversation('root');
  conversationRegistry.handleEvent({
    type: 'subagent_view_snapshot',
    conversationId: 'root',
    childConversationId: 'child',
    path: ['worker'],
    incarnation: 'inc',
    viewCursor: 0,
    state: {
      conversationId: 'child',
      sessionFile: undefined,
      model: null,
      thinkingLevel: 'high',
      availableThinkingLevels: [],
      isStreaming: false,
      isCompacting: false,
      autoCompactionEnabled: false,
      messageCount: 1,
    },
    messages: [{ role: 'assistant', content: [{ type: 'text', text: 'Worker finished' }] }],
  });
  conversationRegistry.selectSubagentView('root', ['worker']);
  page = mount(ConversationPage, { target: document.body });
  notify(4);
  await settle();
  expect(document.body.textContent).toContain('Worker finished');
  expect(acknowledgements()).toEqual([]);
  conversationRegistry.selectSubagentView('root', null);
  await settle();
  expect(acknowledgements().map((ack) => ack.notificationId)).toEqual([4]);
});

it('leaves a hidden or unfocused result pending until the user reads it', async () => {
  switchToConversation('root');
  page = mount(ConversationPage, { target: document.body });
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  notify(4);
  await settle();
  visibility.mockReturnValue('visible');
  vi.mocked(document.hasFocus).mockReturnValue(false);
  notify(5);
  await settle();
  expect(acknowledgements()).toEqual([]);
  vi.mocked(document.hasFocus).mockReturnValue(true);
  interact();
  await settle();
  expect(acknowledgements().map((ack) => ack.notificationId)).toEqual([5]);
});
