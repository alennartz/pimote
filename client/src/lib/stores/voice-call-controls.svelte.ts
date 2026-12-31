import { phone } from '#lib/phone.svelte.js';
import { userIdentity } from './user-identity.svelte.js';
import type { VoiceCallState, VoiceCallStore } from './voice-call.svelte.js';

/** The browser and Android are separate call holders. Only the holder's
 * snapshots drive the controls, even if the phone connects mid-call. */
export class VoiceCallControls {
  constructor(
    private readonly browser: VoiceCallStore,
    private readonly abortConversation: (conversationId: string) => Promise<void>,
  ) {}

  private profileMatches = $derived(phone.settings?.user === userIdentity.connectionName);
  readonly phoneCall = $derived.by(() => (this.browser.state.phase === 'idle' && phone.connected && this.profileMatches ? phone.call : null));
  state: VoiceCallState = $derived.by(() => this.phoneCall ?? this.browser.state);

  startCall(conversationId: string): Promise<void> {
    return this.start(conversationId);
  }

  startInterpreterCall(): Promise<void> {
    return this.start(null);
  }

  private async start(conversationId: string | null): Promise<void> {
    if (!phone.connected) {
      if (phone.requiresNativeCall) {
        this.state = { ...this.state, lastError: 'phone_unreachable' };
        return;
      }
      return conversationId === null ? this.browser.startInterpreterCall() : this.browser.startCall(conversationId);
    }
    if (this.state.phase !== 'idle') {
      throw new Error('voice_call_already_in_progress');
    }
    if (!this.profileMatches) {
      this.state = { ...this.state, lastError: 'phone_profile_mismatch' };
      return;
    }
    if (phone.settings?.access === 'signedOut') {
      this.state = { ...this.state, lastError: 'signed_out' };
      return;
    }
    // Opening Android must happen inside the user gesture. Never fall back
    // to a second microphone or bind when the launch fails.
    const opened = phone.open('call.start', { conversationId });
    this.state = { ...this.state, lastError: opened ? null : 'phone_unreachable' };
  }

  dismissError(): void {
    if ((phone.connected || phone.requiresNativeCall) && this.browser.state.phase === 'idle') {
      this.state = { ...this.state, lastError: null };
    } else {
      this.browser.state.lastError = null;
    }
  }

  private send(action: string, data?: { muted?: boolean; route?: string }): boolean {
    const call = this.phoneCall;
    if (!call?.id || call.phase === 'idle' || call.phase === 'ending') {
      return false;
    }
    if (!phone.send(action, { id: call.id, ...data })) {
      this.state = { ...call, lastError: 'phone_unreachable' };
      return false;
    }
    return true;
  }

  setRoute(route: string): void {
    if (this.phoneCall?.routes.includes(route)) {
      this.send('call.route', { route });
    }
  }

  toggleMute(): boolean | undefined {
    if (!this.phoneCall) {
      this.browser.toggleMute();
      return this.browser.state.micMuted;
    }
    if (this.phoneCall.held || this.phoneCall.systemMuted) {
      return;
    }
    this.send('call.mute', { muted: !this.phoneCall.micMuted });
  }

  async endCall(): Promise<void> {
    if (!this.phoneCall) {
      return this.browser.endCall();
    }
    this.send('call.end');
  }

  async abortAgent(): Promise<void> {
    const call = this.phoneCall;
    if (!call) {
      return this.browser.abortAgent();
    }
    if (call.phase !== 'connected') {
      return;
    }
    this.dismissError();
    if (call.interpreter) {
      this.send('call.abort');
    } else if (call.conversationId) {
      // Direct abort recovers queued drafts in this tab; only the interpreter
      // needs the private holder's socket.
      try {
        await this.abortConversation(call.conversationId);
      } catch {
        if (this.phoneCall?.id === call.id) {
          this.state = { ...this.state, lastError: 'call_abort_failed' };
        }
      }
    }
  }
}
