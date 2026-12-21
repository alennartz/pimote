// Voice orchestrator — owns per-call bind dispatch.
// See docs/plans/voice-mode.md → "Voice orchestrator".
//
// Speechmux is treated as an externally managed service (systemd, container,
// remote host, etc.). This orchestrator is only constructed when voice config
// is present (`voice.speechmuxSignalUrl` + `voice.speechmuxLlmWsUrl`); when
// it is absent, the server skips voice wiring entirely.

import type { EventBusController } from '@earendil-works/pi-coding-agent';
import type { CallBindErrorCode, CallBindResponse, CallEndReason } from '../../shared/dist/index.js';
import type { VoiceInterpreters } from './voice/interpreter.js';
import type { PimoteConfig } from './config.js';
import type { ManagedSlot, PimoteSessionManager } from './session-manager.js';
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
  sessionId: string;
  clientId: string;
  username?: string;
  force: boolean;
  car?: boolean;
  bindId?: string;
}

export interface EndCallArgs {
  sessionId: string;
  reason: CallEndReason;
  ifBound?: { clientId: string; bindId: string };
}

/**
 * Seam the orchestrator uses to talk to session-scoped EventBuses. In
 * production this resolves to the slot's eventBusRef; tests inject a fake.
 */
export interface VoiceSessionBusResolver {
  getSlot(sessionId: string): ManagedSlot | null;
  getEventBus(sessionId: string): EventBusController | null;
}

export interface VoiceOrchestratorOptions {
  config: PimoteConfig;
  /** Live configuration supplier for per-call URL reads on hot-reload. */
  configSupplier?: () => PimoteConfig;
  sessionManager: PimoteSessionManager;
  busResolver: VoiceSessionBusResolver;
  interpreters?: Pick<VoiceInterpreters, 'open' | 'has' | 'bus' | 'abort' | 'shutdown'>;
  /**
   * Notify the owning client that a call ended without the client (or the
   * server's own `call_end`) initiating it — i.e. the voice extension
   * self-deactivated after a voice hangup or speechmux failure. Lets the
   * client tear its VoiceCallStore down instead of waiting for WebRTC to die.
   */
  notifyCallEnded?: (sessionId: string) => void;
  /** Route a call-ended event to one holder without closing its session. */
  notifyClientCallEnded?: (clientId: string, event: { type: 'call_ended'; sessionId: string; reason: CallEndReason }) => void;
}

export class VoiceOrchestrator {
  /** Active call holder per session. */
  readonly callHolder = new Map<string, string>();
  /** Active sessions, with the originating bind id for guarded car call release. */
  private readonly activeCalls = new Map<string, string | undefined>();
  /** Per-session unsubscribe fns for extension-initiated deactivations. */
  private readonly deactivateUnsubs = new Map<string, () => void>();

  constructor(private readonly opts: VoiceOrchestratorOptions) {}

  get interpreters() {
    return this.opts.interpreters;
  }

  /** Drop all active-call bookkeeping. Idempotent. Called on server shutdown. */
  async stop(): Promise<void> {
    for (const sessionId of this.activeCalls.keys()) {
      if (this.interpreters?.has(sessionId)) {
        await this.endCall({ sessionId, reason: 'server_ended' });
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
   * session from `activeCalls` *before* emitting deactivate, so the
   * `activeCalls.has` guard distinguishes an extension-initiated deactivate
   * from our own — preventing a feedback loop and a duplicate `call_ended`.
   */
  private handleExtensionDeactivated(sessionId: string, reason: 'error' | 'user_hangup'): void {
    if (!this.activeCalls.has(sessionId)) {
      return;
    }
    const holder = this.callHolder.get(sessionId);
    this.activeCalls.delete(sessionId);
    this.deactivateUnsubs.get(sessionId)?.();
    this.deactivateUnsubs.delete(sessionId);
    this.callHolder.delete(sessionId);
    if (holder) {
      this.opts.notifyClientCallEnded?.(holder, { type: 'call_ended', sessionId, reason });
    }
    this.opts.notifyCallEnded?.(sessionId);
  }

  /** Called by ws-handler for CallBindCommand. */
  async bindCall(args: BindCallArgs): Promise<CallBindResultData> {
    const privateCall = this.interpreters?.has(args.sessionId);
    const interpreterBus = privateCall ? this.interpreters?.bus(args.sessionId, args.username ?? 'default') : undefined;
    if (privateCall ? !interpreterBus : !this.opts.busResolver.getSlot(args.sessionId)) {
      throw new CallBindError('call_bind_failed_session_not_found', `No session ${args.sessionId}`);
    }

    const active = this.activeCalls.has(args.sessionId);
    if (active && !args.force) {
      throw new CallBindError('call_bind_failed_owned', 'Session already bound to a voice call');
    }

    // Re-read URLs per call so hot-reloaded voice config applies to new calls
    // without disrupting calls already in progress.
    const liveConfig = this.opts.configSupplier?.() ?? this.opts.config;
    const signalUrl = liveConfig.voice?.speechmuxSignalUrl;
    const llmWsUrl = liveConfig.voice?.speechmuxLlmWsUrl;
    if (!signalUrl || !llmWsUrl) {
      throw new CallBindError('call_bind_failed_internal', 'voice_disabled: speechmux signal URL / llm WS URL not configured');
    }

    const bus = interpreterBus ?? this.opts.busResolver.getEventBus(args.sessionId);
    if (!bus) {
      throw new CallBindError('call_bind_failed_internal', 'Session has no EventBus');
    }

    if (active && args.force) {
      const oldHolder = this.callHolder.get(args.sessionId);
      await this.endCall({ sessionId: args.sessionId, reason: 'displaced' });
      if (oldHolder && oldHolder !== args.clientId) {
        this.opts.notifyClientCallEnded?.(oldHolder, { type: 'call_ended', sessionId: args.sessionId, reason: 'displaced' });
      }
    }

    // Subscribe to extension-initiated deactivate BEFORE activating so a
    // self-deactivate during or after activation is never missed.
    const car = args.car === true;
    this.deactivateUnsubs.get(args.sessionId)?.();
    this.deactivateUnsubs.set(
      args.sessionId,
      bus.on('pimote:voice:deactivate', (message) => {
        const hangup = car && isVoiceDeactivateMessage(message) && message.sessionId === args.sessionId && message.reason === 'user_hangup';
        this.handleExtensionDeactivated(args.sessionId, hangup ? 'user_hangup' : 'error');
      }),
    );
    this.activeCalls.set(args.sessionId, car ? args.bindId : undefined);
    this.callHolder.set(args.sessionId, args.clientId);

    const activate: VoiceActivateMessage = {
      type: 'pimote:voice:activate',
      sessionId: args.sessionId,
      speechmuxWsUrl: llmWsUrl,
      username: args.username ?? 'default',
    };
    if (car) {
      activate.car = true;
    }
    bus.emit(activate.type, activate);

    return {
      sessionId: args.sessionId,
      webrtcSignalUrl: signalUrl,
    };
  }

  /** Called by ws-handler for CallEndCommand, or internally on displacement/error. Idempotent. */
  async endCall(args: EndCallArgs): Promise<void> {
    if (args.ifBound && (this.callHolder.get(args.sessionId) !== args.ifBound.clientId || this.activeCalls.get(args.sessionId) !== args.ifBound.bindId)) {
      return;
    }
    this.callHolder.delete(args.sessionId);
    if (!this.activeCalls.has(args.sessionId)) {
      return;
    }
    this.activeCalls.delete(args.sessionId);

    // Drop our deactivate subscription before emitting so our own emit can't
    // loop back into handleExtensionDeactivated.
    this.deactivateUnsubs.get(args.sessionId)?.();
    this.deactivateUnsubs.delete(args.sessionId);

    const bus = this.interpreters?.bus(args.sessionId) ?? this.opts.busResolver.getEventBus(args.sessionId);
    if (bus) {
      const deactivate: VoiceDeactivateMessage = { type: 'pimote:voice:deactivate', sessionId: args.sessionId };
      bus.emit(deactivate.type, deactivate);
    }
  }

  /** True if the given session currently has an active voice call bound. */
  isCallActive(sessionId: string): boolean {
    return this.activeCalls.has(sessionId);
  }
}
