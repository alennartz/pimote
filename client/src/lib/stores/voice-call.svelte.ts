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

export class VoiceCallStore {
  // `$state` makes the field reactive in the browser; the rune is a no-op
  // in the vitest node runtime, so tests can still read the field directly.
  state: VoiceCallState = $state({
    phase: 'idle',
    sessionId: null,
    micMuted: false,
    lastError: null,
    startedAt: null,
  });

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

  /**
   * Send call_bind, open WebRTC peer, start signalling. Moves the store
   * through `binding` → `connecting`. The `connected` phase is entered when
   * the server emits CallReadyEvent (handed to `handleServerEvent`).
   */
  async startCall(sessionId: string): Promise<void> {
    voiceTrace('voice_call', 'startCall', { data: { sessionId, prevPhase: this.state.phase } });
    if (this.state.phase !== 'idle') {
      throw new Error('voice_call_already_in_progress');
    }

    const gen = ++this.callGen;
    this.state = { phase: 'binding', sessionId, micMuted: false, lastError: null, startedAt: null };

    let response: PimoteResponse<unknown>;
    try {
      response = await this.seams.sendCommand({
        type: 'call_bind',
        id: crypto.randomUUID(),
        sessionId,
      });
    } catch (error) {
      // Only clobber state to idle if we are still the current call — a
      // call_ended/endCall during the await already set the correct state.
      if (gen === this.callGen) {
        this.state = { phase: 'idle', sessionId: null, micMuted: false, lastError: errorMessage(error), startedAt: null };
      }
      throw error;
    }
    // Superseded during the bind await — abandon without touching state.
    if (gen !== this.callGen) {
      return;
    }

    if (!response.success || !isCallBindResponseData(response.data, sessionId)) {
      this.state = { phase: 'idle', sessionId: null, micMuted: false, lastError: response.error ?? 'call_bind_failed', startedAt: null };
      throw new Error(response.error ?? 'call_bind_failed');
    }

    const { webrtcSignalUrl } = response.data;

    // Build peer + mic in locals and commit to this.* only AFTER the post-await
    // generation check, so a superseded call never installs its resources over
    // a newer call (getUserMedia can block for seconds on the mic prompt).
    let peer: VoicePeerConnection | null = null;
    let stream: unknown;
    let tracks: Array<unknown>;
    try {
      peer = this.seams.createPeerConnection();
      ({ stream, tracks } = await this.seams.getUserMedia());
    } catch (error) {
      // Close the local peer ourselves — it isn't committed to this.peer yet,
      // so teardown() wouldn't reach it.
      try {
        peer?.close();
      } catch {
        /* ignore */
      }
      if (gen === this.callGen) {
        this.teardown();
        this.state = { phase: 'idle', sessionId: null, micMuted: false, lastError: errorMessage(error), startedAt: null };
      }
      throw error;
    }

    if (gen !== this.callGen) {
      // Superseded during getUserMedia — abandon the resources we just built
      // (the current call, if any, owns its own peer/tracks).
      for (const track of tracks) {
        if (!isStoppable(track)) {
          continue;
        }
        try {
          track.stop();
        } catch {
          /* ignore */
        }
      }
      try {
        peer?.close();
      } catch {
        /* ignore */
      }
      return;
    }
    // peer is non-null once getUserMedia resolved (createPeerConnection ran).
    if (!peer) {
      return;
    }

    this.peer = peer;
    this.localTracks = tracks;
    try {
      for (const track of tracks) {
        peer.addTrack(track, stream);
      }
      this.signaling = this.seams.openSignaling(webrtcSignalUrl);
    } catch (error) {
      this.teardown();
      this.state = { phase: 'idle', sessionId: null, micMuted: false, lastError: errorMessage(error), startedAt: null };
      throw error;
    }

    // Guard the final transition: only advance binding → connecting. If a server
    // call_ready raced in during the awaits it already moved us to 'connected'
    // (with startedAt) — don't regress the phase or wipe startedAt.
    if (this.state.phase === 'binding') {
      this.state = { ...this.state, phase: 'connecting' };
    }
  }

  /** Send call_end and tear down. */
  async endCall(): Promise<void> {
    const sessionId = this.state.sessionId;
    voiceTrace('voice_call', 'endCall', { data: { sessionId, prevPhase: this.state.phase } });
    if (!sessionId || this.state.phase === 'idle') {
      return;
    }
    // Supersede any in-flight startCall so it abandons instead of resuming.
    this.callGen++;
    this.state = { ...this.state, phase: 'ending' };

    try {
      await this.seams.sendCommand({ type: 'call_end', id: crypto.randomUUID(), sessionId });
    } catch {
      // Fall through to local teardown even if the end command fails.
    }
    this.teardown();
    this.state = { phase: 'idle', sessionId: null, micMuted: false, lastError: null, startedAt: null };
  }

  /**
   * Explicitly abort the agent and recover its queued messages through the
   * shared session operation. The call stays connected. No-op while idle.
   * Standalone adapters fall back to sending the abort command directly.
   */
  async abortAgent(): Promise<void> {
    const sessionId = this.state.sessionId;
    if (!sessionId || this.state.phase === 'idle') {
      return;
    }
    voiceTrace('voice_call', 'abortAgent', { data: { sessionId, phase: this.state.phase } });
    try {
      if (this.seams.abortSession) {
        await this.seams.abortSession(sessionId);
      } else {
        await this.seams.sendCommand({ type: 'abort', id: crypto.randomUUID(), sessionId });
      }
    } catch (error) {
      voiceTrace('voice_call', 'abortAgent_failed', { level: 'warn', data: { err: String(error) } });
    }
  }

  toggleMute(): void {
    if (this.state.phase === 'idle') {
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
    if (event.type === 'call_ready') {
      if (event.sessionId !== this.state.sessionId) {
        return;
      }
      const startedAt = this.state.startedAt ?? (this.seams.now ? this.seams.now() : Date.now());
      this.state = { ...this.state, phase: 'connected', startedAt };
      return;
    }
    if (event.type === 'call_ended') {
      if (event.sessionId !== this.state.sessionId) {
        return;
      }
      // Supersede any in-flight startCall so it abandons instead of resuming.
      this.callGen++;
      this.teardown();
      this.state = {
        phase: 'idle',
        sessionId: null,
        micMuted: false,
        lastError: event.reason === 'error' ? 'call_ended_error' : null,
        startedAt: null,
      };
      return;
    }
    if (event.type === 'call_status') {
      if (event.sessionId !== this.state.sessionId) {
        return;
      }
      // Advisory only — do not override `connected` / `idle` phases.
      if (event.status === 'ringing' && this.state.phase === 'binding') {
        this.state = { ...this.state, phase: 'connecting' };
      }
      return;
    }
  }

  private teardown(): void {
    // Stop local tracks FIRST so the mic is released even if peer.close() or
    // signaling.close() throws. Browsers keep MediaStreamTracks live past
    // RTCPeerConnection.close() — you have to call .stop() explicitly or the
    // mic indicator stays lit and the track keeps capturing.
    for (const track of this.localTracks) {
      if (!isStoppable(track)) {
        continue;
      }
      try {
        track.stop();
      } catch {
        /* ignore */
      }
    }
    this.localTracks = [];
    this.peer?.close();
    this.signaling?.close();
    this.peer = null;
    this.signaling = null;
  }
}
