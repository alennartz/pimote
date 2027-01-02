import type { EventBusController } from '@earendil-works/pi-coding-agent';
import { resolveUserName } from '../../shared/dist/index.js';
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
  conversationId: string;
  clientId: string;
  username?: string;
  force: boolean;
  queue?: boolean;
  car?: boolean;
  bindId?: string;
}

export interface EndCallArgs {
  conversationId: string;
  reason: CallEndReason;
  ifBound?: { clientId: string; bindId: string };
}

export interface VoiceConversationBusResolver {
  getEventBus(conversationId: string): EventBusController | null;
}

interface QueueLease {
  snapshot: string;
  release(): void;
}

export interface VoiceOrchestratorOptions {
  config: PimoteConfig;
  configSupplier?: () => PimoteConfig;
  busResolver: VoiceConversationBusResolver;
  preconnect?: SpeechmuxClientFactory;
  monitorQueue?: (username: string, signal: AbortSignal) => Promise<QueueLease>;
  notifyCallEnded?: (conversationId: string) => void;
  notifyClientCallEnded?: (clientId: string, event: { type: 'call_ended'; conversationId: string; reason: CallEndReason; bindId?: string }) => void;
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
    for (const conversationId of this.bindings.keys()) {
      this.release(conversationId);
    }
  }

  private release(conversationId: string, fromResident = false): void {
    const binding = this.bindings.get(conversationId);
    if (!binding) {
      return;
    }
    this.bindings.delete(conversationId);
    this.callHolder.delete(conversationId);
    clearTimeout(binding.timeout);
    binding.unsubscribe?.();
    binding.controller.abort();
    if (!fromResident && binding.unsubscribe) {
      const deactivate: VoiceDeactivateMessage = { type: 'pimote:voice:deactivate', conversationId };
      binding.bus.emit(deactivate.type, deactivate);
    }
    binding.socket?.close();
    binding.queue?.release();
  }

  async bindCall(args: BindCallArgs): Promise<CallBindResultData> {
    const { conversationId, clientId } = args;
    const bus = this.opts.busResolver.getEventBus(conversationId);
    if (!bus) {
      throw new CallBindError('call_bind_failed_conversation_not_found');
    }
    const { voice, defaultVoiceModel } = this.opts.configSupplier?.() ?? this.opts.config;
    if (this.stopped || !voice?.speechmuxSignalUrl || !voice.speechmuxLlmWsUrl) {
      throw new CallBindError('call_bind_failed_internal', 'Voice unavailable');
    }
    const holder = this.callHolder.get(conversationId);
    if (holder !== undefined) {
      if (!args.force) {
        throw new CallBindError('call_bind_failed_owned');
      }
      const priorId = this.bindId(conversationId);
      this.release(conversationId);
      if (holder !== clientId) {
        this.opts.notifyClientCallEnded?.(holder, { type: 'call_ended', conversationId, reason: 'displaced', ...(priorId && { bindId: priorId }) });
      }
    }

    // Signaling and microphone permission can outlive a cancelled client request.
    // Never interrupt the resident or acquire a subscription until media is ready.
    const timeout = setTimeout(() => {
      if (this.bindings.get(conversationId)?.timeout === timeout) {
        this.release(conversationId);
        this.opts.notifyClientCallEnded?.(clientId, { type: 'call_ended', conversationId, reason: 'error', bindId: args.bindId });
      }
    }, 60_000).unref();
    const binding: Binding = { bus, args, timeout, speechmuxWsUrl: voice.speechmuxLlmWsUrl, voiceModel: defaultVoiceModel, controller: new AbortController() };
    this.bindings.set(conversationId, binding);
    this.callHolder.set(conversationId, clientId);
    if (this.opts.preconnect) {
      // Speechmux can commit the caller's first utterance before the client reports RTC ready.
      // Have the backend listening before giving the client its signaling URL.
      try {
        const socket = await this.opts.preconnect({ wsUrl: binding.speechmuxWsUrl });
        if (this.bindings.get(conversationId) !== binding) {
          socket.close();
          throw new CallBindError('call_bind_failed_internal', 'Call cancelled');
        }
        binding.socket = socket;
      } catch (error) {
        if (this.bindings.get(conversationId) === binding) {
          this.release(conversationId);
        }
        throw error;
      }
    }
    return { conversationId, webrtcSignalUrl: voice.speechmuxSignalUrl };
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

  connected({ conversationId, clientId, bindId }: { conversationId: string; clientId: string; bindId: string }): boolean {
    const binding = this.bindings.get(conversationId);
    if (!binding || binding.args.clientId !== clientId || binding.args.bindId !== bindId) {
      return false;
    }
    if (binding.unsubscribe) {
      return true;
    }
    clearTimeout(binding.timeout);
    const { bus, args, speechmuxWsUrl } = binding;
    if (this.opts.busResolver.getEventBus(conversationId) !== bus) {
      this.release(conversationId);
      return false;
    }
    const username = resolveUserName(args.username);
    try {
      binding.unsubscribe = bus.on('pimote:voice:deactivate', (message) => {
        if (this.bindings.get(conversationId) !== binding || !isVoiceDeactivateMessage(message) || message.conversationId !== conversationId) {
          return;
        }
        const reason = args.car && message.reason === 'user_hangup' ? 'user_hangup' : 'error';
        this.release(conversationId, true);
        this.opts.notifyClientCallEnded?.(clientId, { type: 'call_ended', conversationId, bindId, reason });
        this.opts.notifyCallEnded?.(conversationId);
      });
      const queueSnapshot = args.queue ? this.startQueue(binding, username) : undefined;
      // A runtime can disappear during activation, before the resident accepts the promise.
      void queueSnapshot?.catch(() => {
        if (this.bindings.get(conversationId) === binding) {
          this.release(conversationId);
          this.opts.notifyClientCallEnded?.(clientId, { type: 'call_ended', conversationId, bindId, reason: 'error' });
        }
      });
      const activate: VoiceActivateMessage = {
        type: 'pimote:voice:activate',
        conversationId,
        speechmuxWsUrl,
        username,
        ...(binding.voiceModel && { voiceModel: binding.voiceModel }),
        ...(args.car && { car: true }),
        ...(queueSnapshot && { queueSnapshot }),
        ...(binding.socket && { socket: binding.socket }),
      };
      bus.emit(activate.type, activate);
      binding.socket = undefined;
      return this.bindings.get(conversationId) === binding;
    } catch (error) {
      if (this.bindings.get(conversationId) === binding) {
        this.release(conversationId);
      }
      throw error;
    }
  }

  async endCall({ conversationId, ifBound }: EndCallArgs): Promise<void> {
    if (ifBound && (this.callHolder.get(conversationId) !== ifBound.clientId || this.bindings.get(conversationId)?.args.bindId !== ifBound.bindId)) {
      return;
    }
    this.release(conversationId);
  }

  bindId(conversationId: string) {
    return this.bindings.get(conversationId)?.args.bindId;
  }

  hasMedia(conversationId: string): boolean {
    const binding = this.bindings.get(conversationId);
    return !!binding?.unsubscribe && (!binding.args.queue || !!binding.queue);
  }

  isCallActive(conversationId: string): boolean {
    return this.bindings.has(conversationId);
  }
}
