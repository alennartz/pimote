// Voice orchestrator — owns per-call bind dispatch.
//
// Speechmux is treated as an externally managed service (systemd, container,
// remote host, etc.). This orchestrator is only constructed when voice config
// is present (`voice.speechmuxSignalUrl` + `voice.speechmuxLlmWsUrl`); when
// it is absent, the server skips voice wiring entirely.

import type { EventBusController } from '@earendil-works/pi-coding-agent';
import type { CallBindErrorCode, CallBindResponse, CallEndReason } from '../../shared/dist/index.js';
import type { VoiceInterpreters } from './voice/interpreter.js';
import type { PimoteConfig } from './config.js';
import type { ManagedSlot, PimoteConversationManager } from './conversation-manager.js';
import { isVoiceDeactivateMessage } from './voice/state-machine.js';
import type { VoiceActivateMessage, VoiceDeactivateMessage } from './voice/state-machine.js';

export type CallBindResultData = Omit<CallBindResponse, 'type' | 'id'>;

/** Typed error carrying the discriminable reason code used in PimoteResponse.error. */
export class CallBindError extends Error {
  constructor(
    public readonly code: CallBindErrorCode,
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'CallBindError';
  }
}

export interface BindCallArgs {
  conversationId: string;
  clientId: string;
  username?: string;
  force: boolean;
  car?: boolean;
  bindId?: string;
}

export interface EndCallArgs {
  conversationId: string;
  reason: CallEndReason;
  ifBound?: { clientId: string; bindId: string };
}

/**
 * Seam the orchestrator uses to talk to conversation-scoped EventBuses. In
 * production this resolves to the slot's eventBusRef; tests inject a fake.
 */
export interface VoiceConversationBusResolver {
  getSlot(conversationId: string): ManagedSlot | null;
  getEventBus(conversationId: string): EventBusController | null;
}

export interface VoiceOrchestratorOptions {
  config: PimoteConfig;
  /** Live configuration supplier for per-call URL reads on hot-reload. */
  configSupplier?: () => PimoteConfig;
  conversationManager: PimoteConversationManager;
  busResolver: VoiceConversationBusResolver;
  interpreters?: Pick<VoiceInterpreters, 'open' | 'has' | 'bus' | 'abort' | 'shutdown'>;
  /**
   * Notify the owning client that a call ended without the client (or the
   * server's own `call_end`) initiating it — i.e. the voice extension
   * self-deactivated after a voice hangup or speechmux failure. Lets the
   * client tear its VoiceCallStore down instead of waiting for WebRTC to die.
   */
  notifyCallEnded?: (conversationId: string) => void;
  /** Route a call-ended event to one holder without closing its conversation. */
  notifyClientCallEnded?: (clientId: string, event: { type: 'call_ended'; conversationId: string; reason: CallEndReason }) => void;
}

export class VoiceOrchestrator {
  /** Active call holder per conversation. */
  readonly callHolder = new Map<string, string>();
  /** Active conversations, with the originating bind id for guarded call release. */
  private readonly activeCalls = new Map<string, string | undefined>();
  /** Per-conversation unsubscribe fns for extension-initiated deactivations. */
  private readonly deactivateUnsubs = new Map<string, () => void>();

  constructor(private readonly opts: VoiceOrchestratorOptions) {}

  get interpreters() {
    return this.opts.interpreters;
  }

  /** Drop all active-call bookkeeping. Idempotent. Called on server shutdown. */
  async stop(): Promise<void> {
    for (const conversationId of this.activeCalls.keys()) {
      if (this.interpreters?.has(conversationId)) {
        await this.endCall({ conversationId, reason: 'server_ended' });
      }
    }
    await this.interpreters?.shutdown();
    for (const unsub of this.deactivateUnsubs.values()) {
      try {
        unsub();
      } catch {
        /* ignore */
      }
    }
    this.deactivateUnsubs.clear();
    this.activeCalls.clear();
    this.callHolder.clear();
  }

  /**
   * Handle a `pimote:voice:deactivate` the voice extension emitted on its own
   * (voice hangup or speechmux failure). Our own `endCall` removes the
   * conversation from `activeCalls` *before* emitting deactivate, so the
   * `activeCalls.has` guard distinguishes an extension-initiated deactivate
   * from our own — preventing a feedback loop and a duplicate `call_ended`.
   */
  private handleExtensionDeactivated(conversationId: string, reason: 'error' | 'user_hangup'): void {
    if (!this.activeCalls.has(conversationId)) {
      return;
    }
    const holder = this.callHolder.get(conversationId);
    this.activeCalls.delete(conversationId);
    this.deactivateUnsubs.get(conversationId)?.();
    this.deactivateUnsubs.delete(conversationId);
    this.callHolder.delete(conversationId);
    if (holder) {
      this.opts.notifyClientCallEnded?.(holder, { type: 'call_ended', conversationId, reason });
    }
    this.opts.notifyCallEnded?.(conversationId);
  }

  /** Called by ws-handler for CallBindCommand. */
  async bindCall(args: BindCallArgs): Promise<CallBindResultData> {
    const privateCall = this.interpreters?.has(args.conversationId);
    const interpreterBus = privateCall ? this.interpreters?.bus(args.conversationId, args.username ?? 'default') : undefined;
    if (privateCall ? !interpreterBus : !this.opts.busResolver.getSlot(args.conversationId)) {
      throw new CallBindError('call_bind_failed_conversation_not_found', `No conversation ${args.conversationId}`);
    }

    const active = this.activeCalls.has(args.conversationId);
    if (active && !args.force) {
      throw new CallBindError('call_bind_failed_owned', 'Conversation already bound to a voice call');
    }

    // Re-read URLs per call so hot-reloaded voice config applies to new calls
    // without disrupting calls already in progress.
    const liveConfig = this.opts.configSupplier?.() ?? this.opts.config;
    const signalUrl = liveConfig.voice?.speechmuxSignalUrl;
    const llmWsUrl = liveConfig.voice?.speechmuxLlmWsUrl;
    if (!signalUrl || !llmWsUrl) {
      throw new CallBindError('call_bind_failed_internal', 'voice_disabled: speechmux signal URL / llm WS URL not configured');
    }

    const bus = interpreterBus ?? this.opts.busResolver.getEventBus(args.conversationId);
    if (!bus) {
      throw new CallBindError('call_bind_failed_internal', 'Conversation has no EventBus');
    }

    if (active && args.force) {
      const oldHolder = this.callHolder.get(args.conversationId);
      await this.endCall({ conversationId: args.conversationId, reason: 'displaced' });
      if (oldHolder && oldHolder !== args.clientId) {
        this.opts.notifyClientCallEnded?.(oldHolder, { type: 'call_ended', conversationId: args.conversationId, reason: 'displaced' });
      }
    }

    // Subscribe to extension-initiated deactivate BEFORE activating so a
    // self-deactivate during or after activation is never missed.
    const car = args.car === true;
    this.deactivateUnsubs.get(args.conversationId)?.();
    this.deactivateUnsubs.set(
      args.conversationId,
      bus.on('pimote:voice:deactivate', (message) => {
        const hangup = car && isVoiceDeactivateMessage(message) && message.conversationId === args.conversationId && message.reason === 'user_hangup';
        this.handleExtensionDeactivated(args.conversationId, hangup ? 'user_hangup' : 'error');
      }),
    );
    this.activeCalls.set(args.conversationId, args.bindId);
    this.callHolder.set(args.conversationId, args.clientId);

    const activate: VoiceActivateMessage = {
      type: 'pimote:voice:activate',
      conversationId: args.conversationId,
      speechmuxWsUrl: llmWsUrl,
      username: args.username ?? 'default',
    };
    if (car) {
      activate.car = true;
    }
    bus.emit(activate.type, activate);

    return {
      conversationId: args.conversationId,
      webrtcSignalUrl: signalUrl,
    };
  }

  /** Called by ws-handler for CallEndCommand, or internally on displacement/error. Idempotent. */
  async endCall(args: EndCallArgs): Promise<void> {
    if (args.ifBound && (this.callHolder.get(args.conversationId) !== args.ifBound.clientId || this.activeCalls.get(args.conversationId) !== args.ifBound.bindId)) {
      return;
    }
    this.callHolder.delete(args.conversationId);
    if (!this.activeCalls.has(args.conversationId)) {
      return;
    }
    this.activeCalls.delete(args.conversationId);

    // Drop our deactivate subscription before emitting so our own emit can't
    // loop back into handleExtensionDeactivated.
    this.deactivateUnsubs.get(args.conversationId)?.();
    this.deactivateUnsubs.delete(args.conversationId);

    const bus = this.interpreters?.bus(args.conversationId) ?? this.opts.busResolver.getEventBus(args.conversationId);
    if (bus) {
      const deactivate: VoiceDeactivateMessage = { type: 'pimote:voice:deactivate', conversationId: args.conversationId };
      bus.emit(deactivate.type, deactivate);
    }
  }

  /** True if the given conversation currently has an active voice call bound. */
  isCallActive(conversationId: string): boolean {
    return this.activeCalls.has(conversationId);
  }
}
