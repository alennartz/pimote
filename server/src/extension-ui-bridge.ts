import { initTheme } from '@earendil-works/pi-coding-agent';
import type { QuestionOutcome, QuestionSelectOptions } from '@pimote/sdk';
import type { ExtensionUIContext, ExtensionUIDialogOptions, ExtensionWidgetOptions } from '@earendil-works/pi-coding-agent';
import type { ExtensionUiRequestEvent, ExtensionUiResponseValue } from '../../shared/dist/index.js';
import { UI_BRIDGE_DISABLED_IN_VOICE_MODE } from '../../shared/dist/index.js';
import type { ManagedSlot } from './conversation-manager.js';
import { dismissSlotUi, sendSlotEvent, waitForSlotUiResponse } from './conversation-slot.js';
import type { PendingQuestionOptions } from './conversation-slot.js';
import type { PushNotificationService } from './push-notification.js';

type SelectDialogOptions = ExtensionUIDialogOptions & Omit<Partial<QuestionSelectOptions>, 'collectVotes'> & { collectVotes?: boolean };

interface SettledQuestion {
  outcome?: QuestionOutcome;
}

type ExtensionUiRequestFields =
  | ({ method: 'select'; title: Parameters<ExtensionUIContext['select']>[0]; options: Parameters<ExtensionUIContext['select']>[1] } & Pick<
      ExtensionUiRequestEvent,
      'allowCustomAnswer' | 'question'
    >)
  | { method: 'confirm'; title: Parameters<ExtensionUIContext['confirm']>[0]; message: Parameters<ExtensionUIContext['confirm']>[1] }
  | { method: 'input'; title: Parameters<ExtensionUIContext['input']>[0]; placeholder: Parameters<ExtensionUIContext['input']>[1] }
  | { method: 'editor'; title: Parameters<ExtensionUIContext['editor']>[0]; prefill: Parameters<ExtensionUIContext['editor']>[1] }
  | { method: 'notify'; message: Parameters<ExtensionUIContext['notify']>[0]; notifyType: Parameters<ExtensionUIContext['notify']>[1] }
  | { method: 'setStatus'; key: Parameters<ExtensionUIContext['setStatus']>[0]; text: Parameters<ExtensionUIContext['setStatus']>[1] }
  | {
      method: 'setWidget';
      key: Parameters<ExtensionUIContext['setWidget']>[0];
      lines: Array<string> | undefined;
      placement: ExtensionWidgetOptions['placement'] | undefined;
    }
  | { method: 'setTitle'; title: Parameters<ExtensionUIContext['setTitle']>[0] }
  | { method: 'setEditorText'; text: Parameters<ExtensionUIContext['setEditorText']>[0] };

function isStringArray(value: unknown): value is Array<string> {
  if (!Array.isArray(value)) {
    return false;
  }
  for (const line of value) {
    if (typeof line !== 'string') {
      return false;
    }
  }
  return true;
}

export interface ExtensionUIBridgeOptions {
  /** Returns true while a voice call owns this conversation. Dialog methods then
   *  reject with `ui_bridge_disabled_in_voice_mode`, fire-and-forget methods
   *  become no-ops. Omit for non-voice tests / callers. */
  isVoiceModeActive?: () => boolean;
}

function voiceDisabledError(): Error {
  return new Error(UI_BRIDGE_DISABLED_IN_VOICE_MODE);
}

let piThemeInitialized = false;

/**
 * Creates an ExtensionUIContext implementation that bridges pi extension UI calls
 * to WebSocket messages sent to the remote client.
 *
 * Dialog methods (select, confirm, input, editor) send a request event and wait
 * for the client to respond. Fire-and-forget methods (notify, setStatus, etc.)
 * send an event without waiting. TUI-only setters are no-ops; custom
 * components are unsupported.
 *
 * The bridge references the ManagedSlot directly — no closures over transient
 * handler instances. When the handler changes (reconnect), the slot's connection
 * is updated and the bridge automatically routes to the new connection.
 * Pending UI promises survive reconnects and are replayed to the new client.
 */
export function createExtensionUIBridge(slot: ManagedSlot, pushNotificationService?: PushNotificationService, options?: ExtensionUIBridgeOptions): ExtensionUIContext {
  const isVoice = () => options?.isVoiceModeActive?.() ?? false;
  function notifyInteraction(event: ExtensionUiRequestEvent, fields: { title: string; options?: Array<string>; message?: string }, opts?: ExtensionUIDialogOptions): void {
    if (!pushNotificationService || opts?.signal?.aborted) {
      return;
    }
    const workspaceName = slot.workspacePath.split('/').pop() ?? 'Unknown';
    pushNotificationService
      .notify({
        workspaceName,
        workspacePath: slot.workspacePath,
        conversationId: event.conversationId,
        requestId: event.requestId,
        conversationName: slot.session?.sessionName,
        reason: 'interaction',
        ...(opts?.timeout && { expiresAt: Date.now() + opts.timeout }),
        interaction: {
          method: event.method,
          title: fields.title,
          options: fields.options,
          message: fields.message,
        },
      })
      .catch((error: unknown) => console.warn('[ExtensionUIBridge] Push notification error:', error instanceof Error ? error.message : error));
  }

  function sendRequest(requestId: string, fields: ExtensionUiRequestFields): ExtensionUiRequestEvent {
    const event: ExtensionUiRequestEvent = {
      type: 'extension_ui_request',
      conversationId: slot.conversationState.id,
      requestId,
      ...fields,
    };
    sendSlotEvent(slot, event);
    return event;
  }

  function typedUiResponse<T extends ExtensionUiResponseValue>(
    requestEvent: ExtensionUiRequestEvent,
    accepts: (value: ExtensionUiResponseValue) => value is T,
    questionOptions?: PendingQuestionOptions,
  ): Promise<T> {
    const { conversationId, requestId } = requestEvent;
    return waitForSlotUiResponse(slot, requestId, requestEvent, questionOptions).then((value) => {
      pushNotificationService?.resolveInteraction?.(conversationId, requestId);
      if (!accepts(value)) {
        throw new Error(`Invalid response for extension UI request ${requestId}`);
      }
      return value;
    });
  }

  async function dialogWithTimeout<T extends ExtensionUiResponseValue>(
    requestEvent: ExtensionUiRequestEvent,
    opts: ExtensionUIDialogOptions | undefined,
    fallback: T,
    accepts: (value: ExtensionUiResponseValue) => value is T,
    questionOptions?: PendingQuestionOptions,
  ): Promise<T> {
    const responsePromise = typedUiResponse(requestEvent, accepts, questionOptions);

    const dismiss = () => dismissSlotUi(slot, requestEvent.requestId, fallback);
    const signal = opts?.signal;
    if (signal?.aborted) {
      dismiss();
      return responsePromise;
    }
    const timer = opts?.timeout ? setTimeout(dismiss, opts.timeout) : undefined;
    signal?.addEventListener('abort', dismiss, { once: true });
    try {
      return await responsePromise;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', dismiss);
    }
  }

  const ui: ExtensionUIContext = {
    async select(title: string, options: Array<string>, opts?: SelectDialogOptions): Promise<string | undefined> {
      if (isVoice()) {
        throw voiceDisabledError();
      }
      const requestId = crypto.randomUUID();
      const collectVotes = opts?.collectVotes === true;
      const event = sendRequest(requestId, {
        method: 'select',
        title,
        options,
        ...(opts?.allowCustomAnswer === true && { allowCustomAnswer: true }),
        ...(collectVotes && { question: { voteCount: 0 } }),
      });
      notifyInteraction(event, { title, options }, opts);
      const settled: SettledQuestion = {};
      const value = await dialogWithTimeout<string | undefined>(
        event,
        opts,
        undefined,
        (value): value is string | undefined => value === undefined || typeof value === 'string',
        collectVotes ? { choices: options, captureOutcome: (outcome) => (settled.outcome = outcome) } : undefined,
      );
      const outcome = value === undefined ? ({ kind: 'cancelled' } as const) : settled.outcome;
      if (collectVotes && outcome) {
        opts?.onQuestionResult?.(outcome);
      }
      return value;
    },

    async confirm(title: string, message: string, opts?: ExtensionUIDialogOptions): Promise<boolean> {
      if (isVoice()) {
        throw voiceDisabledError();
      }
      const requestId = crypto.randomUUID();
      const event = sendRequest(requestId, { method: 'confirm', title, message });
      notifyInteraction(event, { title, message }, opts);
      return dialogWithTimeout<boolean>(event, opts, false, (value): value is boolean => typeof value === 'boolean');
    },

    async input(title: string, placeholder?: string, opts?: ExtensionUIDialogOptions): Promise<string | undefined> {
      if (isVoice()) {
        throw voiceDisabledError();
      }
      const requestId = crypto.randomUUID();
      const event = sendRequest(requestId, { method: 'input', title, placeholder });
      notifyInteraction(event, { title }, opts);
      return dialogWithTimeout<string | undefined>(event, opts, undefined, (value): value is string | undefined => value === undefined || typeof value === 'string');
    },

    async editor(title: string, prefill?: string): Promise<string | undefined> {
      if (isVoice()) {
        throw voiceDisabledError();
      }
      const requestId = crypto.randomUUID();
      const event = sendRequest(requestId, { method: 'editor', title, prefill });
      notifyInteraction(event, { title });
      return typedUiResponse(event, (value): value is string | undefined => value === undefined || typeof value === 'string');
    },

    notify(message: string, type?: 'info' | 'warning' | 'error'): void {
      const requestId = crypto.randomUUID();
      sendRequest(requestId, { method: 'notify', message, notifyType: type });
    },

    setStatus(key: string, text: string | undefined): void {
      const requestId = crypto.randomUUID();
      sendRequest(requestId, { method: 'setStatus', key, text });
    },

    setWidget(key: string, content: unknown, options?: ExtensionWidgetOptions): void {
      if (isStringArray(content) || content === undefined) {
        const requestId = crypto.randomUUID();
        sendRequest(requestId, {
          method: 'setWidget',
          key,
          lines: content,
          placement: options?.placement,
        });
      }
    },

    setTitle(title: string): void {
      const requestId = crypto.randomUUID();
      sendRequest(requestId, { method: 'setTitle', title });
    },

    setEditorText(text: string): void {
      const requestId = crypto.randomUUID();
      sendRequest(requestId, { method: 'setEditorText', text });
    },

    // Match Pi's RPC behavior: ask_user treats undefined as the signal to open
    // a browser dialog via select(). Throwing here fails the question instead.
    custom() {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Pi's Promise<T> signature omits the RPC fallback value.
      return Promise.resolve(undefined as never);
    },

    setWorkingMessage(): void {},

    setWorkingVisible(): void {},

    setWorkingIndicator(): void {},

    setHiddenThinkingLabel(): void {},

    addAutocompleteProvider(): void {},

    getEditorComponent(): undefined {
      return undefined;
    },

    setFooter(): void {},

    setHeader(): void {},

    setEditorComponent(): void {},

    onTerminalInput(): () => void {
      return () => {};
    },

    getEditorText(): string {
      return '';
    },

    pasteToEditor(): void {},

    get theme() {
      if (!piThemeInitialized) {
        initTheme();
        piThemeInitialized = true;
      }
      return slot.session.extensionRunner.getUIContext().theme;
    },

    getAllThemes(): Array<{ name: string; path: string | undefined }> {
      return [];
    },

    getTheme() {
      return undefined;
    },

    setTheme() {
      return { success: false, error: 'UI not available' };
    },

    getToolsExpanded(): boolean {
      return false;
    },

    setToolsExpanded(): void {},
  };

  return ui;
}
