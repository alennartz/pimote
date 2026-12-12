import type { QuestionOutcome, QuestionSelectOptions } from '@pimote/sdk';
import type { ExtensionUIContext, ExtensionUIDialogOptions, ExtensionWidgetOptions } from '@earendil-works/pi-coding-agent';
import type { ExtensionUiRequestEvent, ExtensionUiResponseValue, PimoteEvent } from '../../shared/dist/index.js';
import { UI_BRIDGE_DISABLED_IN_VOICE_MODE } from '../../shared/dist/index.js';
import type { ManagedSlot } from './session-manager.js';
import { dismissSlotUi, sendSlotEvent, waitForSlotUiResponse } from './session-slot.js';
import type { PendingQuestionOptions } from './session-slot.js';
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
  /** Returns true while a voice call owns this session. Dialog methods then
   *  reject with `ui_bridge_disabled_in_voice_mode`, fire-and-forget methods
   *  become no-ops. Omit for non-voice tests / callers. */
  isVoiceModeActive?: () => boolean;
}

function voiceDisabledError(): Error {
  return new Error(UI_BRIDGE_DISABLED_IN_VOICE_MODE);
}

/**
 * Creates an ExtensionUIContext implementation that bridges pi extension UI calls
 * to WebSocket messages sent to the remote client.
 *
 * Dialog methods (select, confirm, input, editor) send a request event and wait
 * for the client to respond. Fire-and-forget methods (notify, setStatus, etc.)
 * send an event without waiting. TUI-only methods are no-ops.
 *
 * The bridge references the ManagedSlot directly — no closures over transient
 * handler instances. When the handler changes (reconnect), the slot's connection
 * is updated and the bridge automatically routes to the new connection.
 * Pending UI promises survive reconnects and are replayed to the new client.
 */
export function createExtensionUIBridge(slot: ManagedSlot, pushNotificationService?: PushNotificationService, options?: ExtensionUIBridgeOptions): ExtensionUIContext {
  const isVoice = () => options?.isVoiceModeActive?.() ?? false;
  function notifyInteraction(method: string, fields: { title: string; options?: Array<string>; message?: string }): void {
    if (!pushNotificationService) {
      return;
    }
    const workspaceName = slot.workspacePath.split('/').pop() ?? 'Unknown';
    pushNotificationService
      .notify({
        workspaceName,
        workspacePath: slot.workspacePath,
        sessionId: slot.sessionState.id,
        sessionName: slot.session?.sessionName,
        reason: 'interaction',
        interaction: {
          method,
          title: fields.title,
          options: fields.options,
          message: fields.message,
        },
      })
      .catch((error: unknown) => console.warn('[ExtensionUIBridge] Push notification error:', error instanceof Error ? error.message : error));
  }

  function sendRequest(requestId: string, fields: ExtensionUiRequestFields): PimoteEvent {
    const event: ExtensionUiRequestEvent = {
      type: 'extension_ui_request',
      sessionId: slot.sessionState.id,
      requestId,
      ...fields,
    };
    sendSlotEvent(slot, event);
    return event;
  }

  function typedUiResponse<T extends ExtensionUiResponseValue>(
    requestId: string,
    requestEvent: PimoteEvent,
    accepts: (value: ExtensionUiResponseValue) => value is T,
    questionOptions?: PendingQuestionOptions,
  ): Promise<T> {
    return waitForSlotUiResponse(slot, requestId, requestEvent, questionOptions).then((value) => {
      if (!accepts(value)) {
        throw new Error(`Invalid response for extension UI request ${requestId}`);
      }
      return value;
    });
  }

  async function dialogWithTimeout<T extends ExtensionUiResponseValue>(
    requestId: string,
    requestEvent: PimoteEvent,
    opts: ExtensionUIDialogOptions | undefined,
    fallback: T,
    accepts: (value: ExtensionUiResponseValue) => value is T,
    questionOptions?: PendingQuestionOptions,
  ): Promise<T> {
    const responsePromise = typedUiResponse(requestId, requestEvent, accepts, questionOptions);

    const racers: Array<Promise<T>> = [responsePromise];

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    let abortListener: (() => void) | undefined;
    const signal = opts?.signal;

    if (opts?.timeout) {
      racers.push(
        new Promise<T>((resolve) => {
          timeoutHandle = setTimeout(() => resolve(fallback), opts.timeout);
        }),
      );
    }

    if (signal) {
      if (signal.aborted) {
        dismissSlotUi(slot, requestId, fallback);
        return fallback;
      }
      racers.push(
        new Promise<T>((resolve) => {
          abortListener = () => resolve(fallback);
          signal.addEventListener('abort', abortListener, { once: true });
        }),
      );
    }

    if (racers.length === 1) {
      return responsePromise;
    }

    try {
      const result = await Promise.race(racers);

      dismissSlotUi(slot, requestId, result);

      return result;
    } finally {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
      }
      if (signal && abortListener) {
        signal.removeEventListener('abort', abortListener);
      }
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
      notifyInteraction('select', { title, options });
      const settled: SettledQuestion = {};
      const value = await dialogWithTimeout<string | undefined>(
        requestId,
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
      notifyInteraction('confirm', { title, message });
      return dialogWithTimeout<boolean>(requestId, event, opts, false, (value): value is boolean => typeof value === 'boolean');
    },

    async input(title: string, placeholder?: string, opts?: ExtensionUIDialogOptions): Promise<string | undefined> {
      if (isVoice()) {
        throw voiceDisabledError();
      }
      const requestId = crypto.randomUUID();
      const event = sendRequest(requestId, { method: 'input', title, placeholder });
      notifyInteraction('input', { title });
      return dialogWithTimeout<string | undefined>(requestId, event, opts, undefined, (value): value is string | undefined => value === undefined || typeof value === 'string');
    },

    async editor(title: string, prefill?: string): Promise<string | undefined> {
      if (isVoice()) {
        throw voiceDisabledError();
      }
      const requestId = crypto.randomUUID();
      const event = sendRequest(requestId, { method: 'editor', title, prefill });
      notifyInteraction('editor', { title });
      return typedUiResponse(requestId, event, (value): value is string | undefined => value === undefined || typeof value === 'string');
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

    custom() {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The remote bridge resolves unsupported calls with undefined.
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
      // oxlint-disable-next-line typescript/no-non-null-assertion -- The bridge does not provide the theme Pi requires.
      return null!;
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
