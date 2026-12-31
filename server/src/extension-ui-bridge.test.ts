import type { ExtensionUIDialogOptions } from '@earendil-works/pi-coding-agent';
import type { QuestionSelectOptions } from '@pimote/sdk';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createExtensionUIBridge } from './extension-ui-bridge.js';
import type { PimoteEvent, ExtensionUiRequestEvent, ExtensionUiResponseCommand } from '../../shared/dist/index.js';
import { respondToSlotUi } from './conversation-slot.js';
import type { ManagedSlot, EventSocket, ConversationObserver } from './conversation-manager.js';
import type { PushNotificationService, PushNotificationPayload } from './push-notification.js';
import { QueueOwnership } from './queue-ownership.js';

interface MockSlotFixture {
  slot: ManagedSlot;
  sent: Array<PimoteEvent>;
}

/** Create a mock ManagedSlot with a recording WebSocket. */
function createMockSlot(): MockSlotFixture {
  const sent: Array<PimoteEvent> = [];
  const ws: EventSocket = {
    readyState: 1, // OPEN
    send(data: string) {
      sent.push(JSON.parse(data));
    },
  };

  const observer: ConversationObserver = {
    ws,
    clientId: 'test-client',
    cursor: 0,
    onConversationReset: null,
  };

  const slot = {
    runtime: {} as any,
    workspacePath: '/test',
    eventBusRef: { current: null },
    observers: new Map([[observer.clientId, observer]]),
    conversationState: {
      id: 'test-session',
      eventBuffer: {} as any,
      status: 'idle' as const,
      needsAttention: false,
      idleSince: Date.now(),
      unsubscribe: () => {},
      pendingUiResponses: new Map(),
      extensionsBound: false,
      sessionIdentity: {} as any,
      panelState: new Map(),
      downloads: [],
      panelListenerUnsubs: [],
      panelThrottleTimer: null,
      treeNavigationInProgress: false,
      queueOwnership: new QueueOwnership(),
    },
    get session() {
      return this.runtime.session;
    },
  } satisfies ManagedSlot;

  return { slot, sent };
}

/** Resolve a pending UI response by requestId. */
function resolveUi(slot: ManagedSlot, requestId: string, value: unknown): void {
  const pending = slot.conversationState.pendingUiResponses.get(requestId);
  if (pending) {
    slot.conversationState.pendingUiResponses.delete(requestId);
    pending.resolve(value);
  }
}

function createMockPushService(): PushNotificationService & { notified: Array<PushNotificationPayload> } {
  const notified: Array<PushNotificationPayload> = [];
  return {
    notified,
    resolveInteraction: vi.fn(),
    async notify(payload: PushNotificationPayload) {
      notified.push(payload);
    },
    async initialize() {},
    async addSubscription() {},
    async removeSubscription() {},
    getSubscriptions: () => [],
  } as unknown as PushNotificationService & { notified: Array<PushNotificationPayload> };
}

describe('createExtensionUIBridge', () => {
  let slot: ManagedSlot;
  let sent: Array<PimoteEvent>;

  beforeEach(() => {
    const mock = createMockSlot();
    slot = mock.slot;
    sent = mock.sent;
  });

  describe('rotation', () => {
    const questionOptions: ExtensionUIDialogOptions & QuestionSelectOptions = { collectVotes: true, allowCustomAnswer: true };

    function interactions(...users: Array<string>) {
      const observer = slot.observers.get('test-client')!;
      slot.observers.clear();
      for (const username of users) {
        slot.observers.set(username, { ...observer, username, clientId: username });
      }
      const dispatch: Array<Array<string>> = [];
      const outstanding: Array<number> = [];
      slot.conversationState.rotationDispatch = (users) => dispatch.push([...users].sort());
      slot.conversationState.rotationInputChanged = () => outstanding.push(slot.conversationState.pendingUiResponses.size);
      const reply = (username: string, data: Partial<ExtensionUiResponseCommand>) => {
        const request = sent.findLast((event) => event.type === 'extension_ui_request')!;
        respondToSlotUi(slot, { type: 'extension_ui_response', requestId: request.requestId, ...data }, username, username);
      };
      return { ui: createExtensionUIBridge(slot), reply, outstanding, dispatch };
    }

    it('credits only voters, once each, after a held question is delivered', async () => {
      vi.useFakeTimers();
      try {
        const { ui, reply, dispatch, outstanding } = interactions('Alice', 'Bob', 'Reader');
        const answer = ui.select('Which route?', ['North', 'South'], questionOptions);
        reply('Alice', { vote: { optionIndex: 0 } });
        reply('Reader', { questionControl: 'hold' });
        reply('Bob', { vote: { optionIndex: 1 } });
        reply('Alice', { vote: { optionIndex: 1 } });
        await vi.advanceTimersByTimeAsync(30_000);
        expect(dispatch).toEqual([]);
        reply('Reader', { questionControl: 'resume' });
        await expect(answer).resolves.toContain('South');
        expect(dispatch).toEqual([['Alice', 'Bob']]);
        expect(outstanding.at(-1)).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('drops unsubmitted ballots when a question is aborted, even if Finish arrives immediately', async () => {
      const { ui, reply, dispatch, outstanding } = interactions('Alice', 'Bob');
      const controller = new AbortController();
      const answer = ui.select('Which route?', ['North'], { ...questionOptions, signal: controller.signal });
      reply('Alice', { vote: { optionIndex: 0 } });
      controller.abort();
      reply('Bob', { questionControl: 'finish' });
      await expect(answer).resolves.toBeUndefined();
      expect(dispatch).toEqual([]);
      expect(outstanding.at(-1)).toBe(0);
    });

    it('credits a solo vote and an explicit No, not aborted, cancelled or duplicate responses', async () => {
      const { ui, reply, dispatch, outstanding } = interactions('Alice');
      const controller = new AbortController();
      const vote = ui.select('Which route?', ['North'], questionOptions);
      reply('Alice', { vote: { optionIndex: 0 } });
      await expect(vote).resolves.toBe('North');
      expect(dispatch).toEqual([['Alice']]);
      const input = ui.input('Name?', undefined, { signal: controller.signal });
      const confirm = ui.confirm('Okay?', 'Continue?');
      expect(outstanding.at(-1)).toBe(2);
      expect(() => reply('Alice', { value: 'not a confirmation' })).toThrow();
      reply('Alice', { confirmed: false });
      reply('Alice', { confirmed: true });
      await expect(confirm).resolves.toBe(false);
      expect(outstanding.at(-1)).toBe(1);
      controller.abort();
      await expect(input).resolves.toBeUndefined();
      const edit = ui.editor('Title');
      reply('Alice', { cancelled: true });
      await expect(edit).resolves.toBeUndefined();
      expect(dispatch).toEqual([['Alice'], ['Alice']]);
      expect(outstanding.at(-1)).toBe(0);
    });
  });

  describe('select()', () => {
    it('should send extension_ui_request with correct fields and resolve with response', async () => {
      const ui = createExtensionUIBridge(slot);
      const promise = ui.select('Pick one', ['option-a', 'option-b', 'option-c']);

      expect(sent).toHaveLength(1);
      const event = sent[0] as ExtensionUiRequestEvent;
      expect(event.type).toBe('extension_ui_request');
      expect(event.method).toBe('select');
      expect(event.title).toBe('Pick one');
      expect(event.options).toEqual(['option-a', 'option-b', 'option-c']);
      expect(event.allowCustomAnswer).toBeUndefined();
      expect(event.conversationId).toBe('test-session');
      expect(typeof event.requestId).toBe('string');
      expect(event.requestId.length).toBeGreaterThan(0);

      // Pending promise should exist
      expect(slot.conversationState.pendingUiResponses.has(event.requestId)).toBe(true);

      // Resolve it
      resolveUi(slot, event.requestId, 'option-b');
      const result = await promise;
      expect(result).toBe('option-b');
    });

    it('opts into custom answers and returns answer text unchanged', async () => {
      const ui = createExtensionUIBridge(slot);
      const opts: ExtensionUIDialogOptions & { allowCustomAnswer: boolean } = { allowCustomAnswer: true };
      const promise = ui.select('Pick one', ['option-a'], opts);
      const event = sent[0] as ExtensionUiRequestEvent;
      expect(event.allowCustomAnswer).toBe(true);

      const answer = '  A different answer.\nWith a second line.  ';
      resolveUi(slot, event.requestId, answer);
      expect(await promise).toBe(answer);
    });
  });

  describe('confirm()', () => {
    it('should send confirm request and resolve with boolean', async () => {
      const ui = createExtensionUIBridge(slot);
      const promise = ui.confirm('Are you sure?', 'This action is irreversible');

      const event = sent[0] as ExtensionUiRequestEvent;
      expect(event.method).toBe('confirm');
      expect(event.title).toBe('Are you sure?');
      expect(event.message).toBe('This action is irreversible');

      resolveUi(slot, event.requestId, true);
      expect(await promise).toBe(true);
    });
  });

  describe('input()', () => {
    it('should send input request and resolve with string', async () => {
      const ui = createExtensionUIBridge(slot);
      const promise = ui.input('Enter name', 'placeholder text');

      const event = sent[0] as ExtensionUiRequestEvent;
      expect(event.method).toBe('input');
      expect(event.title).toBe('Enter name');
      expect(event.placeholder).toBe('placeholder text');

      resolveUi(slot, event.requestId, 'user typed this');
      expect(await promise).toBe('user typed this');
    });
  });

  describe('editor()', () => {
    it('should send editor request and resolve with string', async () => {
      const ui = createExtensionUIBridge(slot);
      const promise = ui.editor('Edit text', 'initial content');

      const event = sent[0] as ExtensionUiRequestEvent;
      expect(event.method).toBe('editor');
      expect(event.title).toBe('Edit text');
      expect(event.prefill).toBe('initial content');

      resolveUi(slot, event.requestId, 'edited content');
      expect(await promise).toBe('edited content');
    });
  });

  describe('timeout handling', () => {
    it('limits the push to the question deadline and withdraws it on timeout', async ({ onTestFinished }) => {
      vi.useFakeTimers();
      onTestFinished(() => vi.useRealTimers());
      const pushService = createMockPushService();
      const ui = createExtensionUIBridge(slot, pushService);
      const answer = ui.select('Pick one', ['a', 'b'], { timeout: 5000 });
      expect(pushService.notified[0].expiresAt).toBe(Date.now() + 5000);
      await vi.advanceTimersByTimeAsync(5000);
      await expect(answer).resolves.toBeUndefined();
      expect(pushService.resolveInteraction).toHaveBeenCalledWith('test-session', pushService.notified[0].requestId);
    });

    it('should resolve to false when confirm times out', async () => {
      const ui = createExtensionUIBridge(slot);
      const result = await ui.confirm('Sure?', 'Really?', { timeout: 50 });
      expect(result).toBe(false);
    });

    it('should resolve to undefined when input times out', async () => {
      const ui = createExtensionUIBridge(slot);
      const result = await ui.input('Name?', 'placeholder', { timeout: 50 });
      expect(result).toBeUndefined();
    });

    it('should resolve with value if response arrives before timeout', async () => {
      const ui = createExtensionUIBridge(slot);
      const promise = ui.select('Pick one', ['a', 'b'], { timeout: 5000 });

      const event = sent[0] as ExtensionUiRequestEvent;
      resolveUi(slot, event.requestId, 'fast-response');
      expect(await promise).toBe('fast-response');
    });
  });

  describe('abort signal handling', () => {
    it('should resolve to undefined immediately when signal is already aborted', async () => {
      const controller = new AbortController();
      controller.abort();

      const pushService = createMockPushService();
      const ui = createExtensionUIBridge(slot, pushService);
      const result = await ui.select('Pick one', ['a', 'b'], { signal: controller.signal });
      expect(result).toBeUndefined();
      expect(pushService.notified).toEqual([]);
    });

    it('should resolve to false immediately when confirm signal is already aborted', async () => {
      const controller = new AbortController();
      controller.abort();

      const ui = createExtensionUIBridge(slot);
      const result = await ui.confirm('Sure?', 'Really?', { signal: controller.signal });
      expect(result).toBe(false);
    });

    it('should resolve to undefined when select signal is aborted after call', async () => {
      const controller = new AbortController();

      const pushService = createMockPushService();
      const ui = createExtensionUIBridge(slot, pushService);
      const promise = ui.select('Pick one', ['a', 'b'], { signal: controller.signal });

      controller.abort();
      expect(await promise).toBeUndefined();
      expect(pushService.resolveInteraction).toHaveBeenCalledWith('test-session', pushService.notified[0].requestId);
    });

    it('should resolve to false when confirm signal is aborted after call', async () => {
      const controller = new AbortController();

      const ui = createExtensionUIBridge(slot);
      const promise = ui.confirm('Sure?', 'Really?', { signal: controller.signal });

      controller.abort();
      expect(await promise).toBe(false);
    });

    it('should resolve to undefined when input signal is aborted after call', async () => {
      const controller = new AbortController();

      const ui = createExtensionUIBridge(slot);
      const promise = ui.input('Name?', 'placeholder', { signal: controller.signal });

      controller.abort();
      expect(await promise).toBeUndefined();
    });

    it('should resolve with value if response arrives before abort', async () => {
      const controller = new AbortController();

      const ui = createExtensionUIBridge(slot);
      const promise = ui.select('Pick one', ['a', 'b'], { signal: controller.signal });

      const event = sent[0] as ExtensionUiRequestEvent;
      resolveUi(slot, event.requestId, 'fast-response');
      expect(await promise).toBe('fast-response');
    });
  });

  describe('fire-and-forget methods', () => {
    it('notify() should send event without waiting', () => {
      const ui = createExtensionUIBridge(slot);
      ui.notify('Something happened', 'warning');

      expect(sent).toHaveLength(1);
      const event = sent[0] as ExtensionUiRequestEvent;
      expect(event.type).toBe('extension_ui_request');
      expect(event.method).toBe('notify');
      expect(event.message).toBe('Something happened');
      expect(event.notifyType).toBe('warning');
    });

    it('setStatus() should send event without waiting', () => {
      const ui = createExtensionUIBridge(slot);
      ui.setStatus('my-ext', 'Loading...');

      const event = sent[0] as ExtensionUiRequestEvent;
      expect(event.method).toBe('setStatus');
      expect(event.key).toBe('my-ext');
      expect(event.text).toBe('Loading...');
    });

    it('setWidget() should send event for string array content', () => {
      const ui = createExtensionUIBridge(slot);
      ui.setWidget('my-widget', ['line 1', 'line 2'], { placement: 'belowEditor' });

      const event = sent[0] as ExtensionUiRequestEvent;
      expect(event.method).toBe('setWidget');
      expect(event.key).toBe('my-widget');
      expect(event.lines).toEqual(['line 1', 'line 2']);
      expect(event.placement).toBe('belowEditor');
    });

    it('setWidget() should reject sparse line arrays', () => {
      const ui = createExtensionUIBridge(slot);
      ui.setWidget('my-widget', new Array<string>(1));

      expect(sent).toHaveLength(0);
    });

    it('setWidget() should no-op for function content', () => {
      const ui = createExtensionUIBridge(slot);
      ui.setWidget('my-widget', (() => {}) as any);

      expect(sent).toHaveLength(0);
    });

    it('setWidget() should send event for undefined content (clear)', () => {
      const ui = createExtensionUIBridge(slot);
      ui.setWidget('my-widget', undefined);

      const event = sent[0] as ExtensionUiRequestEvent;
      expect(event.method).toBe('setWidget');
      expect(event.key).toBe('my-widget');
      expect(event.lines).toBeUndefined();
    });

    it('setTitle() should send event without waiting', () => {
      const ui = createExtensionUIBridge(slot);
      ui.setTitle('My Conversation');

      const event = sent[0] as ExtensionUiRequestEvent;
      expect(event.method).toBe('setTitle');
      expect(event.title).toBe('My Conversation');
    });

    it('setEditorText() should send event without waiting', () => {
      const ui = createExtensionUIBridge(slot);
      ui.setEditorText('some text');

      const event = sent[0] as ExtensionUiRequestEvent;
      expect(event.method).toBe('setEditorText');
      expect(event.text).toBe('some text');
    });
  });

  describe('TUI-only methods', () => {
    it('lets extensions fall back from custom terminal UI to a browser question', async () => {
      const ui = createExtensionUIBridge(slot);
      const terminalAnswer = await ui.custom<string | undefined>(() => {
        throw new Error('The browser bridge must not mount a terminal component');
      });
      expect(terminalAnswer).toBeUndefined();

      const options: ExtensionUIDialogOptions & QuestionSelectOptions = { collectVotes: true, allowCustomAnswer: true };
      const answer = ui.select('Which route?', ['North', 'South'], options);
      const request = sent.find((event) => event.type === 'extension_ui_request');
      if (request?.method !== 'select') {
        throw new Error('Expected a browser select request');
      }
      expect(request.question).toEqual({ voteCount: 0 });
      respondToSlotUi(slot, { type: 'extension_ui_response', requestId: request.requestId, vote: { optionIndex: 1 } }, 'test-client', 'Alice');
      await expect(answer).resolves.toBe('South');
    });

    it('onTerminalInput() should return an unsubscribe function', () => {
      const ui = createExtensionUIBridge(slot);
      const unsub = ui.onTerminalInput(() => undefined);
      expect(typeof unsub).toBe('function');
      unsub(); // should not throw
    });

    it('getEditorText() should return empty string', () => {
      const ui = createExtensionUIBridge(slot);
      expect(ui.getEditorText()).toBe('');
    });

    it('getAllThemes() should return empty array', () => {
      const ui = createExtensionUIBridge(slot);
      expect(ui.getAllThemes()).toEqual([]);
    });

    it('getTheme() should return undefined', () => {
      const ui = createExtensionUIBridge(slot);
      expect(ui.getTheme('anything')).toBeUndefined();
    });

    it('setTheme() should return failure', () => {
      const ui = createExtensionUIBridge(slot);
      const result = ui.setTheme('dark');
      expect(result).toEqual({ success: false, error: 'UI not available' });
    });

    it('getToolsExpanded() should return false', () => {
      const ui = createExtensionUIBridge(slot);
      expect(ui.getToolsExpanded()).toBe(false);
    });

    it('no-op methods should not throw', () => {
      const ui = createExtensionUIBridge(slot);
      expect(() => ui.setWorkingMessage('test')).not.toThrow();
      expect(() => ui.setFooter(undefined)).not.toThrow();
      expect(() => ui.setHeader(undefined)).not.toThrow();
      expect(() => ui.setEditorComponent(undefined)).not.toThrow();
      expect(() => ui.pasteToEditor('test')).not.toThrow();
      expect(() => ui.setToolsExpanded(true)).not.toThrow();
    });
  });

  describe('push notifications for interactions', () => {
    it('select() triggers push notification with correct payload', async () => {
      const pushService = createMockPushService();
      const ui = createExtensionUIBridge(slot, pushService);
      const promise = ui.select('Pick one', ['a', 'b']);

      expect(pushService.notified).toHaveLength(1);
      expect(pushService.notified[0].reason).toBe('interaction');
      expect(pushService.notified[0].interaction).toEqual({
        method: 'select',
        title: 'Pick one',
        options: ['a', 'b'],
        message: undefined,
      });
      expect(pushService.notified[0].conversationId).toBe('test-session');
      expect(pushService.notified[0].workspacePath).toBe('/test');
      expect(pushService.notified[0].workspaceName).toBe('test');

      const event = sent[0] as ExtensionUiRequestEvent;
      expect(pushService.notified[0].requestId).toBe(event.requestId);
      expect(pushService.resolveInteraction).not.toHaveBeenCalled();
      resolveUi(slot, event.requestId, 'a');
      await promise;
      expect(pushService.resolveInteraction).toHaveBeenCalledWith('test-session', event.requestId);
    });

    it('confirm() triggers push notification', async () => {
      const pushService = createMockPushService();
      const ui = createExtensionUIBridge(slot, pushService);
      const promise = ui.confirm('Sure?', 'This is dangerous');

      expect(pushService.notified).toHaveLength(1);
      expect(pushService.notified[0].interaction).toEqual({
        method: 'confirm',
        title: 'Sure?',
        options: undefined,
        message: 'This is dangerous',
      });

      const event = sent[0] as ExtensionUiRequestEvent;
      resolveUi(slot, event.requestId, true);
      await promise;
    });

    it('input() triggers push notification', async () => {
      const pushService = createMockPushService();
      const ui = createExtensionUIBridge(slot, pushService);
      const promise = ui.input('Enter name');

      expect(pushService.notified).toHaveLength(1);
      expect(pushService.notified[0].interaction).toEqual({
        method: 'input',
        title: 'Enter name',
        options: undefined,
        message: undefined,
      });

      const event = sent[0] as ExtensionUiRequestEvent;
      resolveUi(slot, event.requestId, 'typed');
      await promise;
    });

    it('editor() triggers push notification', async () => {
      const pushService = createMockPushService();
      const ui = createExtensionUIBridge(slot, pushService);
      const promise = ui.editor('Edit text');

      expect(pushService.notified).toHaveLength(1);
      expect(pushService.notified[0].interaction).toEqual({
        method: 'editor',
        title: 'Edit text',
        options: undefined,
        message: undefined,
      });

      const event = sent[0] as ExtensionUiRequestEvent;
      resolveUi(slot, event.requestId, 'edited');
      await promise;
    });

    it('does not send push notification when pushNotificationService is undefined', async () => {
      const ui = createExtensionUIBridge(slot);
      const promise = ui.select('Pick one', ['a', 'b']);

      // No error should occur — just no push sent
      const event = sent[0] as ExtensionUiRequestEvent;
      resolveUi(slot, event.requestId, 'a');
      await promise;
    });
  });

  describe('disconnected state', () => {
    it('should not throw when there are no observers (disconnected)', () => {
      slot.observers.clear();
      const ui = createExtensionUIBridge(slot);

      // Fire-and-forget should silently no-op
      expect(() => ui.notify('test')).not.toThrow();
      expect(sent).toHaveLength(0);
    });

    it('should create pending promise even when disconnected (for replay on reconnect)', async () => {
      slot.observers.clear();
      const ui = createExtensionUIBridge(slot);

      const promise = ui.select('Pick one', ['a', 'b']);

      // Event not sent (connection is null), but pending promise exists for replay
      expect(sent).toHaveLength(0);
      expect(slot.conversationState.pendingUiResponses.size).toBe(1);

      // Resolve it (simulating reconnect + replay + user response)
      const [requestId] = [...slot.conversationState.pendingUiResponses.keys()];
      const pending = slot.conversationState.pendingUiResponses.get(requestId)!;
      pending.resolve('a');
      slot.conversationState.pendingUiResponses.delete(requestId);

      expect(await promise).toBe('a');
    });

    it('stores request event metadata for replay', () => {
      slot.observers.clear();
      const ui = createExtensionUIBridge(slot);

      void ui.select('Pick one', ['a', 'b']);

      const [, entry] = [...slot.conversationState.pendingUiResponses.entries()][0];
      expect(entry.event).toBeDefined();
      expect((entry.event as any).method).toBe('select');
      expect((entry.event as any).title).toBe('Pick one');
    });
  });

  // While a voice call owns the conversation, dialogs reject with
  // `ui_bridge_disabled_in_voice_mode`; fire-and-forget methods remain unaffected.
  describe('voice-mode gating', () => {
    it('rejects select() with ui_bridge_disabled_in_voice_mode when a voice call owns the session', async () => {
      const ui = createExtensionUIBridge(slot, undefined, { isVoiceModeActive: () => true });
      await expect(ui.select('Pick', ['a', 'b'])).rejects.toThrow('ui_bridge_disabled_in_voice_mode');
      expect(sent).toHaveLength(0);
    });

    it('rejects confirm() with ui_bridge_disabled_in_voice_mode in voice mode', async () => {
      const ui = createExtensionUIBridge(slot, undefined, { isVoiceModeActive: () => true });
      await expect(ui.confirm('?', 'sure?')).rejects.toThrow('ui_bridge_disabled_in_voice_mode');
    });

    it('rejects input() and editor() with ui_bridge_disabled_in_voice_mode in voice mode', async () => {
      const ui = createExtensionUIBridge(slot, undefined, { isVoiceModeActive: () => true });
      await expect(ui.input('Name?')).rejects.toThrow('ui_bridge_disabled_in_voice_mode');
      await expect(ui.editor('Compose')).rejects.toThrow('ui_bridge_disabled_in_voice_mode');
    });

    it('allows dialog methods when isVoiceModeActive returns false', async () => {
      const ui = createExtensionUIBridge(slot, undefined, { isVoiceModeActive: () => false });
      const p = ui.select('Pick', ['a']);
      expect(sent).toHaveLength(1);
      const event = sent[0] as ExtensionUiRequestEvent;
      resolveUi(slot, event.requestId, 'a');
      expect(await p).toBe('a');
    });

    it('toggling voice-mode between calls re-enables dialogs on the same bridge', async () => {
      let active = true;
      const ui = createExtensionUIBridge(slot, undefined, { isVoiceModeActive: () => active });
      await expect(ui.select('Pick', ['a'])).rejects.toThrow('ui_bridge_disabled_in_voice_mode');

      active = false;
      const p = ui.select('Pick', ['a']);
      expect(sent).toHaveLength(1);
      const event = sent[0] as ExtensionUiRequestEvent;
      resolveUi(slot, event.requestId, 'a');
      expect(await p).toBe('a');
    });
  });
});
