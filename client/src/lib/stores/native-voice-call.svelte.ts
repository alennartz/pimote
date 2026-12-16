import type { androidHost, NativeCallState } from '#lib/host/index.js';

type Voice = NonNullable<typeof androidHost>['voice'];

export class NativeVoiceCallStore {
  private snapshot = $state.raw<NativeCallState | null>(null);
  private pending = $state(false);
  error = $state<string | null>(null);

  constructor(private readonly voice: Voice) {
    voice?.subscribe((state) => {
      this.snapshot = state;
      this.pending = false;
      this.error = state?.error ?? null;
    });
  }

  get startBlocked(): string | null {
    if (!this.voice) {
      return 'Calls unavailable';
    }
    if (this.pending) {
      return 'Starting call…';
    }
    if (!this.snapshot) {
      return 'Checking call…';
    }
    if (this.snapshot.phase === 'busy') {
      return 'Call on another server';
    }
    if (this.snapshot.phase !== 'idle') {
      return 'Call in progress';
    }
    return null;
  }

  startCall(sessionId: string) {
    if (!this.voice || this.startBlocked) {
      return;
    }
    this.pending = true;
    this.error = null;
    try {
      this.voice.start(sessionId);
    } catch {
      this.pending = false;
      this.error = 'Could not start the call.';
    }
  }

  // Capture the displayed call, never the one that happens to be current after a navigation.
  get active() {
    const voice = this.voice;
    const state = this.snapshot;
    if (!voice || !state?.callId || (state.phase !== 'connecting' && state.phase !== 'connected')) {
      return null;
    }
    const { callId, sessionId, muted, phase } = state;
    return {
      callId,
      sessionId,
      muted,
      phase,
      show: () => voice.show(callId),
      toggleMute: () => voice.mute(callId, !muted),
      end: () => voice.hangUp(callId),
    };
  }
}
