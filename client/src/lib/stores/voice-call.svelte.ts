// VoiceCallStore — client-side call-control state machine.
//
// Owns the call state, peer connection, media stream, and signaling socket.
// Constructor-injected seams let tests substitute in-memory fakes.

import type { CallTarget, CallReadyEvent, CallEndedEvent, CallStatusEvent, PimoteCommand, PimoteResponse } from '@pimote/shared';
import { isObject } from '#lib/wire-guards.js';
import { voiceTrace } from './voice-trace.js';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isStoppable(value: unknown): value is { stop: () => void } {
  return typeof value === 'object' && value !== null && 'stop' in value && typeof value.stop === 'function';
}

function stopTracks(tracks: Array<unknown>): void {
  for (const track of tracks) {
    if (!isStoppable(track)) {
      continue;
    }
    try {
      track.stop();
    } catch {
      // Continue releasing other tracks.
    }
  }
}

function boundConversationId(data: unknown): string | undefined {
  return isObject(data) && 'conversationId' in data && typeof data.conversationId === 'string' && data.conversationId.trim() ? data.conversationId : undefined;
}

export type VoiceCallPhase = 'idle' | 'binding' | 'connecting' | 'connected' | 'ending';

export interface VoiceCallState {
  phase: VoiceCallPhase;
  conversationId: string | null;
  queue: boolean;
  micMuted: boolean;
  lastError: string | null;
  /** Epoch ms; set when phase first becomes 'connected'; cleared on idle. */
  startedAt: number | null;
}

// Injectable seams (tests replace these)

/** Abstraction over `RTCPeerConnection` — only the methods the store uses. */
export interface VoicePeerConnection {
  close(): void;
  addTrack(track: unknown, stream: unknown): void;
  /** Optional: enable/disable the local microphone track(s). Tests that
   *  don't exercise mute can omit this method. */
  setMicrophoneEnabled?(enabled: boolean): void;
}

/** Abstraction over the speechmux /signal WebSocket. */
export interface VoiceSignalingSocket {
  send(message: unknown): void;
  close(): void;
  /** Attach a listener for incoming signalling messages. Returns an unsubscribe fn. */
  onMessage(listener: (msg: unknown) => void): () => void;
  /** Resolves once the underlying socket has opened. */
  opened: Promise<void>;
}

export interface VoiceCallSeams {
  /** Sends a command over the pimote WS. Returns the server response. */
  sendCommand: (cmd: PimoteCommand) => Promise<PimoteResponse<unknown>>;
  /**
   * Opens a WebRTC peer. TURN credentials are delivered by speechmux in its
   * `/signal` `session` response — not here — so this seam takes no TURN
   * args.
   */
  createPeerConnection: () => VoicePeerConnection;
  /** Obtains a local microphone stream. */
  getUserMedia: () => Promise<{ stream: unknown; tracks: Array<unknown> }>;
  /** Opens a signalling WS to speechmux. */
  openSignaling: (url: string) => VoiceSignalingSocket;
  /**
   * Returns the most recent inbound audio level (0..1) from the active peer.
   * Null when no peer / no inbound track. Sampled by the calling-mode UI to
   * drive the speaking-state pulse animation.
   */
  getRemoteAudioLevel?: () => number | null;
  /**
   * Returns the current epoch ms. Injected so tests can pin time when
   * asserting on `startedAt`.
   */
  now?: () => number;
}

function idleState(lastError: string | null = null): VoiceCallState {
  return { phase: 'idle', conversationId: null, queue: false, micMuted: false, lastError, startedAt: null };
}

export class VoiceCallStore {
  state: VoiceCallState = $state(idleState());
  takeOver = $state.raw<(() => Promise<void>) | undefined>();

  private binding: Promise<PimoteResponse<unknown>> | null = null;
  private bindId?: string;
  private mediaReported = false;
  private peer: VoicePeerConnection | null = null;
  private signaling: VoiceSignalingSocket | null = null;
  /** Monotonic per-call token. Bumped on every startCall, and on endCall /
   *  server call_ended so an in-flight startCall can detect it was superseded
   *  across an await and abandon instead of resuming into a zombie call. */
  private callGen = 0;
  /** Local mic tracks from getUserMedia. Held so we can stop() them on teardown
   *  — RTCPeerConnection.close() does NOT stop tracks; they continue to capture
   *  (and the browser's mic indicator stays on) until explicitly stopped. */
  private localTracks: Array<unknown> = [];

  constructor(private readonly seams: VoiceCallSeams) {}

  startCall(conversationId: string): Promise<void> {
    return this.start({ conversationId });
  }

  startQueueCall(): Promise<void> {
    return this.start({ queue: true });
  }

  private async start(target: CallTarget, force = false): Promise<void> {
    voiceTrace('voice_call', 'startCall', { data: { conversationId: target.conversationId ?? null, prevPhase: this.state.phase } });
    if (this.state.phase !== 'idle') {
      throw new Error('voice_call_already_in_progress');
    }

    const gen = ++this.callGen;
    this.takeOver = undefined;
    this.mediaReported = false;
    this.state = { ...idleState(), phase: 'binding', conversationId: target.conversationId ?? null, queue: !!target.queue };
    let bound = false;
    try {
      this.bindId = crypto.randomUUID();
      this.binding = this.seams.sendCommand({ type: 'call_bind', id: this.bindId, ...target, ...(force && { force }) });
      const response = await this.binding;
      if (gen !== this.callGen) {
        return;
      }
      this.binding = null;
      bound = response.success;
      const { data } = response;
      const conversationId = boundConversationId(data);
      if (bound && conversationId) {
        this.state.conversationId = conversationId;
      }
      if (!bound || !conversationId || !isObject(data) || !('webrtcSignalUrl' in data) || typeof data.webrtcSignalUrl !== 'string') {
        throw new Error(response.error || 'call_bind_failed');
      }

      const { stream, tracks } = await this.seams.getUserMedia();
      if (gen !== this.callGen) {
        // A microphone prompt can outlive the call that requested it.
        stopTracks(tracks);
        return;
      }
      this.localTracks = tracks;
      this.peer = this.seams.createPeerConnection();
      for (const track of tracks) {
        this.peer.addTrack(track, stream);
      }
      if (this.state.micMuted) {
        this.peer.setMicrophoneEnabled?.(false);
      }
      this.signaling = this.seams.openSignaling(data.webrtcSignalUrl);
      if (this.state.phase === 'binding') {
        this.state.phase = 'connecting';
      }
      await this.signaling.opened;
    } catch (error) {
      if (gen !== this.callGen) {
        return;
      }
      const failure = error instanceof DOMException && error.name === 'NotAllowedError' ? 'microphone_denied' : errorMessage(error);
      if (bound) {
        await this.releaseCall(failure);
      } else {
        this.finish(failure);
        if (!force && failure === 'call_bind_failed_owned') {
          this.takeOver = () => this.start(target, true);
        }
      }
      throw error;
    }
  }

  endCall(): Promise<void> {
    return this.releaseCall(null);
  }

  private async releaseCall(error: string | null): Promise<void> {
    const { conversationId, phase } = this.state;
    if (phase === 'idle' || phase === 'ending') {
      return;
    }
    voiceTrace('voice_call', 'endCall', { data: { conversationId, prevPhase: phase } });
    const gen = ++this.callGen;
    this.state.phase = 'ending';
    this.state.lastError = error;
    this.teardown();

    try {
      // A media failure can race a transfer. Release only our own admitted call.
      const response = this.binding && (await this.binding);
      if (response && !response.success) {
        return;
      }
      const boundId = boundConversationId(response?.data) ?? conversationId;
      if (boundId && this.bindId && gen === this.callGen) {
        await this.seams.sendCommand({ type: 'call_end', id: crypto.randomUUID(), conversationId: boundId, bindId: this.bindId });
      }
    } catch {
      // Disconnect also releases the server-side holder.
    } finally {
      if (gen === this.callGen) {
        this.finish(error);
      }
    }
  }

  async mediaConnected(): Promise<void> {
    const { conversationId } = this.state;
    const bindId = this.bindId;
    if (!conversationId || !bindId || !this.peer || this.mediaReported) {
      return;
    }
    // A peer may reconnect without a new binding.
    this.mediaReported = true;
    const gen = this.callGen;
    try {
      const response = await this.seams.sendCommand({ type: 'call_connected', id: crypto.randomUUID(), conversationId, bindId });
      if (!response.success) {
        throw new Error(response.error || 'call_media_failed');
      }
      if (gen === this.callGen) {
        this.handleServerEvent({ type: 'call_ready', conversationId });
      }
    } catch (error) {
      if (gen === this.callGen) {
        await this.releaseCall(errorMessage(error));
      }
    }
  }

  mediaFailed(): Promise<void> {
    return this.releaseCall('call_media_failed');
  }

  disconnect(): void {
    this.takeOver = undefined;
    if (this.state.phase !== 'idle') {
      this.finish('voice_disconnected');
    }
  }

  private finish(error: string | null): void {
    this.callGen++;
    this.binding = null;
    this.bindId = undefined;
    this.teardown();
    this.state = idleState(error);
  }

  /** Only the holder may stop the response; conversation abort would also drain unrelated drafts. */
  async abortAgent(): Promise<void> {
    const conversationId = this.state.conversationId;
    if (!conversationId || this.state.phase === 'idle' || this.state.phase === 'ending' || this.binding) {
      return;
    }
    const gen = this.callGen;
    this.state.lastError = null;
    voiceTrace('voice_call', 'abortAgent', { data: { conversationId, phase: this.state.phase } });
    try {
      const response = await this.seams.sendCommand({ type: 'call_abort', id: crypto.randomUUID(), conversationId });
      if (!response.success) {
        throw new Error(response.error || 'call_abort_failed');
      }
    } catch (error) {
      if (gen === this.callGen) {
        this.state.lastError = 'call_abort_failed';
      }
      voiceTrace('voice_call', 'abortAgent_failed', { level: 'warn', data: { err: String(error) } });
    }
  }

  toggleMute(): void {
    if (this.state.phase === 'idle' || this.state.phase === 'ending') {
      return;
    }
    const nextMuted = !this.state.micMuted;
    voiceTrace('voice_call', 'toggleMute', { data: { muted: nextMuted } });
    this.state = { ...this.state, micMuted: nextMuted };
    this.peer?.setMicrophoneEnabled?.(!nextMuted);
  }

  /** Handles call_ready / call_ended / call_status events from the pimote WS. */
  handleServerEvent(event: CallReadyEvent | CallEndedEvent | CallStatusEvent): void {
    voiceTrace('voice_call', `serverEvent:${event.type}`, { data: { conversationId: event.conversationId, prevPhase: this.state.phase } });
    const bindId = event.type === 'call_ended' ? event.bindId : undefined;
    if (bindId !== undefined && bindId !== this.bindId) {
      return;
    }
    // A queue call may be displaced before the bind response supplies the conversation ID.
    if (event.conversationId !== this.state.conversationId && !(bindId && this.binding)) {
      return;
    }
    if (event.type === 'call_ended') {
      this.finish(this.state.lastError ?? (event.reason === 'error' ? 'call_ended_error' : event.reason === 'displaced' ? 'call_displaced' : null));
      return;
    }
    if (this.state.phase === 'ending') {
      return;
    }
    if (event.type === 'call_ready') {
      this.state.startedAt ??= this.seams.now?.() ?? Date.now();
      this.state.phase = 'connected';
    } else if (event.status === 'ringing' && this.state.phase === 'binding') {
      this.state.phase = 'connecting';
    }
  }

  private teardown(): void {
    stopTracks(this.localTracks);
    this.localTracks = [];
    this.peer?.close();
    this.signaling?.close();
    this.peer = null;
    this.signaling = null;
  }
}
