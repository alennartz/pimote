import type { EventBusController } from '@earendil-works/pi-coding-agent';
import type { CallBindErrorCode, CallBindResponse, CallEndReason } from '../../shared/dist/index.js';
import type { SpeechmuxClient, SpeechmuxClientFactory } from './voice/speechmux-client.js';
import type { PimoteConfig } from './config.js';
import { isVoiceDeactivateMessage } from './voice/state-machine.js';
import type { VoiceActivateMessage, VoiceDeactivateMessage } from './voice/state-machine.js';

export type CallBindResultData = Omit<CallBindResponse, 'type' | 'id'>;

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
  queue?: boolean;
  car?: boolean;
  bindId?: string;
}

export interface EndCallArgs {
  sessionId: string;
  reason: CallEndReason;
  ifBound?: { clientId: string; bindId: string };
}

export interface VoiceSessionBusResolver {
  getEventBus(sessionId: string): EventBusController | null;
}

interface QueueLease {
  snapshot: string;
  release(): void;
}

export interface VoiceOrchestratorOptions {
  config: PimoteConfig;
  configSupplier?: () => PimoteConfig;
  busResolver: VoiceSessionBusResolver;
  preconnect?: SpeechmuxClientFactory;
  monitorQueue?: (username: string, signal: AbortSignal) => Promise<QueueLease>;
  notifyCallEnded?: (sessionId: string) => void;
  notifyClientCallEnded?: (clientId: string, event: { type: 'call_ended'; sessionId: string; reason: CallEndReason; bindId?: string }) => void;
}

interface Binding {
  bus: EventBusController;
  args: BindCallArgs;
  speechmuxWsUrl: string;
  voiceModel?: string;
  timeout: NodeJS.Timeout;
  controller: AbortController;
  unsubscribe?: () => void;
  queue?: QueueLease;
  socket?: SpeechmuxClient;
}

export class VoiceOrchestrator {
  readonly callHolder = new Map<string, string>();
  private readonly bindings = new Map<string, Binding>();
  private stopped = false;

  constructor(private readonly opts: VoiceOrchestratorOptions) {}

  async stop(): Promise<void> {
    this.stopped = true;
    for (const sessionId of this.bindings.keys()) {
      this.release(sessionId);
    }
  }

  private release(sessionId: string, fromResident = false): void {
    const binding = this.bindings.get(sessionId);
    if (!binding) {
      return;
    }
    this.bindings.delete(sessionId);
    this.callHolder.delete(sessionId);
    clearTimeout(binding.timeout);
    binding.unsubscribe?.();
    binding.controller.abort();
    if (!fromResident && binding.unsubscribe) {
      const deactivate: VoiceDeactivateMessage = { type: 'pimote:voice:deactivate', sessionId };
      binding.bus.emit(deactivate.type, deactivate);
    }
    binding.socket?.close();
    binding.queue?.release();
  }

  async bindCall(args: BindCallArgs): Promise<CallBindResultData> {
    const { sessionId, clientId } = args;
    const bus = this.opts.busResolver.getEventBus(sessionId);
    if (!bus) {
      throw new CallBindError('call_bind_failed_session_not_found');
    }
    const { voice, defaultVoiceModel } = this.opts.configSupplier?.() ?? this.opts.config;
    if (this.stopped || !voice?.speechmuxSignalUrl || !voice.speechmuxLlmWsUrl) {
      throw new CallBindError('call_bind_failed_internal', 'Voice unavailable');
    }
    const holder = this.callHolder.get(sessionId);
    if (holder !== undefined) {
      if (!args.force) {
        throw new CallBindError('call_bind_failed_owned');
      }
      const priorId = this.bindId(sessionId);
      this.release(sessionId);
      if (holder !== clientId) {
        this.opts.notifyClientCallEnded?.(holder, { type: 'call_ended', sessionId, reason: 'displaced', ...(priorId && { bindId: priorId }) });
      }
    }

    // Signaling and microphone permission can outlive a cancelled client request.
    // Never interrupt the resident or acquire a subscription until media is ready.
    const timeout = setTimeout(() => {
      if (this.bindings.get(sessionId)?.timeout === timeout) {
        this.release(sessionId);
        this.opts.notifyClientCallEnded?.(clientId, { type: 'call_ended', sessionId, reason: 'error', bindId: args.bindId });
      }
    }, 60_000).unref();
    const binding: Binding = { bus, args, timeout, speechmuxWsUrl: voice.speechmuxLlmWsUrl, voiceModel: defaultVoiceModel, controller: new AbortController() };
    this.bindings.set(sessionId, binding);
    this.callHolder.set(sessionId, clientId);
    if (this.opts.preconnect) {
      // Speechmux can commit the caller's first utterance before the client reports RTC ready.
      // Have the backend listening before giving the client its signaling URL.
      try {
        const socket = await this.opts.preconnect({ wsUrl: binding.speechmuxWsUrl });
        if (this.bindings.get(sessionId) !== binding) {
          socket.close();
          throw new CallBindError('call_bind_failed_internal', 'Call cancelled');
        }
        binding.socket = socket;
      } catch (error) {
        if (this.bindings.get(sessionId) === binding) {
          this.release(sessionId);
        }
        throw error;
      }
    }
    return { sessionId, webrtcSignalUrl: voice.speechmuxSignalUrl };
  }

  private async startQueue(binding: Binding, username: string) {
    if (!this.opts.monitorQueue) {
      throw new Error('Queue monitoring unavailable');
    }
    const { signal } = binding.controller;
    const lease = await this.opts.monitorQueue(username, signal);
    if (signal.aborted) {
      lease.release();
      signal.throwIfAborted();
    }
    binding.queue = lease;
    return lease.snapshot;
  }

  connected({ sessionId, clientId, bindId }: { sessionId: string; clientId: string; bindId: string }): boolean {
    const binding = this.bindings.get(sessionId);
    if (!binding || binding.args.clientId !== clientId || binding.args.bindId !== bindId) {
      return false;
    }
    if (binding.unsubscribe) {
      return true;
    }
    clearTimeout(binding.timeout);
    const { bus, args, speechmuxWsUrl } = binding;
    if (this.opts.busResolver.getEventBus(sessionId) !== bus) {
      this.release(sessionId);
      return false;
    }
    const username = args.username ?? 'default';
    try {
      binding.unsubscribe = bus.on('pimote:voice:deactivate', (message) => {
        if (this.bindings.get(sessionId) !== binding || !isVoiceDeactivateMessage(message) || message.sessionId !== sessionId) {
          return;
        }
        const reason = args.car && message.reason === 'user_hangup' ? 'user_hangup' : 'error';
        this.release(sessionId, true);
        this.opts.notifyClientCallEnded?.(clientId, { type: 'call_ended', sessionId, bindId, reason });
        this.opts.notifyCallEnded?.(sessionId);
      });
      const queueSnapshot = args.queue ? this.startQueue(binding, username) : undefined;
      // A runtime can disappear during activation, before the resident accepts the promise.
      void queueSnapshot?.catch(() => {
        if (this.bindings.get(sessionId) === binding) {
          this.release(sessionId);
          this.opts.notifyClientCallEnded?.(clientId, { type: 'call_ended', sessionId, bindId, reason: 'error' });
        }
      });
      const activate: VoiceActivateMessage = {
        type: 'pimote:voice:activate',
        sessionId,
        speechmuxWsUrl,
        username,
        ...(binding.voiceModel && { voiceModel: binding.voiceModel }),
        ...(args.car && { car: true }),
        ...(queueSnapshot && { queueSnapshot }),
        ...(binding.socket && { socket: binding.socket }),
      };
      bus.emit(activate.type, activate);
      binding.socket = undefined;
      return this.bindings.get(sessionId) === binding;
    } catch (error) {
      if (this.bindings.get(sessionId) === binding) {
        this.release(sessionId);
      }
      throw error;
    }
  }

  async endCall({ sessionId, ifBound }: EndCallArgs): Promise<void> {
    if (ifBound && (this.callHolder.get(sessionId) !== ifBound.clientId || this.bindings.get(sessionId)?.args.bindId !== ifBound.bindId)) {
      return;
    }
    this.release(sessionId);
  }

  bindId(sessionId: string) {
    return this.bindings.get(sessionId)?.args.bindId;
  }

  hasMedia(sessionId: string): boolean {
    const binding = this.bindings.get(sessionId);
    return !!binding?.unsubscribe && (!binding.args.queue || !!binding.queue);
  }

  isCallActive(sessionId: string): boolean {
    return this.bindings.has(sessionId);
  }
}
