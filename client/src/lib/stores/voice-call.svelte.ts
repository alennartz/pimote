// VoiceCallStore — client-side call-control state machine.
//
// See docs/plans/voice-mode.md → "Client voice-call controller". Owns the
// RTCPeerConnection, getUserMedia stream, speechmux /signal WS client, and
// the reactive call state. Uses constructor-injected seams so tests can
// substitute in-memory fakes for WebRTC / getUserMedia / the signalling WS.

import type { CallBindResponse, CallReadyEvent, CallEndedEvent, CallStatusEvent, PimoteCommand, PimoteResponse } from '@pimote/shared';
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

function interpreterSessionId(response: PimoteResponse<unknown>): string {
  const { data } = response;
  if (!response.success || typeof data !== 'object' || !data || !('sessionId' in data) || typeof data.sessionId !== 'string' || !data.sessionId.trim()) {
    throw new Error(response.error || 'open_voice_interpreter_failed');
  }
  return data.sessionId;
}

function isCallBindResponseData(value: unknown, sessionId: string): value is Omit<CallBindResponse, 'type' | 'id'> {
  return (
    typeof value === 'object' && value !== null && 'sessionId' in value && value.sessionId === sessionId && 'webrtcSignalUrl' in value && typeof value.webrtcSignalUrl === 'string'
  );
}

// --- Public state shape -------------------------------------------------------

export type VoiceCallPhase = 'idle' | 'binding' | 'connecting' | 'connected' | 'ending';

export interface VoiceCallState {
  phase: VoiceCallPhase;
  sessionId: string | null;
  interpreter: boolean;
  micMuted: boolean;
  lastError: string | null;
  /** Epoch ms; set when phase first becomes 'connected'; cleared on idle. */
  startedAt: number | null;
}

// --- Injectable seams (tests replace these) ----------------------------------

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
  /** Explicit abort with queued-message draft recovery. Standalone adapters may omit it. */
  abortSession?: (sessionId: string) => Promise<void>;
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

// --- Store --------------------------------------------------------------------

function idleState(lastError: string | null = null): VoiceCallState {
  return { phase: 'idle', sessionId: null, interpreter: false, micMuted: false, lastError, startedAt: null };
}

export class VoiceCallStore {
  state: VoiceCallState = $state(idleState());

  private binding: Promise<PimoteResponse<unknown>> | null = null;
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

  startCall(sessionId: string): Promise<void> {
    return this.start(sessionId);
  }

  startInterpreterCall(): Promise<void> {
    return this.start(null);
  }

  private async start(target: string | null): Promise<void> {
    voiceTrace('voice_call', 'startCall', { data: { sessionId: target, prevPhase: this.state.phase } });
    if (this.state.phase !== 'idle') {
      throw new Error('voice_call_already_in_progress');
    }

    const gen = ++this.callGen;
    this.state = { ...idleState(), phase: 'binding', sessionId: target, interpreter: target === null };
    let bound = false;
    try {
      const sessionId = target ?? interpreterSessionId(await this.seams.sendCommand({ type: 'open_voice_interpreter', id: crypto.randomUUID() }));
      if (gen !== this.callGen) {
        return;
      }
      this.state.sessionId = sessionId;

      this.binding = this.seams.sendCommand({ type: 'call_bind', id: crypto.randomUUID(), sessionId });
      const response = await this.binding;
      if (gen !== this.callGen) {
        return;
      }
      this.binding = null;
      bound = response.success;
      if (!bound || !isCallBindResponseData(response.data, sessionId)) {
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
      this.signaling = this.seams.openSignaling(response.data.webrtcSignalUrl);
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
      }
      throw error;
    }
  }

  endCall(): Promise<void> {
    return this.releaseCall(null);
  }

  private async releaseCall(error: string | null): Promise<void> {
    const { sessionId, phase } = this.state;
    if (phase === 'idle' || phase === 'ending') {
      return;
    }
    voiceTrace('voice_call', 'endCall', { data: { sessionId, prevPhase: phase } });
    const gen = ++this.callGen;
    this.state.phase = 'ending';
    this.state.lastError = error;
    this.teardown();

    try {
      // An unqualified call_end could hang up someone else's call. Wait for
      // admission and block redial until the old binding is released.
      if (this.binding && !(await this.binding).success) {
        return;
      }
      if (sessionId && gen === this.callGen) {
        await this.seams.sendCommand({ type: 'call_end', id: crypto.randomUUID(), sessionId });
      }
    } catch {
      // Disconnect also releases the server-side holder.
    } finally {
      if (gen === this.callGen) {
        this.finish(error);
      }
    }
  }

  mediaFailed(): Promise<void> {
    return this.releaseCall('call_media_failed');
  }

  disconnect(): void {
    if (this.state.phase !== 'idle') {
      this.finish('voice_disconnected');
    }
  }

  private finish(error: string | null): void {
    this.callGen++;
    this.binding = null;
    this.teardown();
    this.state = idleState(error);
  }

  /**
   * Explicitly abort the agent and recover its queued messages through the
   * shared session operation. The call stays connected. No-op while idle.
   * Standalone adapters fall back to sending the abort command directly.
   */
  async abortAgent(): Promise<void> {
    const sessionId = this.state.sessionId;
    if (!sessionId || this.state.phase === 'idle' || this.state.phase === 'ending' || this.binding) {
      return;
    }
    const gen = this.callGen;
    this.state.lastError = null;
    voiceTrace('voice_call', 'abortAgent', { data: { sessionId, phase: this.state.phase } });
    try {
      if (this.state.interpreter) {
        const response = await this.seams.sendCommand({ type: 'call_abort', id: crypto.randomUUID(), sessionId });
        if (!response.success) {
          throw new Error(response.error || 'call_abort_failed');
        }
      } else if (this.seams.abortSession) {
        await this.seams.abortSession(sessionId);
      } else {
        await this.seams.sendCommand({ type: 'abort', id: crypto.randomUUID(), sessionId });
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
    voiceTrace('voice_call', `serverEvent:${event.type}`, { data: { sessionId: event.sessionId, prevPhase: this.state.phase } });
    if (event.sessionId !== this.state.sessionId) {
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
