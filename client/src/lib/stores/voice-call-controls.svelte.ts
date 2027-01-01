import type { CallTarget } from '@pimote/shared';
import { phone } from '#lib/phone.svelte.js';
import { userIdentity } from './user-identity.svelte.js';
import type { VoiceCallState, VoiceCallStore } from './voice-call.svelte.js';

/** The browser and Android are separate call holders. Only the holder's
 * snapshots drive the controls, even if the phone connects mid-call. */
export class VoiceCallControls {
  constructor(private readonly browser: VoiceCallStore) {}

  private profileMatches = $derived(phone.settings?.user === userIdentity.connectionName);
  readonly phoneCall = $derived.by(() => (this.browser.state.phase === 'idle' && phone.connected && this.profileMatches ? phone.call : null));
  state: VoiceCallState = $derived.by(() => this.phoneCall ?? this.browser.state);
  readonly takeOver = $derived.by(() => (!phone.connected && !phone.requiresNativeCall ? this.browser.takeOver : undefined));

  startCall(conversationId: string): Promise<void> {
    return this.start({ conversationId });
  }

  startQueueCall(): Promise<void> {
    return this.start({ queue: true });
  }

  private async start(target: CallTarget): Promise<void> {
    if (!phone.connected) {
      if (phone.requiresNativeCall) {
        this.state = { ...this.state, lastError: 'phone_unreachable' };
        return;
      }
      return target.queue ? this.browser.startQueueCall() : this.browser.startCall(target.conversationId);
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
    const opened = phone.open('call.start', target);
    this.state = { ...this.state, lastError: opened ? null : 'phone_unreachable' };
  }

  dismissError(): void {
    if ((phone.connected || phone.requiresNativeCall) && this.browser.state.phase === 'idle') {
      if (this.phoneCall?.lastError) {
        phone.dismissCallError();
      }
      this.state = { ...this.state, lastError: null };
    } else {
      this.browser.takeOver = undefined;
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
    this.send('call.abort');
  }
}
